# API reference

Studio's server is a Next.js app, and every route is a file `src/app/**/route.ts`: all of them under `/api/`, except `/health`.
This page lists each route with who may call it and what it does; the route file is the authority for its body and its answers.
Bodies are JSON unless a row says otherwise.
[`tests/unit/api-docs-routes.test.ts`](../tests/unit/api-docs-routes.test.ts) holds the table to the route files: one row per file, with the methods the file exports.

## Authentication

[`src/proxy.ts`](../src/proxy.ts) runs before every route and is the authority for which paths are public.
Any other request needs one of these:

- The session cookie, a signed JWT set by a sign-in route (`local`, `oidc` or `openshift`, `NEXT_PUBLIC_AUTH_PROVIDER`; [OIDC.md](OIDC.md), [OPENSHIFT.md](OPENSHIFT.md)).
  Without one an API request is answered 401 with the code `AUTH_REQUIRED`, and a page is redirected to the sign-in page.
- An identity provider's access token as `Authorization: Bearer <token>`, on API routes only, while that channel is turned on ([OIDC.md](OIDC.md)).
- For `/api/mcp` only, an MCP token a signed-in user minted at `/api/mcp/token`; no cookie is read on that path.

The proxy is not the only check: every route that reaches a database or a model verifies the session again and applies its rate limit ([`src/lib/api/require-session.ts`](../src/lib/api/require-session.ts)).
An administrator-only route answers a signed-in user without the `admin` role with 403 and the code `ADMIN_REQUIRED`.

A state-changing request (any method but `GET`, `HEAD` and `OPTIONS`) must come from Studio's own host: its `Origin` or `Referer` host must match, or it must carry neither and be `application/json`.
Behind a reverse proxy that rewrites the host, set `ALLOWED_ORIGINS` to the public origin ([REVERSE_PROXY.md](REVERSE_PROXY.md)); a mismatch is answered 403 with the code `ORIGIN_MISMATCH`.

## Errors

An error is answered with a JSON body and the HTTP status:

```json
{ "error": "A sentence for a person", "code": "QUERY_ERROR", "statusCode": 400 }
```

- `error` is always present; `code` is one of `ApiErrorCode` ([`src/lib/api/error-codes.ts`](../src/lib/api/error-codes.ts)) where the route names one.
- `retryable: true` marks an error worth retrying as it is, such as a timeout or a lost connection.
- A database error also carries `kind` and `outcome`, its error record: what kind of failure it was and whether the statement may have reached the database ([`src/lib/api/error-body.ts`](../src/lib/api/error-body.ts)).
- `details` carries what a route adds. Where the database refuses a request's one statement, `details.position` is where its engine places the fault in the request's `sql`: from 1, in UTF-16 code units, one past the last where the statement ends too early. It is left out where the engine's provider package states no place, where the engine's grant does not let Studio answer the engine's own words, and where the place is in text Studio added to the statement, such as its row limit. An engine counts a few faults in a text of its own, such as the definition of an index it rebuilds, and their place is answered as the engine gave it.

