import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import type { StoragebaseAuditEventInput } from "@/storagebase/audit/types";
import type { SiemTarget } from "@/storagebase/audit/siem";

/**
 * GET/POST /api/sb/admin/siem: the session guard, admin role denial audit, masked config read,
 * save with the siem_config audit event, test send (success and SiemConfigError), and every
 * fork-local error code.
 */

class MockSiemConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiemConfigError";
  }
}

const defaultState = {
  targets: [
    {
      id: "elastic",
      url: "https://elastic.example.com/_doc",
      format: "ecs" as const,
      hasToken: true,
      hasHeaders: false,
    },
  ],
  source: "saved" as const,
  persistent: true,
  envConfigured: false,
  updatedAt: "2026-12-30T10:00:00.000Z",
  updatedBy: "admin",
};

let guardAnswer: { response: NextResponse } | { session: { role: string; username: string } } = {
  session: { role: "admin", username: "admin" },
};
const denials: string[] = [];
mock.module("@/lib/api/require-session", () => ({
  guardRoute: async () => guardAnswer,
  adminRequiredResponse: () =>
    NextResponse.json({ error: "Unauthorized. Admin access required.", code: "ADMIN_REQUIRED" }, { status: 403 }),
  auditRoleDenial: (opts: { route: string; session: { username: string } }) => {
    denials.push(`${opts.session.username}@${opts.route}`);
  },
}));

let readError: Error | null = null;
let saveError: Error | null = null;
let targetError: Error | null = null;
let state = defaultState;
let savedInputs: unknown = null;
let savedActor = "";
mock.module("@/storagebase/audit/siem-config", () => ({
  SiemConfigError: MockSiemConfigError,
  readSiemAdminState: async () => {
    if (readError) throw readError;
    return state;
  },
  saveSiemAdminTargets: async (targets: unknown, actor: string) => {
    if (saveError) throw saveError;
    savedInputs = targets;
    savedActor = actor;
    state = { ...state, updatedBy: actor };
    return state;
  },
  prepareSiemTestTarget: async (raw: unknown) => {
    if (targetError) throw targetError;
    return raw as SiemTarget;
  },
}));

