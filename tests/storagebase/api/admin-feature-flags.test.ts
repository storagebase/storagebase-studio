import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import type { ForkStore } from "@/storagebase/store/types";
import type { StoragebaseAuditEventInput } from "@/storagebase/audit/types";

/**
 * GET/POST /api/sb/admin/feature-flags: the guard, the admin role check and its denial audit,
 * reading/writing both the process-memory fallback and the durable fork-store record, the
 * feature_flag audit event, and every fork-local error code.
 */

type GuardAnswer = { response: NextResponse } | { session: { role: string; username: string } };
let guardAnswer: GuardAnswer = { session: { role: "admin", username: "admin" } };
const denials: string[] = [];

mock.module("@/lib/api/require-session", () => ({
  guardRoute: async () => guardAnswer,
  adminRequiredResponse: () =>
    NextResponse.json({ error: "Unauthorized. Admin access required.", code: "ADMIN_REQUIRED" }, { status: 403 }),
  auditRoleDenial: (opts: { route: string; session: { username: string } }) => {
    denials.push(`${opts.session.username}@${opts.route}`);
  },
}));

interface FakeStore {
  records: Array<Record<string, unknown>>;
  puts: Array<{ kind: string; id: string; value: unknown; actor: string }>;
  listError?: Error;
  putError?: Error;
}
let currentStore: ForkStore | null = null;
let storeOpenError: Error | null = null;
let fake: FakeStore = { records: [], puts: [] };

