import { randomUUID } from "node:crypto";
import { onShutdown } from "@/lib/shutdown";
import { logger } from "@/lib/logger";
import { storagebaseTimers } from "@/storagebase/core/timers";
import { STORAGEBASE_AUDIT_SCHEMA, type StoragebaseAuditEvent } from "./types";

/**
 * SIEM forwarding for the fork's audit trail (StorageBase fork): every audit event the sink records
 * can also be sent to the operator's SIEM systems, in each system's own well-formed structured
 * format, so an incident can be proven from the SIEM's own log rather than from a screenshot:
 *
 * - `ecs` — Elastic Common Schema JSON document for Elasticsearch / Elastic SIEM (`_doc` ingest).
 * - `splunk` — Splunk HTTP Event Collector JSON envelope carrying the ECS document as its event.
 * - `cef` — an ArcSight Common Event Format line (`CEF:0|StorageBase|StorageBase Studio|1.0|…`)
 *   accepted by FortiSIEM's CEF connectors, ArcSight and other CEF collectors.
 * - `json` — the canonical `storagebase.audit.v1` event as one JSON document for a generic collector.
 *
 * Targets come from `STORAGEBASE_SIEM_TARGETS`, a JSON array of `{ id, url, format, token?,
 * tokenScheme?, headers?, timeoutMs?, attempts?, index?, source?, sourcetype? }`. No target means
 * no outbound traffic; an invalid entry is skipped with one warning naming its position (never its
 * token or URL, which may carry credentials). Delivery is fire-and-forget and isolated from the
 * request and the audit sink: a SIEM that is down never fails a query or loses the local trail,
 * retries its configured attempts with a short backoff, and logs a single warning per failed event
 * naming only the target id and event id. The pending deliveries are joined by a bounded shutdown
 * hook (`storagebase-siem-flush`), and the body sent is exactly the formatted event — the sink has
 * already sanitized and masked it, so no raw secret or statement literal is ever forwarded.
 */

export type SiemFormat = "ecs" | "splunk" | "cef" | "json";

export interface SiemTarget {
  readonly id: string;
  readonly url: string;
  readonly format: SiemFormat;
  readonly token?: string;
  readonly tokenScheme?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly attempts?: number;
  /** Splunk HEC optional routing fields. */
  readonly index?: string;
  readonly source?: string;
  readonly sourcetype?: string;
}

const FORMATS: ReadonlySet<string> = new Set<SiemFormat>(["ecs", "splunk", "cef", "json"]);
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_ATTEMPTS = 3;
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 50;
const SHUTDOWN_DEADLINE_MS = 3000;
const SHUTDOWN_HOOK = "storagebase-siem-flush";
const ROUTE = "storagebase/audit/siem";

export interface SiemConfigParse {
  readonly targets: readonly SiemTarget[];
  readonly errors: readonly string[];
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function parseTarget(value: unknown, index: number): { target?: SiemTarget; error?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: `target ${index} is not an object` };
  }
  const record = value as Record<string, unknown>;
  const url = typeof record.url === "string" ? record.url.trim() : "";
  if (!isHttpUrl(url)) return { error: `target ${index} has no http(s) url` };
  const format = record.format;
  if (typeof format !== "string" || !FORMATS.has(format)) {
    return { error: `target ${index} has an unsupported format` };
  }
  const id = typeof record.id === "string" && record.id.trim() !== "" ? record.id.trim() : `siem-${index + 1}`;
  const target: SiemTarget = {
    id: id.slice(0, 64),
    url,
    format: format as SiemFormat,
  };
  const optionalText: Array<"token" | "tokenScheme" | "index" | "source" | "sourcetype"> = [
    "token",
    "tokenScheme",
    "index",
    "source",
    "sourcetype",
  ];
  const textFields: Partial<Record<(typeof optionalText)[number], string>> = {};
  for (const field of optionalText) {
    const raw = record[field];
    if (raw === undefined) continue;
    if (typeof raw !== "string") return { error: `target ${index} field ${field} must be a string` };
    if (raw !== "") textFields[field] = raw;
  }
  if (record.headers !== undefined) {
    if (typeof record.headers !== "object" || record.headers === null || Array.isArray(record.headers)) {
      return { error: `target ${index} headers must be an object` };
    }
    const headers: Record<string, string> = {};
    for (const [name, headerValue] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof headerValue !== "string") return { error: `target ${index} headers must be string values` };
      headers[name] = headerValue;
    }
    return finishTarget(target, record, textFields, headers, index);
  }
  return finishTarget(target, record, textFields, undefined, index);
}