let testResult = {
  ok: true,
  status: 202,
  message: "SIEM target accepted the test event (HTTP 202).",
};
let sendError: Error | null = null;
const testedTargets: SiemTarget[] = [];
mock.module("@/storagebase/audit/siem", () => ({
  sendSiemTestEvent: async (target: SiemTarget) => {
    testedTargets.push(target);
    if (sendError) throw sendError;
    return testResult;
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

const { GET, POST } = await import("@/app/api/sb/admin/siem/route");

function request(method: "GET" | "POST", body?: unknown): Request {
  const init: RequestInit = { method, headers: { "user-agent": "siem-admin" } };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json", "user-agent": "siem-admin", "x-forwarded-for": "203.0.113.7" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request("http://localhost:3000/api/sb/admin/siem", init);
}

beforeEach(() => {
  guardAnswer = { session: { role: "admin", username: "admin" } };
  denials.length = 0;
  recorded.length = 0;
  testedTargets.length = 0;
  readError = null;
  saveError = null;
  targetError = null;
  sendError = null;
  auditThrows = false;
  savedInputs = null;
  savedActor = "";
  state = defaultState;
  testResult = { ok: true, status: 202, message: "SIEM target accepted the test event (HTTP 202)." };
});

afterEach(() => {
  recorded.length = 0;
});

describe("GET /api/sb/admin/siem", () => {
  test("answers the guard refusal and audits a non-admin role denial", async () => {
    guardAnswer = {
      response: NextResponse.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, { status: 401 }),
    };
    expect((await GET(request("GET"))).status).toBe(401);

    guardAnswer = { session: { role: "user", username: "bob" } };
    const forbidden = await GET(request("GET"));
    expect(forbidden.status).toBe(403);
    expect(denials).toEqual(["bob@GET /api/sb/admin/siem"]);
  });

  test("returns the masked config with no-store, and 500 on a read failure", async () => {
    const ok = await GET(request("GET"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toEqual(defaultState);

    readError = new Error("store down");
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const failed = await GET(request("GET"));
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({
        error: "The SIEM settings could not be read.",
        code: "SB_SIEM_READ_FAILED",
        statusCode: 500,
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("POST /api/sb/admin/siem", () => {
  test("refuses an invalid body and unknown action", async () => {
    const badBody = await POST(request("POST", "not json"));
    expect(badBody.status).toBe(400);
    expect(await badBody.json()).toMatchObject({ code: "SB_SIEM_INVALID_BODY" });

    const badAction = await POST(request("POST", { action: "other" }));
    expect(badAction.status).toBe(400);
    expect(await badAction.json()).toMatchObject({ code: "SB_SIEM_INVALID_ACTION" });
  });

  test("tests one target and returns its result", async () => {
    const res = await POST(
      request("POST", { action: "test", target: { id: "elastic", url: "https://x", format: "ecs" } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...testResult, targetId: "elastic" });
    expect(testedTargets).toEqual([{ id: "elastic", url: "https://x", format: "ecs" }]);
    expect(recorded).toHaveLength(0);

    testResult = { ok: false, status: 500, message: "refused" };
    const refused = await POST(
      request("POST", { action: "test", target: { id: "elastic", url: "https://x", format: "ecs" } }),
    );
    expect(await refused.json()).toMatchObject({ ok: false, status: 500, message: "refused" });

    targetError = new MockSiemConfigError("target 1 has no http(s) url");
    const invalid = await POST(request("POST", { action: "test", target: {} }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: "target 1 has no http(s) url",
      code: "SB_SIEM_INVALID_TARGET",
      statusCode: 400,
    });

    targetError = null;
    sendError = new Error("unexpected crash");
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const crashed = await POST(request("POST", { action: "test", target: { id: "elastic" } }));
      expect(crashed.status).toBe(500);
      expect(await crashed.json()).toEqual({
        error: "The SIEM test could not be sent.",
        code: "SB_SIEM_TEST_FAILED",
        statusCode: 500,
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("saves targets, records one siem_config audit event, and still succeeds if the audit sink fails", async () => {
    const targets = [{ id: "elastic", url: "https://elastic.example.com/_doc", format: "ecs" }];
    const res = await POST(request("POST", { action: "save", targets }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...defaultState, updatedBy: "admin" });
    expect(savedInputs).toEqual(targets);
    expect(savedActor).toBe("admin");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      type: "siem_config",
      action: "siem.update",
      target: "siem-targets",
      user: "admin",
      role: "admin",
      result: "success",
      details: "targets=1,ids=elastic",
      ip: "203.0.113.7",
      userAgent: "siem-admin",
    });

    auditThrows = true;
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const okWithoutAudit = await POST(request("POST", { action: "save", targets }));
      expect(okWithoutAudit.status).toBe(200);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("an empty saved target list records no ids, a validation error is 400 and a store failure is 500", async () => {
    const empty = await POST(request("POST", { action: "save", targets: [] }));
    expect(empty.status).toBe(200);
    expect(recorded[0]?.details).toBe("targets=1,ids=elastic");

    saveError = new MockSiemConfigError("Duplicate SIEM target id");
    const invalid = await POST(request("POST", { action: "save", targets: [] }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "SB_SIEM_INVALID_TARGET", error: "Duplicate SIEM target id" });

    saveError = new Error("disk full");
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const failed = await POST(request("POST", { action: "save", targets: [] }));
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({
        error: "The SIEM settings could not be saved.",
        code: "SB_SIEM_WRITE_FAILED",
        statusCode: 500,
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("a non-admin save is refused and role-denial audited", async () => {
    guardAnswer = { session: { role: "user", username: "mallory" } };
    const res = await POST(request("POST", { action: "save", targets: [] }));
    expect(res.status).toBe(403);
    expect(denials).toEqual(["mallory@POST /api/sb/admin/siem"]);
    expect(recorded).toHaveLength(0);
  });
});