mock.module("@/storagebase/store", () => ({
  getForkStore: async () => {
    if (storeOpenError) throw storeOpenError;
    return currentStore;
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

const { GET, POST } = await import("@/app/api/sb/admin/feature-flags/route");
const { resetStoragebaseFeatureFlagMemoryForTests } = await import("@/storagebase/features/store");

function request(method: "GET" | "POST", body?: unknown): Request {
  const init: RequestInit = { method };
  if (typeof body === "string") {
    init.body = body;
    init.headers = { "Content-Type": "application/json" };
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = {
      "Content-Type": "application/json",
      "user-agent": "probe-agent",
      "x-forwarded-for": "203.0.113.9",
    };
  }
  return new Request("http://localhost:3000/api/sb/admin/feature-flags", init);
}

function durableStore(): ForkStore {
  fake = { records: [], puts: [] };
  return {
    listRecords: async () => {
      if (fake.listError) throw fake.listError;
      return fake.records as never;
    },
    putRecord: async (kind: string, id: string, value: unknown, actor: string) => {
      if (fake.putError) throw fake.putError;
      fake.puts.push({ kind, id, value, actor });
      fake.records = [{ ...(value as Record<string, unknown>), id }];
    },
  } as unknown as ForkStore;
}

beforeEach(() => {
  guardAnswer = { session: { role: "admin", username: "admin" } };
  denials.length = 0;
  recorded.length = 0;
  auditThrows = false;
  currentStore = null;
  storeOpenError = null;
  resetStoragebaseFeatureFlagMemoryForTests();
});

afterEach(() => {
  resetStoragebaseFeatureFlagMemoryForTests();
});

describe("GET /api/sb/admin/feature-flags", () => {
  test("answers the guard's refusal, and audits a non-admin role denial", async () => {
    guardAnswer = {
      response: NextResponse.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, { status: 401 }),
    };
    const denied = await GET(request("GET"));
    expect(denied.status).toBe(401);

    guardAnswer = { session: { role: "user", username: "bob" } };
    const forbidden = await GET(request("GET"));
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: "ADMIN_REQUIRED" });
    expect(denials).toEqual(["bob@GET /api/sb/admin/feature-flags"]);
  });

  test("answers both flags OFF by default, then the durable record's flags, with no-store header", async () => {
    const initial = await GET(request("GET"));
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(await initial.json()).toEqual({
      flags: { export: false, copy: false, messaging: false },
      persistent: false,
      updatedAt: null,
      updatedBy: null,
    });

    currentStore = durableStore();
    fake.records = [
      {
        id: "global",
        export: true,
        copy: false,
        messaging: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
        updatedBy: "alice",
      },
    ];
    const stored = await GET(request("GET"));
    expect(await stored.json()).toEqual({
      flags: { export: true, copy: false, messaging: true },
      persistent: true,
      updatedAt: "2026-01-01T00:00:00.000Z",
      updatedBy: "alice",
    });
  });

  test("answers 500 with the fork code when the flag store cannot be read", async () => {
    currentStore = durableStore();
    fake.listError = new Error("db gone");
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const res = await GET(request("GET"));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: "The feature flags could not be read.",
        code: "SB_FEATURE_FLAGS_READ_FAILED",
        statusCode: 500,
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("POST /api/sb/admin/feature-flags", () => {
  test("refuses a malformed body and missing/non-boolean flags with the fork code", async () => {
    for (const [body, expected] of [
      ["not json", { code: "SB_FEATURE_FLAGS_INVALID_BODY", error: "Invalid request body" }],
      [{ export: true }, { code: "SB_FEATURE_FLAGS_INVALID_BODY", error: "The feature flags must be booleans." }],
      [{ export: "yes", copy: true }, { code: "SB_FEATURE_FLAGS_INVALID_BODY" }],
      [{ export: true, copy: 0 }, { code: "SB_FEATURE_FLAGS_INVALID_BODY" }],
      [{ export: true, copy: true, messaging: "yes" }, { code: "SB_FEATURE_FLAGS_INVALID_BODY" }],
    ] as const) {
      const res = await POST(request("POST", body as unknown));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ...expected, statusCode: 400 });
    }
    expect(recorded).toHaveLength(0);
  });

  test("writes the process-memory fallback, records one feature_flag audit event and answers", async () => {
    const res = await POST(request("POST", { export: true, copy: false, messaging: true }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      flags: { export: boolean; copy: boolean; messaging: boolean };
      persistent: boolean;
      updatedAt: string;
      updatedBy: string;
    };
    expect(body.flags).toEqual({ export: true, copy: false, messaging: true });
    expect(body.persistent).toBe(false);
    expect(body.updatedBy).toBe("admin");
    expect(typeof body.updatedAt).toBe("string");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      type: "feature_flag",
      action: "feature.update",
      target: "feature-flags",
      user: "admin",
      role: "admin",
      result: "success",
      details: "export=true,copy=false,messaging=true",
      ip: "203.0.113.9",
      userAgent: "probe-agent",
    });
    expect(typeof recorded[0].id).toBe("string");
  });

  test("persists to the fork store when configured", async () => {
    currentStore = durableStore();
    const res = await POST(request("POST", { export: false, copy: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      flags: { export: false, copy: true, messaging: false },
      persistent: true,
    });
    expect(fake.puts).toHaveLength(1);
    expect(fake.puts[0]).toMatchObject({
      kind: "feature-flags",
      id: "global",
      actor: "admin",
      value: { export: false, copy: true, messaging: false, updatedBy: "admin" },
    });
  });

  test("answers 500 when the write fails, and still succeeds when only the audit sink fails", async () => {
    currentStore = durableStore();
    fake.putError = new Error("disk full");
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const failed = await POST(request("POST", { export: true, copy: true, messaging: true }));
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({
        error: "The feature flags could not be saved.",
        code: "SB_FEATURE_FLAGS_WRITE_FAILED",
        statusCode: 500,
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }

    currentStore = null;
    auditThrows = true;
    const auditLogged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const ok = await POST(request("POST", { export: true, copy: true, messaging: true }));
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ flags: { export: true, copy: true, messaging: true } });
      expect(auditLogged).toHaveBeenCalledTimes(1);
    } finally {
      auditLogged.mockRestore();
    }
  });

  test("a non-admin write is refused and audited through the role-denial path", async () => {
    guardAnswer = { session: { role: "user", username: "mallory" } };
    const res = await POST(request("POST", { export: true, copy: true, messaging: true }));
    expect(res.status).toBe(403);
    expect(denials).toEqual(["mallory@POST /api/sb/admin/feature-flags"]);
    expect(recorded).toHaveLength(0);
  });
});
