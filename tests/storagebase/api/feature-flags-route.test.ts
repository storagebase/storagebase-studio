import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import type { ForkStore } from "@/storagebase/store/types";

/** POST /api/sb/feature-flags: the session guard, effective flags, no-store, and fail-closed read errors. */

let guardAnswer: { response: NextResponse } | { session: { role: string; username: string } } = {
  session: { role: "user", username: "alice" },
};
mock.module("@/lib/api/require-session", () => ({
  guardRoute: async () => guardAnswer,
}));

let store: ForkStore | null = null;
let openError: Error | null = null;
let records: Array<Record<string, unknown>> = [];
mock.module("@/storagebase/store", () => ({
  getForkStore: async () => {
    if (openError) throw openError;
    return store;
  },
}));

const { POST } = await import("@/app/api/sb/feature-flags/route");
const { resetStoragebaseFeatureFlagMemoryForTests } = await import("@/storagebase/features/store");

function request(): Request {
  return new Request("http://localhost:3000/api/sb/feature-flags", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

beforeEach(() => {
  guardAnswer = { session: { role: "user", username: "alice" } };
  store = null;
  openError = null;
  records = [];
  resetStoragebaseFeatureFlagMemoryForTests();
});

afterEach(() => {
  resetStoragebaseFeatureFlagMemoryForTests();
});

describe("POST /api/sb/feature-flags", () => {
  test("returns the guard's refusal for an anonymous caller", async () => {
    guardAnswer = {
      response: NextResponse.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, { status: 401 }),
    };
    const res = await POST(request());
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "AUTH_REQUIRED" });
  });

  test("answers the memory fallback's flags with no-store, default both OFF", async () => {
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ flags: { export: false, copy: false, messaging: false }, persistent: false });
  });

  test("answers the durable record's flags when the store is configured", async () => {
    store = { listRecords: async () => records as never } as unknown as ForkStore;
    records = [{ id: "global", export: true, copy: true, messaging: true, updatedAt: "t", updatedBy: "admin" }];
    const res = await POST(request());
    expect(await res.json()).toEqual({ flags: { export: true, copy: true, messaging: true }, persistent: true });
  });

  test("fails closed to both OFF and logs when the store cannot be read", async () => {
    openError = new Error("no database");
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const res = await POST(request());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ flags: { export: false, copy: false, messaging: false }, persistent: false });
      expect(warned).toHaveBeenCalledTimes(1);
    } finally {
      warned.mockRestore();
    }
  });
});