function finishTarget(
  base: SiemTarget,
  record: Record<string, unknown>,
  textFields: Partial<Record<"token" | "tokenScheme" | "index" | "source" | "sourcetype", string>>,
  headers: Record<string, string> | undefined,
  index: number,
): { target?: SiemTarget; error?: string } {
  const timeoutRaw = record.timeoutMs;
  if (timeoutRaw !== undefined && (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)) {
    return { error: `target ${index} timeoutMs must be a positive number` };
  }
  const attemptsRaw = record.attempts;
  if (
    attemptsRaw !== undefined &&
    (typeof attemptsRaw !== "number" || !Number.isFinite(attemptsRaw) || attemptsRaw < 1)
  ) {
    return { error: `target ${index} attempts must be at least 1` };
  }
  const attempts = attemptsRaw === undefined ? DEFAULT_ATTEMPTS : Math.min(Math.trunc(attemptsRaw), MAX_ATTEMPTS);
  const timeoutMs = timeoutRaw === undefined ? DEFAULT_TIMEOUT_MS : Math.trunc(timeoutRaw);
  return {
    target: {
      ...base,
      ...textFields,
      ...(headers !== undefined ? { headers } : {}),
      timeoutMs,
      attempts,
    },
  };
}

/** Parses `STORAGEBASE_SIEM_TARGETS` into targets and per-entry error messages; never throws. */
export function parseSiemTargets(raw: string | undefined): SiemConfigParse {
  if (raw === undefined || raw.trim() === "") return { targets: [], errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { targets: [], errors: ["STORAGEBASE_SIEM_TARGETS is not valid JSON"] };
  }
  if (!Array.isArray(parsed)) return { targets: [], errors: ["STORAGEBASE_SIEM_TARGETS must be a JSON array"] };
  const targets: SiemTarget[] = [];
  const errors: string[] = [];
  parsed.forEach((value, index) => {
    const result = parseTarget(value, index);
    if (result.target !== undefined) targets.push(result.target);
    if (result.error !== undefined) errors.push(result.error);
  });
  return { targets, errors };
}

let cachedRaw: string | undefined;
let cachedTargets: readonly SiemTarget[] = [];
let cached = false;

/** The configured SIEM targets, reparsed when the environment value changes. */
export function readSiemTargets(raw = process.env.STORAGEBASE_SIEM_TARGETS): readonly SiemTarget[] {
  if (cached && raw === cachedRaw) return cachedTargets;
  const parsed = parseSiemTargets(raw);
  cached = true;
  cachedRaw = raw;
  cachedTargets = parsed.targets;
  for (const error of parsed.errors) {
    logger.warn(`StorageBase SIEM configuration ignored: ${error}`, { route: ROUTE });
  }
  return cachedTargets;
}

/** Test seam: forget the cached environment parse and pending deliveries. */
export function resetStoragebaseSiemForTests(): void {
  cached = false;
  cachedRaw = undefined;
  cachedTargets = [];
  const holder = globalThis as { [SIEM_STATE_KEY]?: SiemDeliveryState };
  delete holder[SIEM_STATE_KEY];
  (globalThis as { [key: symbol]: unknown })[Symbol.for("storagebase.siemConfig.cache")] = null;
}

// ── The structured formats ──

function ecsCategoryOf(event: StoragebaseAuditEvent): readonly string[] {
  if (event.type === "export_operation" || event.type === "copy_operation") return ["database", "file"];
  if (event.type === "feature_flag" || event.type === "siem_config") return ["configuration"];
  if (event.type === "login_success" || event.type === "login_failure" || event.type === "logout") {
    return ["authentication"];
  }
  if (
    event.type === "permission_denied" ||
    event.type === "rate_limit_exceeded" ||
    event.type === "account" ||
    event.type === "managed_connection"
  ) {
    return ["iam"];
  }
  return ["database"];
}

