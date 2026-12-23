import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import type { ForkStore } from "@/storagebase/store/types";
import type { StoragebaseAuditEventInput } from "@/storagebase/audit/types";

/**
 * POST /api/sb/audit/export-copy: the session guard, report validation, the flag gate (403 while
 * OFF), the server-owned identity/request fields on the recorded event, and the error codes.
 */

let guardAnswer: { response: NextResponse } | { session: { role: string; username: string } } = {
  session: { role: "admin", username: "admin" },
};
mock.module("@/lib/api/require-session", () => ({
  guardRoute: async () => guardAnswer,
}));

let store: ForkStore | null = null;
let storeError: Error | null = null;
mock.module("@/storagebase/store", () => ({
  getForkStore: async () => {
    if (storeError) throw storeError;
    return store;
  },
}));

const recorded: StoragebaseAuditEventInput[] = [];
let auditThrows = false;
mock.module("@/storagebase/audit/sink", () => ({
  recordStoragebaseAuditEvent: (event: StoragebaseAuditEventInput) => {
    if (auditThrows) throw new Error("sink refused");
    recorded.push(event);
  },
}));

const { POST } = await import("@/app/api/sb/audit/export-copy/route");
const { resetStoragebaseFeatureFlagMemoryForTests } = await import("@/storagebase/features/store");

function request(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/sb/audit/export-copy", {
    method: "POST",
    headers: { "Content-Type": "application/json", "user-agent": "export-agent", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function setEnabled(flags: { export: boolean; copy: boolean }): void {
  storeError = null;
  store = {
    listRecords: async () => [{ id: "global", ...flags, updatedAt: "t", updatedBy: "admin" }] as never,
    putRecord: async () => {},
    deleteRecord: async () => {},
    appendAuditEvent: async () => {},
    queryAuditEvents: async () => ({ events: [], nextCursor: null }),
  };
}

beforeEach(() => {
  guardAnswer = { session: { role: "admin", username: "admin@example.com" } };
  store = null;
  storeError = null;
  recorded.length = 0;
  auditThrows = false;
  resetStoragebaseFeatureFlagMemoryForTests();
});

afterEach(() => {
  resetStoragebaseFeatureFlagMemoryForTests();
});

describe("POST /api/sb/audit/export-copy", () => {
  test("returns the guard's refusal and refuses a malformed report", async () => {
    guardAnswer = {
      response: NextResponse.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, { status: 401 }),
    };
    expect((await POST(request({}))).status).toBe(401);

    guardAnswer = { session: { role: "admin", username: "admin" } };
    const malformed: unknown[] = [
      {},
      { kind: "other" },
      { kind: "export", action: 42 },
      { kind: "export", counts: "many" },
      { kind: "export", counts: [] },
      { kind: "export", counts: { bytes: "42" } },
    ];
    for (const body of malformed) {
      const res = await POST(request(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "SB_AUDIT_INVALID_REPORT" });
    }
    const notObject = await POST(request("not json"));
    expect(notObject.status).toBe(400);
    expect(await notObject.json()).toMatchObject({ code: "SB_AUDIT_INVALID_BODY" });
    expect(recorded).toHaveLength(0);
  });

  test("refuses while the requested flag is OFF, with the admin sentence", async () => {
    const exportOff = await POST(request({ kind: "export" }));
    expect(exportOff.status).toBe(403);
    expect(await exportOff.json()).toEqual({
      error: "Exporting is disabled by the administrator.",
      code: "SB_FEATURE_DISABLED",
      statusCode: 403,
    });
    const copyOff = await POST(request({ kind: "copy" }));
    expect(copyOff.status).toBe(403);
    expect((await copyOff.json()).error).toBe("Copying is disabled by the administrator.");
    expect(recorded).toHaveLength(0);

    // The process-memory fallback can enable a flag too (local storage deployments).
    setEnabled({ export: true, copy: false });
  });

  test("records an export event with server identity/request fields and the report metadata", async () => {
    setEnabled({ export: true, copy: true });
    const res = await POST(
      request(
        {
          kind: "export",
          action: "  export.csv  ",
          target: " query_result_export.csv ",
          format: "text/csv",
          datasource: "database",
          connectionId: "conn-1",
          connectionName: "Orders",
          engine: "postgres",
          counts: { bytes: 128, rows: 3 },
        },
        { "x-forwarded-for": "203.0.113.9" },
      ),
    );
    expect(res.status).toBe(200);
    const answer = (await res.json()) as { recorded: boolean; id: string };
    expect(answer.recorded).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      id: answer.id,
      type: "export_operation",
      action: "export.csv",
      target: "query_result_export.csv",
      format: "text/csv",
      datasource: "database",
      connectionId: "conn-1",
      connectionName: "Orders",
      engine: "postgres",
      user: "admin@example.com",
      role: "admin",
      result: "success",
      counts: { bytes: 128, rows: 3 },
      ip: "203.0.113.9",
      userAgent: "export-agent",
    });
  });

  test("records a copy event with defaults and no counts for an empty metadata body", async () => {
    setEnabled({ export: false, copy: true });
    const res = await POST(request({ kind: "copy", counts: {} }));
    expect(res.status).toBe(200);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      type: "copy_operation",
      action: "copy.clipboard",
      target: "clipboard",
      format: "text",
      result: "success",
    });
    expect(recorded[0]).not.toHaveProperty("counts");
    expect(recorded[0]).not.toHaveProperty("datasource");
    expect(recorded[0]).not.toHaveProperty("connectionId");
  });

  test("a session with no username falls back to its role; an unreadable flag store fails closed", async () => {
    storeError = new Error("store down");
    const logged = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const refused = await POST(request({ kind: "export" }));
      expect(refused.status).toBe(403);
      expect(recorded).toHaveLength(0);
    } finally {
      logged.mockRestore();
    }

    setEnabled({ export: true, copy: true });
    guardAnswer = { session: { role: "admin", username: "" } };
    const res = await POST(request({ kind: "export", target: "" }));
    expect(res.status).toBe(200);
    expect(recorded[0]).toMatchObject({ user: "admin", role: "admin", target: "file" });
  });

  test("answers 500 with the fork code when recording throws", async () => {
    setEnabled({ export: true, copy: true });
    auditThrows = true;
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const res = await POST(request({ kind: "export" }));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: "The audit event could not be recorded.",
        code: "SB_AUDIT_RECORD_FAILED",
        statusCode: 500,
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});
