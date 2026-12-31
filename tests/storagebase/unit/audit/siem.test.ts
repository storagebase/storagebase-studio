import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { logger } from "@/lib/logger";
import type { StoragebaseAuditEvent } from "@/storagebase/audit/types";
import {
  flushStoragebaseSiemEvents,
  parseSiemTargets,
  readSiemTargets,
  resetStoragebaseSiemForTests,
  storagebaseAuditCefLine,
  storagebaseAuditEcsDocument,
  storagebaseAuditSiemHeaders,
  sendSiemTestEvent,
  storagebaseAuditSiemPayload,
  storagebaseAuditSiemSend,
  type SiemTarget,
} from "@/storagebase/audit/siem";

/**
 * The SIEM forwarding layer: configuration parsing (fail-safe, never logs token/URL), the four
 * structured formats (ECS for Elastic, Splunk HEC envelope, CEF for FortiSIEM, canonical JSON),
 * target auth headers, fire-and-forget delivery with bounded retries, and the shutdown join.
 */

const originalFetch = globalThis.fetch;
const originalEnv = process.env.STORAGEBASE_SIEM_TARGETS;

interface FetchCall {
  url: string;
  init: RequestInit;
}

let calls: FetchCall[] = [];
let responses: Array<Response | Error> = [];

function installFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    const next = responses.shift() ?? new Response("{}", { status: 200 });
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
}

function event(overrides: Partial<StoragebaseAuditEvent> = {}): StoragebaseAuditEvent {
  return {
    id: "evt-1",
    timestamp: "2026-12-23T10:20:30.000Z",
    type: "export_operation",
    action: "export.csv",
    target: "query_result_export.csv",
    result: "success",
    user: "alice@example.com",
    role: "admin",
    duration: 12,
    reason: "completed",
    ip: "203.0.113.9",
    userAgent: "probe-agent/1.0",
    connectionId: "conn-1",
    connectionName: "Orders",
    engine: "postgres",
    host: "orders.db.internal",
    database: "orders",
    datasource: "database",
    format: "text/csv",
    statement: "SELECT * FROM orders WHERE id = ?",
    statementKind: "SELECT",
    rowsReturned: 12,
    rowsAffected: 0,
    counts: { bytes: 128, rows: 12 },
    details: "exported rows",
    error: "none",
    authProvider: "oidc",
    subject: "sub-1",
    appRoles: "admin",
    permission: "write",
    grantedBy: "seed",
    accessGroups: "data-team",
    forwardedFor: "198.51.100.7",
    queryId: "q-1",
    correlationId: "corr-1",
    bucket: "query",
    passkey: "pk-1",
    container: "orders",
    engineUser: "db-user",
    ...overrides,
  };
}

function target(overrides: Partial<SiemTarget> = {}): SiemTarget {
  return {
    id: "target-1",
    url: "https://siem.example.com/ingest",
    format: "ecs",
    ...overrides,
  };
}

function configure(targets: unknown): void {
  process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify(targets);
  resetStoragebaseSiemForTests();
}

async function settle(): Promise<void> {
  await flushStoragebaseSiemEvents();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  calls = [];
  responses = [];
  installFetch();
  resetStoragebaseSiemForTests();
  delete process.env.STORAGEBASE_SIEM_TARGETS;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetStoragebaseSiemForTests();
  if (originalEnv === undefined) delete process.env.STORAGEBASE_SIEM_TARGETS;
  else process.env.STORAGEBASE_SIEM_TARGETS = originalEnv;
});