/** One audit event as an Elastic Common Schema document (Elastic SIEM ingest). */
export function storagebaseAuditEcsDocument(event: StoragebaseAuditEvent): Record<string, unknown> {
  const db: Record<string, unknown> = {};
  if (event.engine !== undefined) db.system = event.engine;
  if (event.database !== undefined) db.name = event.database;
  if (event.statement !== undefined) db.statement = event.statement;
  const eventDoc: Record<string, unknown> = {
    kind: "event",
    category: ecsCategoryOf(event),
    type: ["access"],
    action: event.action,
    outcome: event.result === "success" ? "success" : "failure",
    id: event.id,
    dataset: "storagebase.audit",
    module: "storagebase",
  };
  if (event.duration !== undefined && Number.isFinite(event.duration)) eventDoc.duration = event.duration * 1_000_000;
  if (event.reason !== undefined) eventDoc.reason = event.reason;
  const user: Record<string, unknown> = { name: event.user };
  if (event.role !== undefined) user.roles = [event.role];
  if (event.authProvider !== undefined) user.domain = event.authProvider;
  const source: Record<string, unknown> = {};
  if (event.ip !== undefined) source.ip = event.ip;
  if (event.userAgent !== undefined) source.user_agent = { original: event.userAgent };
  return {
    "@timestamp": event.timestamp,
    event: eventDoc,
    user,
    ...(Object.keys(source).length > 0 ? { source } : {}),
    service: { name: "storagebase-studio" },
    ...(Object.keys(db).length > 0 ? { db } : {}),
    ...(event.host !== undefined ? { host: { name: event.host } } : {}),
    storagebase: { schema: STORAGEBASE_AUDIT_SCHEMA, ...event },
  };
}

function cefHeader(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/[\r\n]+/g, " ");
}

function cefExtension(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/=/g, "\\=")
    .replace(/[\r\n]+/g, " ");
}

function cefExtensions(event: StoragebaseAuditEvent): string {
  const parsedTime = Date.parse(event.timestamp);
  const pairs: Array<[string, string | number | undefined]> = [
    ["rt", Number.isFinite(parsedTime) ? parsedTime : 0],
    ["externalId", event.id],
    ["suser", event.user],
    ["act", event.action],
    ["outcome", event.result],
    ["reason", event.reason],
    ["src", event.ip],
    ["msg", event.details ?? event.error],
    ["cs1Label", "Target"],
    ["cs1", event.target],
    ["cs2Label", "EventType"],
    ["cs2", event.type],
    ["cs3Label", "Connection"],
    ["cs3", event.connectionName],
    ["cs4Label", "Engine"],
    ["cs4", event.engine],
    ["cs5Label", "Format"],
    ["cs5", event.format],
    ["cs6Label", "Datasource"],
    ["cs6", event.datasource],
    ["cs7Label", "Statement"],
    ["cs7", event.statement],
    ["cs8Label", "Counts"],
    ["cs8", event.counts === undefined ? undefined : JSON.stringify(event.counts)],
    ["cn1Label", "RowsReturned"],
    ["cn1", event.rowsReturned],
    ["cn2Label", "RowsAffected"],
    ["cn2", event.rowsAffected],
    ["cn3Label", "DurationMs"],
    ["cn3", event.duration],
  ];
  return pairs
    .flatMap(([key, value]) => {
      const encoded = cefExtension(value);
      return encoded === undefined ? [] : [`${key}=${encoded}`];
    })
    .join(" ");
}

/** One audit event as a CEF:0 line, for FortiSIEM's CEF connectors and any CEF collector. */
export function storagebaseAuditCefLine(event: StoragebaseAuditEvent): string {
  const severity = event.result === "failure" ? 8 : 4;
  const header = [
    "CEF:0",
    "StorageBase",
    "StorageBase Studio",
    "1.0",
    cefHeader(event.type),
    cefHeader(event.action),
    String(severity),
  ].join("|");
  return `${header}|${cefExtensions(event)}`;
}

function splunkEnvelope(target: SiemTarget, event: StoragebaseAuditEvent): Record<string, unknown> {
  const ms = Date.parse(event.timestamp);
  return {
    time: Number.isFinite(ms) ? ms / 1000 : 0,
    host: "storagebase-studio",
    source: target.source ?? "storagebase-studio",
    sourcetype: target.sourcetype ?? "storagebase:audit",
    ...(target.index === undefined ? {} : { index: target.index }),
    event: storagebaseAuditEcsDocument(event),
  };
}

/** The exact request body one target receives for one event. */
export function storagebaseAuditSiemPayload(target: SiemTarget, event: StoragebaseAuditEvent): string {
  switch (target.format) {
    case "ecs":
      return JSON.stringify(storagebaseAuditEcsDocument(event));
    case "splunk":
      return JSON.stringify(splunkEnvelope(target, event));
    case "cef":
      return storagebaseAuditCefLine(event);
    case "json":
      return JSON.stringify({ schema: STORAGEBASE_AUDIT_SCHEMA, ...event });
  }
}

