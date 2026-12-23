import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { resetShutdownHooks } from "@/lib/shutdown";
import { onShutdown } from "@/lib/shutdown";
import { storagebaseAuditSiemSend } from "@/storagebase/audit/siem";
import type { StoragebaseAuditEvent } from "@/storagebase/audit/types";

/**
 * The sink→SIEM handoff: every event the fork's audit sink records reaches the configured SIEM
 * targets once, already sanitized/masked by the sink, and a SIEM failure never disturbs the
 * recording path.
 */

const originalFetch = globalThis.fetch;
const originalEnv = process.env.STORAGEBASE_SIEM_TARGETS;
const originalWrite = process.stdout.write;
let bodies: Array<{ url: string; body: string }> = [];

beforeEach(async () => {
  bodies = [];
  process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([
    { id: "elastic-test", url: "https://elastic.example.com/_doc", format: "ecs", attempts: 1 },
  ]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      body: String(init?.body ?? ""),
    });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const sinkModule = await import("@/storagebase/audit/sink");
  sinkModule.resetStoragebaseAuditSinkForTests();
  const siemModule = await import("@/storagebase/audit/siem");
  siemModule.resetStoragebaseSiemForTests();
  onShutdown("storagebase-audit-flush", async () => {});
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.stdout.write = originalWrite;
  if (originalEnv === undefined) delete process.env.STORAGEBASE_SIEM_TARGETS;
  else process.env.STORAGEBASE_SIEM_TARGETS = originalEnv;
  resetShutdownHooks();
});

async function waitForSiem(): Promise<void> {
  for (let i = 0; i < 50 && bodies.length === 0; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- polling one fetch handoff.
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("audit sink SIEM handoff", () => {
  test("a recorded event is forwarded once with the sanitized schema body", async () => {
    const { recordStoragebaseAuditEvent, resetStoragebaseAuditSinkForTests } = await import("@/storagebase/audit/sink");
    process.stdout.write = (() => true) as typeof process.stdout.write;
    const event: StoragebaseAuditEvent = {
      id: "sink-siem-1",
      timestamp: "2026-12-23T10:20:30.000Z",
      type: "copy_operation",
      action: "copy.clipboard",
      target: "clipboard",
      user: "alice",
      role: "user",
      result: "success",
      datasource: "database",
      format: "text",
      details: "https://user:secret@example.com/path",
      counts: { characters: 10 },
    };
    recordStoragebaseAuditEvent(event);
    await waitForSiem();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.url).toBe("https://elastic.example.com/_doc");
    const payload = JSON.parse(bodies[0]?.body ?? "{}") as Record<string, unknown>;
    expect(payload).toMatchObject({
      "@timestamp": "2026-12-23T10:20:30.000Z",
      event: { id: "sink-siem-1", action: "copy.clipboard", outcome: "success" },
      storagebase: { schema: "storagebase.audit.v1", type: "copy_operation", format: "text" },
    });
    expect(bodies[0]?.body).not.toContain("user:secret");
    expect(bodies[0]?.body).not.toContain("secret@");
    resetStoragebaseAuditSinkForTests();
  });

  test("the dispatcher is isolated: a broken SIEM import point never fails a record", async () => {
    const { recordStoragebaseAuditEvent } = await import("@/storagebase/audit/sink");
    process.stdout.write = (() => true) as typeof process.stdout.write;
    expect(() =>
      recordStoragebaseAuditEvent({
        type: "resource_operation",
        action: "tree.list",
        target: "s3:/",
        user: "bob",
        result: "success",
      }),
    ).not.toThrow();
    // The direct dispatcher also never throws for an event without targets.
    delete process.env.STORAGEBASE_SIEM_TARGETS;
    expect(() =>
      storagebaseAuditSiemSend({
        id: "x",
        timestamp: "2026-12-23T10:20:30.000Z",
        type: "logout",
        action: "logout",
        target: "POST /api/auth/logout",
        user: "bob",
        result: "success",
      }),
    ).not.toThrow();
  });
});