describe("parseSiemTargets and readSiemTargets", () => {
  test("empty or absent config is no targets and no errors", () => {
    expect(parseSiemTargets(undefined)).toEqual({ targets: [], errors: [] });
    expect(parseSiemTargets("   ")).toEqual({ targets: [], errors: [] });
  });

  test("invalid JSON and non-array configs are reported without throwing", () => {
    expect(parseSiemTargets("{not json")).toEqual({
      targets: [],
      errors: ["STORAGEBASE_SIEM_TARGETS is not valid JSON"],
    });
    expect(parseSiemTargets('{"url":"https://x"}')).toEqual({
      targets: [],
      errors: ["STORAGEBASE_SIEM_TARGETS must be a JSON array"],
    });
  });

  test("valid targets default and carry every optional field, invalid entries are skipped with reasons", () => {
    const parsed = parseSiemTargets(
      JSON.stringify([
        { url: "https://elastic.example.com/_doc", format: "ecs" },
        {
          id: "splunk",
          url: "https://splunk.example.com:8088/services/collector/event",
          format: "splunk",
          token: "hec-token",
          index: "audit",
          source: "studio",
          sourcetype: "storagebase:audit",
          timeoutMs: 1500.9,
          attempts: 9,
          headers: { "X-Custom": "yes" },
        },
        {
          id: "cef",
          url: "http://fortisiem.example.com/collector",
          format: "cef",
          tokenScheme: "Bearer",
          token: "t",
        },
        {
          id: "json",
          url: "https://collector.example.com/events",
          format: "json",
          headers: {},
        },
        "not-an-object",
        { id: "no-url", format: "ecs" },
        { url: "not a url", format: "ecs" },
        { url: "ftp://collector.example.com", format: "ecs" },
        { url: "https://x.example.com", format: "syslog" },
        { url: "https://x.example.com", format: "ecs", token: 42 },
        { url: "https://x.example.com", format: "ecs", token: "" },
        { url: "https://x.example.com", format: "ecs", headers: [] },
        { url: "https://x.example.com", format: "ecs", headers: { "X-A": 1 } },
        { url: "https://x.example.com", format: "ecs", timeoutMs: 0 },
        { url: "https://x.example.com", format: "ecs", timeoutMs: "500" },
        { url: "https://x.example.com", format: "ecs", attempts: 0 },
        { url: "https://x.example.com", format: "ecs", attempts: "2" },
      ]),
    );
    expect(parsed.errors).toEqual([
      "target 4 is not an object",
      "target 5 has no http(s) url",
      "target 6 has no http(s) url",
      "target 7 has no http(s) url",
      "target 8 has an unsupported format",
      "target 9 field token must be a string",
      "target 11 headers must be an object",
      "target 12 headers must be string values",
      "target 13 timeoutMs must be a positive number",
      "target 14 timeoutMs must be a positive number",
      "target 15 attempts must be at least 1",
      "target 16 attempts must be at least 1",
    ]);
    expect(parsed.targets).toHaveLength(5);
    expect(parsed.targets[0]).toMatchObject({
      id: "siem-1",
      format: "ecs",
      timeoutMs: 5000,
      attempts: 3,
    });
    expect(parsed.targets[1]).toEqual({
      id: "splunk",
      url: "https://splunk.example.com:8088/services/collector/event",
      format: "splunk",
      token: "hec-token",
      index: "audit",
      source: "studio",
      sourcetype: "storagebase:audit",
      timeoutMs: 1500,
      attempts: 5,
      headers: { "X-Custom": "yes" },
    });
    expect(parsed.targets[2]).toMatchObject({ id: "cef", format: "cef", tokenScheme: "Bearer", token: "t" });
    expect(parsed.targets[3]).toMatchObject({ id: "json", format: "json", headers: {} });
    expect(parsed.targets[4]).toMatchObject({ id: "siem-11", format: "ecs" });
    expect(parsed.targets[4]).not.toHaveProperty("token");
  });

  test("readSiemTargets caches per raw value, warns once per parse and resets", () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([{ url: "https://x.example.com", format: "ecs" }]);
      const first = readSiemTargets();
      expect(first).toHaveLength(1);
      expect(readSiemTargets()).toBe(first);
      expect(warn).not.toHaveBeenCalled();

      process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([
        { url: "https://x.example.com", format: "ecs" },
        { url: "bad", format: "ecs" },
      ]);
      expect(readSiemTargets()).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("target 1 has no http(s) url");
      expect(readSiemTargets()).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("structured formats", () => {
  test("ECS document maps event, user, source, db, host and the full canonical event", () => {
    const doc = storagebaseAuditEcsDocument(event());
    expect(doc).toMatchObject({
      "@timestamp": "2026-12-23T10:20:30.000Z",
      event: {
        kind: "event",
        category: ["database", "file"],
        type: ["access"],
        action: "export.csv",
        outcome: "success",
        id: "evt-1",
        dataset: "storagebase.audit",
        module: "storagebase",
        duration: 12_000_000,
        reason: "completed",
      },
      user: { name: "alice@example.com", roles: ["admin"], domain: "oidc" },
      source: { ip: "203.0.113.9", user_agent: { original: "probe-agent/1.0" } },
      service: { name: "storagebase-studio" },
      db: { system: "postgres", name: "orders", statement: "SELECT * FROM orders WHERE id = ?" },
      host: { name: "orders.db.internal" },
      storagebase: { schema: "storagebase.audit.v1", id: "evt-1", counts: { bytes: 128, rows: 12 } },
    });
  });

  test("ECS categories cover auth, iam, configuration and default events; a minimal event omits empty sections", () => {
    const minimal = storagebaseAuditEcsDocument({
      id: "min",
      timestamp: "2026-12-23T10:20:30.000Z",
      type: "query_execution",
      action: "executed",
      target: "editor",
      result: "failure",
      user: "bob",
      duration: Number.NaN,
    });
    expect(minimal).toMatchObject({
      "@timestamp": "2026-12-23T10:20:30.000Z",
      event: {
        kind: "event",
        category: ["database"],
        type: ["access"],
        action: "executed",
        outcome: "failure",
        id: "min",
        dataset: "storagebase.audit",
        module: "storagebase",
      },
      user: { name: "bob" },
      service: { name: "storagebase-studio" },
      storagebase: { schema: "storagebase.audit.v1", id: "min", type: "query_execution" },
    });
    expect(minimal).not.toHaveProperty("source");
    expect(minimal).not.toHaveProperty("db");
    expect(minimal).not.toHaveProperty("host");
    expect(minimal.event as Record<string, unknown>).not.toHaveProperty("duration");
    expect(storagebaseAuditEcsDocument(event({ type: "feature_flag" })).event).toMatchObject({
      category: ["configuration"],
    });
    expect(storagebaseAuditEcsDocument(event({ type: "siem_config" })).event).toMatchObject({
      category: ["configuration"],
    });
    expect(storagebaseAuditEcsDocument(event({ type: "login_success" })).event).toMatchObject({
      category: ["authentication"],
    });
    expect(storagebaseAuditEcsDocument(event({ type: "permission_denied" })).event).toMatchObject({
      category: ["iam"],
    });
    expect(storagebaseAuditEcsDocument(event({ type: "account" })).event).toMatchObject({ category: ["iam"] });
    expect(storagebaseAuditEcsDocument(event({ type: "managed_connection" })).event).toMatchObject({
      category: ["iam"],
    });
    expect(storagebaseAuditEcsDocument(event({ type: "copy_operation" })).event).toMatchObject({
      category: ["database", "file"],
    });
  });

  test("CEF line is well formed, escapes header and extension values, and handles minimal events", () => {
    const line = storagebaseAuditCefLine(
      event({
        type: "export_operation" as StoragebaseAuditEvent["type"],
        action: "action|with\\pipes\nnewline",
        details: "value=with\\escapes\nline",
      }),
    );
    expect(line).toStartWith(
      "CEF:0|StorageBase|StorageBase Studio|1.0|export_operation|action\\|with\\\\pipes newline|4|",
    );
    expect(line).toContain(`rt=${Date.parse("2026-12-23T10:20:30.000Z")}`);
    expect(line).toContain("externalId=evt-1");
    expect(line).toContain("suser=alice@example.com");
    expect(line).toContain("act=action|with\\\\pipes newline");
    expect(line).toContain("outcome=success");
    expect(line).toContain("reason=completed");
    expect(line).toContain("src=203.0.113.9");
    expect(line).toContain("msg=value\\=with\\\\escapes line");
    expect(line).toContain("cs1Label=Target cs1=query_result_export.csv");
    expect(line).toContain("cs2Label=EventType cs2=export_operation");
    expect(line).toContain("cs3=Orders");
    expect(line).toContain("cs4=postgres");
    expect(line).toContain("cs5=text/csv");
    expect(line).toContain("cs6=database");
    expect(line).toContain("cs7=SELECT * FROM orders WHERE id \\= ?");
    expect(line).toContain('cs8={"bytes":128,"rows":12}');
    expect(line).toContain("cn1Label=RowsReturned cn1=12");
    expect(line).toContain("cn3Label=DurationMs cn3=12");

    const minimal = storagebaseAuditCefLine({
      id: "min",
      timestamp: "not-a-date",
      type: "copy_operation",
      action: "copy.clipboard",
      target: "clipboard",
      result: "failure",
      user: "bob",
      error: "failed",
    });
    expect(minimal).toContain("|8|");
    expect(minimal).toContain("rt=0");
    expect(minimal).toContain("msg=failed");
    expect(minimal).toContain("cs1Label=Target cs1=clipboard");
    expect(minimal).not.toContain("cs7=SELECT");
    expect(minimal).not.toContain("cn1=");
  });

  test("payloads: ECS, Splunk HEC envelope, CEF, canonical JSON", () => {
    const ecsTarget = target({ format: "ecs" });
    const splunkTarget = target({
      format: "splunk",
      index: "storagebase",
      source: "studio",
      sourcetype: "storagebase:audit",
    });
    const splunkDefaultTarget = target({ format: "splunk" });
    const cefTarget = target({ format: "cef" });
    const jsonTarget = target({ format: "json" });

    expect(JSON.parse(storagebaseAuditSiemPayload(ecsTarget, event()))).toMatchObject({
      event: { action: "export.csv" },
    });
    const splunkPayload = JSON.parse(storagebaseAuditSiemPayload(splunkTarget, event()));
    expect(splunkPayload).toMatchObject({
      time: Date.parse("2026-12-23T10:20:30.000Z") / 1000,
      host: "storagebase-studio",
      source: "studio",
      sourcetype: "storagebase:audit",
      index: "storagebase",
      event: { event: { id: "evt-1" } },
    });
    const defaultSplunk = JSON.parse(
      storagebaseAuditSiemPayload(splunkDefaultTarget, event({ timestamp: "not-a-date" })),
    );
    expect(defaultSplunk).toMatchObject({
      time: 0,
      source: "storagebase-studio",
      sourcetype: "storagebase:audit",
    });
    expect(defaultSplunk).not.toHaveProperty("index");
    expect(storagebaseAuditSiemPayload(cefTarget, event())).toStartWith("CEF:0|StorageBase|");
    const jsonPayload = JSON.parse(storagebaseAuditSiemPayload(jsonTarget, event()));
    expect(jsonPayload).toMatchObject({ schema: "storagebase.audit.v1", id: "evt-1", format: "text/csv" });
  });

  test("auth and content-type headers follow the format and allow token scheme/custom overrides", () => {
    expect(storagebaseAuditSiemHeaders(target({ format: "ecs" }))).toEqual({
      "Content-Type": "application/json",
    });
    expect(storagebaseAuditSiemHeaders(target({ format: "ecs", token: "api-key" }))).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer api-key",
    });
    expect(storagebaseAuditSiemHeaders(target({ format: "splunk", token: "hec" }))).toEqual({
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: "Splunk hec",
    });
    expect(
      storagebaseAuditSiemHeaders(
        target({
          format: "cef",
          token: "t",
          tokenScheme: "ApiKey",
          headers: { "X-Custom": "yes", Authorization: "override" },
        }),
      ),
    ).toEqual({
      "Content-Type": "text/plain; charset=utf-8",
      Authorization: "override",
      "X-Custom": "yes",
    });
  });
});

describe("delivery", () => {
  test("no configured targets sends nothing and flushes empty immediately", async () => {
    storagebaseAuditSiemSend(event());
    await flushStoragebaseSiemEvents();
    expect(calls).toHaveLength(0);
  });

  test("each configured target receives its own payload and headers", async () => {
    configure([
      { id: "elastic", url: "https://elastic.example.com/_doc", format: "ecs", token: "es", tokenScheme: "ApiKey" },
      { id: "splunk", url: "https://splunk.example.com/event", format: "splunk", token: "hec" },
      { id: "forti", url: "https://forti.example.com/cef", format: "cef" },
      { id: "generic", url: "https://generic.example.com/json", format: "json" },
    ]);
    storagebaseAuditSiemSend(event());
    await settle();
    expect(calls).toHaveLength(4);
    expect(calls.map((call) => call.url)).toEqual([
      "https://elastic.example.com/_doc",
      "https://splunk.example.com/event",
      "https://forti.example.com/cef",
      "https://generic.example.com/json",
    ]);
    expect(calls[0].init.headers).toMatchObject({ Authorization: "ApiKey es" });
    expect(calls[1].init.headers).toMatchObject({ Authorization: "Splunk hec" });
    expect(String(calls[1].init.body)).toContain('"sourcetype":"storagebase:audit"');
    expect(calls[2].init.headers).toMatchObject({ "Content-Type": "text/plain; charset=utf-8" });
    expect(String(calls[2].init.body)).toStartWith("CEF:0|");
    expect(JSON.parse(String(calls[3].init.body))).toMatchObject({ schema: "storagebase.audit.v1" });
  });

  test("a failed attempt is retried and succeeds; exhausted attempts and thrown fetches warn", async () => {
    configure([
      {
        id: "retry-me",
        url: "https://retry.example.com/ingest",
        format: "json",
        attempts: 2,
      },
    ]);
    responses = [new Response("down", { status: 500 }), new Response("{}", { status: 200 })];
    storagebaseAuditSiemSend(event());
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.url === "https://retry.example.com/ingest")).toBe(true);

    configure([{ id: "dead", url: "https://dead.example.com/ingest", format: "json", attempts: 1 }]);
    responses = [new Response("denied", { status: 403 })];
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      storagebaseAuditSiemSend(event());
      await settle();
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]?.[1]).toEqual({ route: "storagebase/audit/siem", target: "dead", event: "evt-1" });
      expect(JSON.stringify(warned.mock.calls)).not.toContain("token");
    } finally {
      warned.mockRestore();
    }

    configure([{ id: "thrower", url: "https://throw.example.com/ingest", format: "json", attempts: 1 }]);
    responses = [new Error("socket reset")];
    const warnedAgain = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      storagebaseAuditSiemSend(event());
      await settle();
      expect(warnedAgain).toHaveBeenCalledTimes(1);
    } finally {
      warnedAgain.mockRestore();
    }
  });

  test("a dispatcher that throws is caught and logged, never escaping", async () => {
    process.env.STORAGEBASE_SIEM_TARGETS = "{bad json";
    resetStoragebaseSiemForTests();
    const warn = spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("warn exploded");
    });
    const error = spyOn(logger, "error").mockImplementation(() => {});
    try {
      expect(() => storagebaseAuditSiemSend(event())).not.toThrow();
      await flushStoragebaseSiemEvents();
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]?.[0])).toContain("SIEM dispatch could not be started");
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test("sendSiemTestEvent reports acceptance, refusal, timeout and network failure", async () => {
    const target: SiemTarget = {
      id: "probe",
      url: "https://probe.example.com/ingest",
      format: "json",
      timeoutMs: 1000,
    };
    responses = [new Response("{}", { status: 202 })];
    await expect(sendSiemTestEvent(target)).resolves.toEqual({
      ok: true,
      status: 202,
      message: "SIEM target accepted the test event (HTTP 202).",
    });

    responses = [new Response("nope", { status: 403 })];
    await expect(sendSiemTestEvent(target)).resolves.toEqual({
      ok: false,
      status: 403,
      message: "SIEM target refused the test event (HTTP 403).",
    });

    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    responses = [timeout];
    await expect(sendSiemTestEvent(target)).resolves.toEqual({
      ok: false,
      status: null,
      message: "The SIEM target timed out.",
    });

    responses = [new Error("socket closed")];
    await expect(sendSiemTestEvent(target)).resolves.toEqual({
      ok: false,
      status: null,
      message: "The SIEM target could not be reached.",
    });
  });

  test("a pending delivery that outlives the shutdown deadline is cut, not waited on forever", async () => {
    configure([
      {
        id: "slow",
        url: "https://slow.example.com/ingest",
        format: "json",
        timeoutMs: 1,
        attempts: 1,
      },
    ]);
    globalThis.fetch = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      storagebaseAuditSiemSend(event());
      // The shutdown join is bounded; a hanging fetch is cut at the deadline without rejecting.
      const started = Date.now();
      await flushStoragebaseSiemEvents();
      expect(Date.now()).toBeGreaterThanOrEqual(started);
    } finally {
      warn.mockRestore();
    }
  }, 5000);
});