/** The headers one target receives: format content type, optional auth token, then configured headers. */
export function storagebaseAuditSiemHeaders(target: SiemTarget): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type":
      target.format === "cef"
        ? "text/plain; charset=utf-8"
        : target.format === "splunk"
          ? "application/json"
          : "application/json",
  };
  if (target.format === "splunk") headers.Accept = "application/json";
  if (target.token !== undefined) {
    const scheme = target.tokenScheme ?? (target.format === "splunk" ? "Splunk" : "Bearer");
    headers.Authorization = `${scheme} ${target.token}`;
  }
  if (target.headers !== undefined) Object.assign(headers, target.headers);
  return headers;
}

// ── Delivery: fire-and-forget with bounded retries and a shutdown join ──

interface SiemDeliveryState {
  readonly pending: Set<Promise<void>>;
}

const SIEM_STATE_KEY = Symbol.for("storagebase.siem.delivery");

function deliveryState(): SiemDeliveryState {
  const holder = globalThis as { [SIEM_STATE_KEY]?: SiemDeliveryState };
  holder[SIEM_STATE_KEY] ??= { pending: new Set() };
  return holder[SIEM_STATE_KEY];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = storagebaseTimers().setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function sendOnce(target: SiemTarget, payload: string): Promise<boolean> {
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: storagebaseAuditSiemHeaders(target),
      body: payload,
      signal: AbortSignal.timeout(target.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function deliverToTarget(target: SiemTarget, event: StoragebaseAuditEvent): Promise<void> {
  const payload = storagebaseAuditSiemPayload(target, event);
  const attempts = target.attempts ?? DEFAULT_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one attempt at a time, retrying after its backoff.
    if (await sendOnce(target, payload)) return;
    if (attempt < attempts) {
      // oxlint-disable-next-line no-await-in-loop -- the retry waits out its own backoff.
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
  logger.warn("A StorageBase audit event could not be sent to a SIEM target", {
    route: ROUTE,
    target: target.id,
    event: event.id,
  });
}

/**
 * Starts one delivery per effective target (saved admin targets, else `STORAGEBASE_SIEM_TARGETS`);
 * returns immediately and never throws. The whole dispatch rides one tracked promise so the shutdown
 * join and `flushStoragebaseSiemEvents` await the configuration read and every target together.
 */
export function storagebaseAuditSiemSend(event: StoragebaseAuditEvent): void {
  const state = deliveryState();
  const work = (async () => {
    try {
      const { resolveEffectiveSiemTargets } = await import("./siem-config");
      const targets = await resolveEffectiveSiemTargets();
      if (targets.length === 0) return;
      await Promise.all(targets.map((target) => deliverToTarget(target, event)));
    } catch (error) {
      logger.error("The StorageBase SIEM dispatch could not be started", error, { route: ROUTE });
    }
  })();
  state.pending.add(work);
  void work.finally(() => {
    state.pending.delete(work);
  });
  onShutdown(SHUTDOWN_HOOK, flushStoragebaseSiemEvents);
}

export interface SiemTestResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly message: string;
}

/** Sends one synthetic event to a single target once and reports the outcome for the admin test button. */
export async function sendSiemTestEvent(target: SiemTarget): Promise<SiemTestResult> {
  const event: StoragebaseAuditEvent = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    type: "siem_config",
    action: "siem.test",
    target: target.id,
    result: "success",
    user: "admin",
    role: "admin",
    details: "StorageBase SIEM test event",
  };
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: storagebaseAuditSiemHeaders(target),
      body: storagebaseAuditSiemPayload(target, event),
      signal: AbortSignal.timeout(target.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    return {
      ok: response.ok,
      status: response.status,
      message: response.ok
        ? `SIEM target accepted the test event (HTTP ${response.status}).`
        : `SIEM target refused the test event (HTTP ${response.status}).`,
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      message:
        error instanceof Error && error.name === "TimeoutError"
          ? "The SIEM target timed out."
          : "The SIEM target could not be reached.",
    };
  }
}

/** Awaits the deliveries in flight, bounded, so shutdown gives them a moment to land. */
export async function flushStoragebaseSiemEvents(): Promise<void> {
  const state = deliveryState();
  if (state.pending.size === 0) return;
  const all = Promise.allSettled([...state.pending]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = storagebaseTimers().setTimeout(resolve, SHUTDOWN_DEADLINE_MS);
    timer.unref?.();
  });
  await Promise.race([all, deadline]);
  if (timer !== undefined) storagebaseTimers().clearTimeout(timer);
}
