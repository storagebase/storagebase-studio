# StorageBase feature flags

The fork's admin-controlled feature flags. All are **off by default**. `export` and `copy` apply
to every datasource (SQL and NoSQL query results, blobs, Kafka records and vault secrets); the
`messaging` flag enables/disables the whole Messaging section.

| Flag | Controls | Default |
|---|---|---|
| `export` | Every file export (`downloadText` / `downloadBlob`) and the fork blob download route | `false` |
| `copy` | Every clipboard copy (`writeToClipboard`, Copy buttons, vault secret copy, results-grid Ctrl/Cmd+C) | `false` |
| `messaging` | The **Messaging** entry in the left section rail, the `/messaging` page and every `/api/sb/kafka/**` route | `false` |

## Where the state lives

`src/storagebase/features/types.ts` is the vocabulary and fail-closed normalization (only a
literal `true` enables a flag). `src/storagebase/features/store.ts` persists the set as one
fork-owned record (`storagebase_records`, kind `feature-flags`, id `global`) when
`STORAGE_PROVIDER` is `sqlite` or `postgres`. With `local` storage the choice lives in process
memory and the answer says `persistent: false`; the defaults are always all OFF. A record written
before a flag existed reads that flag as OFF. The gate helper `storagebaseFeatureEnabled(flag)`
fails closed (logs and answers false) when the store cannot be read.

## Admin control

- `GET/POST /api/sb/admin/feature-flags` — admin-only (`guardRoute` + role check with
  `auditRoleDenial`). GET answers `{ flags, persistent, updatedAt, updatedBy }`; POST takes
  `{ "export": boolean, "copy": boolean, "messaging"?: boolean }` (omitted `messaging` is OFF for
  older callers), stores it and records one `feature_flag` `feature.update` audit event. Fork
  codes: `SB_FEATURE_FLAGS_INVALID_BODY` (400), `SB_FEATURE_FLAGS_READ_FAILED` /
  `SB_FEATURE_FLAGS_WRITE_FAILED` (500).
- `/sb-admin/settings` — the admin-only page (`FeatureFlagsPanel`) with Export, Copy and
  Messaging-module switches, linked from the admin audit page and the section header account menu.
  A save announces the change to other open tabs, and every open shell revalidates on focus,
  visibility, interaction and a 5 s poll, so turning a flag off stops export/copy in already-open
  tabs without a reload. `/sb-admin/siem` is the companion SIEM settings screen.
- `POST /api/sb/feature-flags` — any signed-in session may read the effective flags for the
  browser shell; an unreadable store answers all OFF.

## Enforcement

`src/storagebase/features/client.ts` holds the browser state. The app shell (`SectionShell` →
`FeatureFlagsGate`, also used by the Databases page through `StorageBaseShell`) installs it and
loads the server answer; all flags read OFF until it arrives. Outside an installed shell the
leaf gates remain inert and the rail shows all sections, which keeps upstream's embeddable
workspace and its tests unchanged.

- **Messaging module:** `SectionRail` hides the Messaging link while `messaging` is OFF and shows
  it after the admin enables it. `/messaging` renders a disabled notice instead of the workbench
  while OFF, and `handleKafkaRequest` refuses every `/api/sb/kafka/**` route with
  `403 SB_FEATURE_DISABLED` before parsing a body or resolving a provider. Reading Kafka data is
  therefore unavailable until the module is explicitly enabled.

- **Leaf seams:** `downloadBlob` (`src/lib/export/download.ts`) and `writeToClipboard`
  (`src/components/copy-button.tsx`) refuse a disabled action with a toast before touching the
  DOM or clipboard, and report an allowed action. `Studio.tsx` and `StudioWorkspace.tsx` pass
  the active database connection to the audit context.
- **Native copy:** the shell listens for `copy` events so the results grid's Ctrl/Cmd+C is gated
  and audited; text inputs and the legacy editing-command fallback are not double-counted.
- **Fork pages:** `BlobBrowser` withholds its Download button and its route
  (`POST /api/sb/blob/download`) answers 403 `SB_FEATURE_DISABLED` while `export` is OFF;
  `SecretValue` withholds Copy while `copy` is OFF.

## Audit

While a flag is ON, each allowed action is one audit event:

- `POST /api/sb/audit/export-copy` records `export_operation` or `copy_operation` with metadata
  only (action, target address/filename, format, datasource, connection id/name/engine, small
  counts) plus server-owned user, role, IP and user agent. File content and clipboard text are
  never sent or recorded. The route refuses with `SB_FEATURE_DISABLED` if the flag is OFF.
- The blob download route records `export_operation` (`export.blob`) server-side with the blob
  address and byte count, alongside its existing `resource_operation` read record.
- The admin flag change is a `feature_flag` event.

The events flow through the same fork audit sink as every other event, and the SIEM forwarding
documented in [`audit.md`](audit.md) sends them to configured Elastic SIEM / Splunk HEC /
FortiSIEM CEF / JSON collectors.