| Status | Meaning |
|---|---|
| 400 | The request is malformed, a statement failed, or the engine does not offer what was asked |
| 401 | No session, or the database refused the credentials (`AUTH_ERROR`, sometimes with a `fixStatement`) |
| 403 | Not allowed: the role, the origin, or the database's own permission |
| 404 | No such route or record, or a feature this server has turned off |
| 409 | The browser's workspace belongs to another account than the one signed in (`WORKSPACE_OWNER_MISMATCH`), a storage route has nothing to serve an OIDC user yet (`STORAGE_OWNER_PENDING`, `STORAGE_OWNER_ISSUER`, [STORAGE.md](STORAGE.md#oidc-users)), an `own:` connection holds a secret the server could not open, or a hand-over's `own:` connection was changed since its run started ([Naming a connection](#naming-a-connection)) |
| 413 | The body is larger than the route reads |
| 429 | Rate limited (`RATE_LIMITED`) |
| 499 | The query was cancelled (`QUERY_CANCELLED`) |
| 501 | The engine's package does not support the call |
| 503 | The database, its package or a store Studio needs is unavailable |
| 504 | A deadline passed (`TIMEOUT_ERROR`) |

## Naming a connection

A route that reaches a database takes the connection as an inline `connection` record or as a `connectionId`.
A `connectionId` is `seed:<id>`, a connection from the operator's seed file ([SEED_CONNECTIONS.md](SEED_CONNECTIONS.md)), or `own:<id>`, the connection with that `id` in the signed-in user's own server storage.
An inline record whose `id` is in either namespace is resolved by that id, and its own fields are ignored.

An `own:` id is opened only from the caller's own storage row, while `GET /api/connections/policy` answers `ownConnections.available: true`:

```json
{ "customConnections": true, "ownConnections": { "available": false, "unmet": ["STORAGE_LOCAL", "SWITCH_OFF"] } }
```

`unmet` lists every condition that keeps it off, in this order: `GOVERNANCE_HOLD`, `ACCESS_REVIEW_HOLD`, `SIGN_IN_MODE_HOLD`, `CUSTOM_CONNECTIONS_OFF`, `STORAGE_LOCAL` and `SWITCH_OFF` (`LIBREDB_AI_ON_USER_CONNECTIONS` is off).
While any is unmet an `own:` id is answered 403 `OWN_CONNECTIONS_UNAVAILABLE`, with a sentence for each condition.
An empty id after `own:`, or one that starts with `seed:`, is answered 400; an id the caller has no connection under is answered 404 `CONNECTION_NOT_FOUND`, whoever else may hold it; a store that cannot be read is answered 503.
A stored connection that breaks a rule, such as an agent credential its engine does not take, is answered 400 with what to change, and one with a secret the server could not open is answered 409 naming the field to enter again ([STORAGE.md](STORAGE.md#connections-the-server-opens-for-their-owner)).
The hand-over of an agent run on an `own:` connection whose address, login or connection string changed since the run started is answered 409; a new run starts on the connection as it is now.

## Routes

Access: **public** needs nothing, **session** needs a signed-in user, **admin** needs the `admin` role, **MCP token** is the machine credential above.

| Path | Methods | Access | What it does |
|---|---|---|---|
| `/health` | GET | public | Liveness, with no dependency. |
| `/api/health` | GET | public | The same liveness answer. |
| `/api/ready` | GET | public | Readiness: the process's governance state, for an orchestrator's probe ([GOVERNANCE.md](GOVERNANCE.md)). |
| `/api/auth/login` | POST | public | Signs in with email and password (local mode). |
| `/api/auth/logout` | POST | public | Signs out, and under OIDC answers the identity provider's sign-out address. |
| `/api/auth/me` | GET | public | The signed-in user, or none. |
| `/api/auth/launch` | POST | public | Signs in with a platform's launch token ([LAUNCH.md](LAUNCH.md)). |
| `/api/auth/oidc/login` | GET | public | Starts OIDC sign-in. |
| `/api/auth/oidc/callback` | GET | public | Ends OIDC sign-in and sets the session cookie. |
| `/api/auth/openshift/login` | GET | public | Starts OpenShift sign-in; 404 outside that mode. |
| `/api/auth/openshift/callback` | GET | public | Ends OpenShift sign-in; 404 outside that mode. |
| `/api/auth/passkey` | GET, POST | session | Lists the user's passkeys; registers, renames or removes one ([PASSKEYS.md](PASSKEYS.md)). |
| `/api/auth/passkey/sign-in` | POST | public | Signs in with a passkey. |
| `/api/auth/totp` | GET, POST | session | The user's TOTP status; begins, confirms or disables enrolment ([MFA.md](MFA.md)). |
| `/api/admin/accounts` | GET, POST | admin | Lists the stored accounts; creates one. |
| `/api/admin/accounts/[email]` | PATCH, DELETE | admin | Changes or removes one stored account. |
| `/api/admin/audit` | GET, POST | admin | Reads the audit display buffer; adds a display-only entry. |
| `/api/admin/discovery` | GET | admin | The status of each platform discovery source. |
| `/api/admin/fleet-health` | POST | admin | Checks the health of many connections at once, up to a bound. |
| `/api/admin/governance` | GET | admin | The governance status. |
| `/api/admin/providers` | GET | admin | The provider packages the server's boot admitted or refused, named only by their lock entries, and the provider install screen's state ([PROVIDER_HOST.md](PROVIDER_HOST.md)). |
| `/api/admin/providers/catalog` | GET | admin | The newest provider catalog the installer verified, each row with whether this Studio could install it, and each desired set package the catalog no longer lists. |
| `/api/admin/providers/plans` | POST | admin | Plans one install, upgrade, removal or revert of the provider set and tries it in an installer child; the request waits for a catalog read and the trial, each bounded at 120 s, so a proxy in front must allow up to four minutes; a client that stops waiting ends the trial, since the server aborts the request's signal when its client disconnects (measured on the standalone server, Next.js 16.5.1 on Node.js 24), and a running trial is answered 409 `trial-cancelled` and not stored, while a trial that had already ended has stored its plan, which expires unapplied; a trial that left no report is answered 502 `trial-no-report` with `installerOutput`, the installer's last 20 stderr lines with server paths named and a URL's user and password redacted; an installer whose admission module is gone is answered 500 `installer-incomplete` before any child runs, as is the catalog. |
| `/api/admin/providers/plans/[id]/apply` | POST | admin | Applies a plan as the next provider set version. |
| `/api/admin/providers/packages/[name]` | DELETE | admin | Applies a removal plan, `?plan=<id>`, of one provider package. |
| `/api/admin/providers/rollout` | GET | admin | The desired provider set version, each replica's report with its failed install, if any, and the set's history. |
| `/api/admin/seed-sources` | GET | admin | The operator's seed sources and what each loaded ([SEED_CONNECTIONS.md](SEED_CONNECTIONS.md)). |
| `/api/admin/storage-owners` | GET, POST | admin | Lists the storage rows an earlier release filed under an OIDC user's claims and who offered for them; approves, rejects or deletes them ([STORAGE.md](STORAGE.md#rows-filed-under-an-earlier-key)). |
| `/api/engines` | GET | session | The engine catalog the browser reads: every engine the server serves, with its declared data. |
| `/api/connections/managed` | GET | session | The connections the operator seeded that this user may use. |
| `/api/connections/policy` | GET | session | What the server allows this user to do with connections, with `ownConnections`, as above ([Naming a connection](#naming-a-connection)). |
| `/api/connections/import` | POST | session | Reads connections from an imported file's text. |
| `/api/connections/paste` | POST | session | Reads one connection from a pasted connection string. |
| `/api/db/test-connection` | POST | session | Opens a connection once and reports whether it works. |
| `/api/db/health` | GET, POST | GET public, POST session | GET is liveness; POST checks one connection's database. |
| `/api/db/provider-meta` | POST | session | A connection's engine facts, without opening it. |
| `/api/db/query` | POST | session | Runs a statement in the editor's session and answers one page of rows. |
| `/api/db/multi-query` | POST | session | Runs a script statement by statement. |
| `/api/db/transaction` | POST | session | Begins a transaction, runs a statement in it, commits or rolls it back. |
| `/api/db/cancel` | POST | session | Cancels a running query by its id. |
| `/api/db/disconnect` | POST | session | Closes the caller's sessions of a connection. |
| `/api/db/statement/analyze` | POST | session | Reads a statement's text: its parts and whether it writes, for the confirmation. |
| `/api/db/sql-writing` | POST | session | SQL the server writes with an engine package's own functions: an export's SQL, a migration, an inline edit. |
| `/api/db/profile` | POST | session | Profiles a table's columns. |
| `/api/db/monitoring` | POST | session | The monitoring panels of a connection; admin only under governance. |
| `/api/db/pool-stats` | POST | session | The connection pool's statistics. |
| `/api/db/maintenance` | POST | admin | Runs a maintenance operation the engine offers. |
| `/api/db/maintenance/preview` | POST | admin | Shows what a maintenance operation would run. |
| `/api/db/keys/scan` | POST | session | One page of a resumable walk of an engine's key space. |
| `/api/db/objects/containers` | POST | session | The containers under a parent, or the top level. |
| `/api/db/objects/counts` | POST | session | Per-kind object counts of one container, for the tree's badges. |
| `/api/db/objects/list` | POST | session | The objects of one kind in one container, names only. |
| `/api/db/objects/describe` | POST | session | One object's columns, indexes and foreign keys. |
| `/api/db/objects/search` | POST | session | Searches object names across containers. |
| `/api/db/objects/inventory` | POST | session | The bulk inventory the agent, the diagram and the schema diff read. |
| `/api/db/objects/source` | POST | session | One object's definition text. |
| `/api/db/objects/request` | POST | session | The request text an engine's dialect writes for an object or a row action. |
| `/api/db/objects/edit-plan` | POST | session | Builds a sealed plan for an edited definition. |
| `/api/db/objects/edit-apply` | POST | session | Applies a sealed plan exactly as previewed. |
| `/api/ai/explain` | POST | session | Explains a query plan with the configured model. |
| `/api/ai/describe-schema` | POST | session | Writes documentation for a schema or a table with the configured model. |
| `/api/ai/query-safety` | POST | session | Asks the configured model whether a statement is risky. |
| `/api/agent/config` | GET | session | Whether this server runs agents. |
| `/api/agent/classify` | POST | session | Names the workflow a run for an objective would open as. |
| `/api/agent/runs` | GET, POST | session | Lists the session's finished runs; opens a run. |
| `/api/agent/runs/[runId]` | GET, PATCH, DELETE | session | One run's state; pauses or resumes it; asks it to stop. |
| `/api/agent/runs/[runId]/stream` | GET | session | The run's timeline as newline-delimited JSON, until it ends. |
| `/api/agent/runs/[runId]/artifacts/[correlationId]` | GET | session | The rows of one result the run cited. |
| `/api/agent/runs/[runId]/handover` | POST | session | Runs the statement a run handed to the editor, read-only. |
| `/api/mcp` | GET, POST, DELETE | MCP token | The MCP server, for a user's own MCP client. |
| `/api/mcp/token` | GET, POST | session | Whether MCP is ready for this user; mints a token. |
| `/api/storage/config` | GET | public | Which storage mode the server runs ([STORAGE.md](STORAGE.md)). |
| `/api/storage` | GET | session | All of the user's stored collections. |
| `/api/storage/[collection]` | PUT | session | Replaces one stored collection. |
| `/api/storage/migrate` | POST | session | Moves the browser's stored collections to the server. |

<!-- StorageBase fork (SEAMS.md S43): the fork's resource routes, one row per route file. -->
| `/api/sb/admin/audit` | POST | session | Reads the fork's buffered audit events. |
| `/api/sb/admin/feature-flags` | GET, POST | session | Reads or sets the fork's admin-only export and copy feature flags. |
| `/api/sb/admin/siem` | GET, POST | session | Reads, saves or tests the fork's SIEM target settings. |
| `/api/sb/audit/export-copy` | POST | session | Records one gated export or copy event in the fork audit trail. |
| `/api/sb/feature-flags` | POST | session | Reads the effective export and copy feature flags for the browser shell. |
| `/api/sb/blob/delete` | POST | session | Deletes a fork resource blob. |
| `/api/sb/blob/download` | POST | session | Downloads a fork resource blob. |
| `/api/sb/blob/meta` | POST | session | Reads a fork resource blob's metadata. |
| `/api/sb/blob/preview` | POST | session | Previews a fork resource blob. |
| `/api/sb/blob/upload` | POST | session | Uploads a fork resource blob. |
| `/api/sb/kafka/cluster` | POST | session | Reads the Kafka cluster state. |
| `/api/sb/kafka/group` | POST | session | Reads a Kafka consumer group. |
| `/api/sb/kafka/group/delete` | POST | session | Deletes a Kafka consumer group. |
| `/api/sb/kafka/group/reset-offsets` | POST | session | Resets a Kafka consumer group's offsets. |
| `/api/sb/kafka/groups` | POST | session | Lists the Kafka consumer groups. |
| `/api/sb/kafka/groups/lag` | POST | session | Reads the Kafka consumer groups' lag. |
| `/api/sb/kafka/messages` | POST | session | Reads Kafka topic messages. |
| `/api/sb/kafka/produce` | POST | session | Produces a Kafka message. |
| `/api/sb/kafka/topic` | POST | session | Reads a Kafka topic. |
| `/api/sb/kafka/topic/config` | POST | session | Reads a Kafka topic's config. |
| `/api/sb/kafka/topic/create` | POST | session | Creates a Kafka topic. |
| `/api/sb/kafka/topic/delete` | POST | session | Deletes a Kafka topic. |
| `/api/sb/kafka/topic/partitions` | POST | session | Reads a Kafka topic's partitions. |
| `/api/sb/kafka/topics` | POST | session | Lists the Kafka topics. |
| `/api/sb/kafka/topics/counts` | POST | session | Reads the Kafka topics' message counts. |
| `/api/sb/resources/connections` | POST | session | Lists the fork's resource connections. |
| `/api/sb/resources/connections/[id]` | POST | session | Reads or edits one fork resource connection. |
| `/api/sb/resources/health` | POST | session | Checks a fork resource's health. |
| `/api/sb/resources/meta` | POST | session | Reads a fork resource's metadata. |
| `/api/sb/resources/test` | POST | session | Tests a fork resource connection. |
| `/api/sb/resources/tree` | POST | session | Reads a fork resource's tree. |
| `/api/sb/secret/browse` | POST | session | Browses the fork's secret store. |
| `/api/sb/secret/publish` | POST | session | Publishes a fork secret. |
| `/api/sb/secret/purge` | POST | session | Purges a fork secret. |
| `/api/sb/vault/certificate/import` | POST | session | Imports a certificate into the fork's Vault. |
| `/api/sb/vault/deleted` | POST | session | Lists the fork's Vault deleted objects. |
| `/api/sb/vault/deleted/purge` | POST | session | Purges a fork Vault deleted object. |
| `/api/sb/vault/deleted/recover` | POST | session | Recovers a fork Vault deleted object. |
| `/api/sb/vault/key/create` | POST | session | Creates a fork Vault key. |
| `/api/sb/vault/object` | POST | session | Reads a fork Vault object. |
| `/api/sb/vault/object/delete` | POST | session | Deletes a fork Vault object. |
| `/api/sb/vault/objects` | POST | session | Lists the fork's Vault objects. |
| `/api/sb/vault/secret/delete` | POST | session | Deletes a fork Vault secret. |
| `/api/sb/vault/secret/read` | POST | session | Reads a fork Vault secret. |
| `/api/sb/vault/secret/reveal` | POST | session | Reveals a fork Vault secret. |
| `/api/sb/vault/secret/save` | POST | session | Saves a fork Vault secret. |
| `/api/sb/vault/secret/write` | POST | session | Writes a fork Vault secret. |
| `/api/storage/owner` | GET | session | Whether the user's earlier rows wait for an administrator ([STORAGE.md](STORAGE.md#8-api-routes)). |
