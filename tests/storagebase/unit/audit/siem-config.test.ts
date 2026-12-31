import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { logger } from "@/lib/logger";
import { resetStorageEncryptionKey, sealSecret } from "@/lib/storage/encryption";
import { connectionBinding } from "@/lib/storage/envelope-binding";
import type { SecretFieldRecord } from "@/lib/storage/secret-fields";
import type { ForkStore } from "@/storagebase/store/types";
import type { SiemTarget } from "@/storagebase/audit/siem";

/**
 * SIEM target configuration: the masked admin view, env fallback and precedence, durable record
 * sealing/open, secret-preserving updates, validation errors, cache invalidation and test-target
 * resolution.
 */

const KEY = "storagebase-test-encryption-key-0123456789";
const OTHER_KEY = "storagebase-other-encryption-key-9876543210";

let currentStore: ForkStore | null = null;
let storeOpenError: Error | null = null;
let records: Array<Record<string, unknown>> = [];
let puts: Array<{ kind: string; id: string; value: unknown; actor: string }> = [];

mock.module("@/storagebase/store", () => ({
  getForkStore: async () => {
    if (storeOpenError) throw storeOpenError;
    return currentStore;
  },
}));

const {
  prepareSiemTestTarget,
  readSiemAdminState,
  resetSiemConfigForTests,
  resolveEffectiveSiemTargets,
  saveSiemAdminTargets,
  SiemConfigError,
  SIEM_CONFIG_RECORD_ID,
  SIEM_CONFIG_RECORD_KIND,
} = await import("@/storagebase/audit/siem-config");
const { resetStoragebaseSiemForTests } = await import("@/storagebase/audit/siem");

const originalEnv = process.env.STORAGEBASE_SIEM_TARGETS;

function durableStore(): ForkStore {
  return {
    listRecords: async () => records as never,
    putRecord: async (kind: string, id: string, value: unknown, actor: string) => {
      puts.push({ kind, id, value, actor });
      records = [{ ...(value as Record<string, unknown>), id }];
    },
  } as unknown as ForkStore;
}

function target(overrides: Partial<SiemTarget> = {}): SiemTarget {
  return {
    id: "elastic",
    url: "https://elastic.example.com/_doc",
    format: "ecs",
    token: "secret-token",
    headers: { "X-Api-Key": "header-secret" },
    tokenScheme: "ApiKey",
    timeoutMs: 1500,
    attempts: 2,
    index: "main",
    source: "studio",
    sourcetype: "storagebase:audit",
    ...overrides,
  };
}

function bind(targetId: string, field: "token" | "headers") {
  const record = {
    id: targetId,
    name: targetId,
    type: "siem-target",
    createdAt: "2026-01-01T00:00:00.000Z",
  } as unknown as SecretFieldRecord;
  return connectionBinding("storagebase-siem", record, null).field(field);
}

beforeEach(() => {
  process.env.STORAGE_ENCRYPTION_KEY = KEY;
  delete process.env.JWT_SECRET;
  delete process.env.STORAGEBASE_SIEM_TARGETS;
  resetStorageEncryptionKey();
  resetSiemConfigForTests();
  resetStoragebaseSiemForTests();
  currentStore = null;
  storeOpenError = null;
  records = [];
  puts = [];
});

afterEach(() => {
  resetSiemConfigForTests();
  resetStoragebaseSiemForTests();
  resetStorageEncryptionKey();
  if (originalEnv === undefined) delete process.env.STORAGEBASE_SIEM_TARGETS;
  else process.env.STORAGEBASE_SIEM_TARGETS = originalEnv;
});

describe("empty and environment-backed configuration", () => {
  test("empty deployment answers no targets", async () => {
    expect(await readSiemAdminState()).toEqual({
      targets: [],
      source: "none",
      persistent: false,
      envConfigured: false,
      updatedAt: null,
      updatedBy: null,
    });
    expect(await resolveEffectiveSiemTargets()).toEqual([]);
  });

  test("STORAGEBASE_SIEM_TARGETS is the fallback and the admin view masks its secrets", async () => {
    process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([target()]);
    resetSiemConfigForTests();
    resetStoragebaseSiemForTests();
    const state = await readSiemAdminState();
    expect(state).toMatchObject({ source: "environment", persistent: false, envConfigured: true });
    expect(state.targets).toEqual([
      {
        id: "elastic",
        url: "https://elastic.example.com/_doc",
        format: "ecs",
        tokenScheme: "ApiKey",
        hasToken: true,
        hasHeaders: true,
        timeoutMs: 1500,
        attempts: 2,
        index: "main",
        source: "studio",
        sourcetype: "storagebase:audit",
      },
    ]);
    expect(JSON.stringify(state)).not.toContain("secret-token");
    expect(JSON.stringify(state)).not.toContain("header-secret");
    expect(await resolveEffectiveSiemTargets()).toEqual([target()]);
    // Cached effective targets stay until invalidated.
    process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([target({ id: "second" })]);
    expect((await resolveEffectiveSiemTargets())[0]?.id).toBe("elastic");
    resetSiemConfigForTests();
    expect((await resolveEffectiveSiemTargets())[0]?.id).toBe("second");
  });

  test("a minimal target omits every optional admin field", async () => {
    process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([
      { id: "json", url: "https://collector.example.com/events", format: "json" },
    ]);
    resetSiemConfigForTests();
    resetStoragebaseSiemForTests();
    expect((await readSiemAdminState()).targets).toEqual([
      {
        id: "json",
        url: "https://collector.example.com/events",
        format: "json",
        hasToken: false,
        hasHeaders: false,
        timeoutMs: 5000,
        attempts: 3,
      },
    ]);
  });
});

describe("saving targets in process memory", () => {
  test("saves the full target set, masks secrets, preserves secrets on blank update and clears headers with {}", async () => {
    const saved = await saveSiemAdminTargets([target()], "admin");
    expect(saved).toMatchObject({ source: "saved", persistent: false, updatedBy: "admin" });
    expect(typeof saved.updatedAt).toBe("string");
    expect(saved.targets[0]).toMatchObject({ id: "elastic", hasToken: true, hasHeaders: true });
    expect(JSON.stringify(saved)).not.toContain("secret-token");
    expect(await resolveEffectiveSiemTargets()).toEqual([target()]);

    const preserved = await saveSiemAdminTargets(
      [{ id: "elastic", url: "https://elastic.example.com/v2/_doc", format: "ecs" }],
      "bob",
    );
    expect(preserved.updatedBy).toBe("bob");
    expect(preserved.targets[0]).toMatchObject({
      id: "elastic",
      url: "https://elastic.example.com/v2/_doc",
      hasToken: true,
      hasHeaders: true,
    });
    expect(await resolveEffectiveSiemTargets()).toEqual([
      target({
        url: "https://elastic.example.com/v2/_doc",
        timeoutMs: 5000,
        attempts: 3,
        index: undefined,
        source: undefined,
        sourcetype: undefined,
        tokenScheme: undefined,
      }),
    ]);

    const cleared = await saveSiemAdminTargets(
      [{ id: "elastic", url: "https://elastic.example.com/_doc", format: "ecs", headers: {} }],
      "admin",
    );
    expect(cleared.targets[0]).toMatchObject({ hasToken: true, hasHeaders: false });

    const emptied = await saveSiemAdminTargets([], "admin");
    expect(emptied.targets).toEqual([]);
    expect(await resolveEffectiveSiemTargets()).toEqual([]);
  });

  test("saving on top of the environment keeps env secrets for the same id", async () => {
    process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([target()]);
    resetSiemConfigForTests();
    resetStoragebaseSiemForTests();
    const saved = await saveSiemAdminTargets(
      [{ id: "elastic", url: "https://new.example.com/events", format: "ecs" }],
      "admin",
    );
    expect(saved.source).toBe("saved");
    expect(saved.targets[0]).toMatchObject({ hasToken: true, hasHeaders: true });
    expect((await resolveEffectiveSiemTargets())[0]).toMatchObject({
      url: "https://new.example.com/events",
      token: "secret-token",
      headers: { "X-Api-Key": "header-secret" },
    });
  });

  test("invalid saves are refused with a clear SiemConfigError", async () => {
    const cases: Array<[unknown, string]> = [
      ["no array", "SIEM targets must be an array"],
      [[42], "target 1 must be an object"],
      [[{ id: "a", url: "https://x.example.com", format: "ecs", headers: [] }], "header"],
      [[{ id: "a", url: "https://x.example.com", format: "ecs", headers: { "X-A": 1 } }], "object of strings"],
      [[{ id: "a", url: "ftp://x.example.com", format: "ecs" }], "http(s) url"],
      [[{ id: "a", url: "https://x.example.com", format: "ecs", token: 42 }], "token"],
      [[{ id: "a", url: "https://x.example.com", format: "ecs", timeoutMs: 0 }], "timeoutMs"],
      [[{ id: "a", url: "https://x.example.com", format: "ecs", attempts: 0 }], "attempts"],
      [[target({ id: "dup" }), target({ id: "dup" })], 'Duplicate SIEM target id "dup"'],
    ];
    for (const [input, message] of cases) {
      await expect(saveSiemAdminTargets(input, "admin")).rejects.toThrow(message);
    }
    await expect(saveSiemAdminTargets([42], "admin")).rejects.toBeInstanceOf(SiemConfigError);
    expect(puts).toHaveLength(0);
  });
});

describe("durable fork-store configuration", () => {
  test("saves sealed secrets, reads them back masked/opened and records metadata", async () => {
    currentStore = durableStore();
    const saved = await saveSiemAdminTargets([target()], "admin");
    expect(saved).toMatchObject({ source: "saved", persistent: true, updatedBy: "admin" });
    expect(saved.targets[0]).toMatchObject({ hasToken: true, hasHeaders: true });
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ kind: SIEM_CONFIG_RECORD_KIND, id: SIEM_CONFIG_RECORD_ID, actor: "admin" });
    const storedJson = JSON.stringify(puts[0]?.value);
    expect(storedJson).not.toContain("secret-token");
    expect(storedJson).not.toContain("header-secret");
    expect(storedJson).toContain("v2:");
    expect(await resolveEffectiveSiemTargets()).toEqual([target()]);
    expect(await readSiemAdminState()).toMatchObject({
      source: "saved",
      persistent: true,
      updatedBy: "admin",
      targets: [{ id: "elastic", hasToken: true, hasHeaders: true }],
    });
  });

  test("a stored record without targets/updated metadata reads as an empty saved config", async () => {
    currentStore = durableStore();
    records = [{ id: "global", updatedAt: 5, updatedBy: null }];
    const state = await readSiemAdminState();
    expect(state).toMatchObject({
      targets: [],
      source: "saved",
      persistent: true,
      updatedAt: null,
      updatedBy: null,
    });
  });

  test("plaintext and invalid stored secrets are tolerated; unopenable envelopes are dropped with a warning", async () => {
    currentStore = durableStore();
    records = [
      {
        id: "global",
        updatedAt: "2026-02-01T00:00:00.000Z",
        updatedBy: "admin",
        targets: [
          {
            id: "legacy",
            url: "https://legacy.example.com/ingest",
            format: "json",
            token: "plaintext-token",
            headers: JSON.stringify({ "X-Plain": "yes", ignored: 1 }),
          },
        ],
      },
    ];
    resetSiemConfigForTests();
    const state = await readSiemAdminState();
    expect(state.targets[0]).toMatchObject({ id: "legacy", hasToken: true, hasHeaders: true });
    expect((await resolveEffectiveSiemTargets())[0]).toMatchObject({
      token: "plaintext-token",
      headers: { "X-Plain": "yes" },
    });

    // A stored headers blob that is not JSON is ignored with a warning.
    records = [
      {
        id: "global",
        targets: [{ id: "bad-json", url: "https://x.example.com", format: "json", headers: "not json at all" }],
      },
    ];
    resetSiemConfigForTests();
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect((await readSiemAdminState()).targets[0]).toMatchObject({ id: "bad-json", hasHeaders: false });
      expect(warned).toHaveBeenCalledWith("Stored SIEM headers are not valid JSON; ignoring them", {
        route: "storagebase/audit/siem-config",
        target: "bad-json",
      });
    } finally {
      warned.mockRestore();
    }

    // A rotated key makes the envelope unopenable: the secret is treated as absent and warned.
    const sealed = sealSecret("hidden-token", bind("lost", "token"));
    records = [
      {
        id: "global",
        targets: [{ id: "lost", url: "https://lost.example.com", format: "json", token: sealed }],
      },
    ];
    process.env.STORAGE_ENCRYPTION_KEY = OTHER_KEY;
    resetStorageEncryptionKey();
    resetSiemConfigForTests();
    const warnOpen = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect((await readSiemAdminState()).targets[0]).toMatchObject({ id: "lost", hasToken: false });
      expect(warnOpen).toHaveBeenCalledTimes(1);
      expect(warnOpen.mock.calls[0]?.[1]).toMatchObject({
        route: "storagebase/audit/siem-config",
        target: "lost",
        field: "token",
      });
    } finally {
      warnOpen.mockRestore();
    }
  });

  test("a store read failure makes the admin read throw and runtime delivery falls back to env", async () => {
    process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([target({ id: "env-target", token: "env-token" })]);
    resetSiemConfigForTests();
    resetStoragebaseSiemForTests();
    storeOpenError = new Error("database down");
    await expect(readSiemAdminState()).rejects.toThrow("database down");
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const targets = await resolveEffectiveSiemTargets();
      expect(targets).toHaveLength(1);
      expect(targets[0]?.id).toBe("env-target");
      expect(warned).toHaveBeenCalledTimes(1);
    } finally {
      warned.mockRestore();
    }
  });
});

describe("prepareSiemTestTarget", () => {
  test("resolves a single target, preserving stored secrets by id and reporting validation errors", async () => {
    currentStore = durableStore();
    await saveSiemAdminTargets([target()], "admin");
    const prepared = await prepareSiemTestTarget({
      id: "elastic",
      url: "https://elastic.example.com/_doc",
      format: "ecs",
    });
    expect(prepared).toMatchObject({
      id: "elastic",
      token: "secret-token",
      headers: { "X-Api-Key": "header-secret" },
    });
    await expect(prepareSiemTestTarget("not-object")).rejects.toThrow("target 1 must be an object");
    await expect(prepareSiemTestTarget({ id: "bad", url: "not-a-url", format: "ecs" })).rejects.toThrow(
      "target 1 has no http(s) url",
    );
  });

  test("a failing config read during test preparation falls back to the environment targets", async () => {
    process.env.STORAGEBASE_SIEM_TARGETS = JSON.stringify([target({ id: "env" })]);
    resetSiemConfigForTests();
    resetStoragebaseSiemForTests();
    storeOpenError = new Error("store unavailable");
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const prepared = await prepareSiemTestTarget({
        id: "env",
        url: "https://elastic.example.com/_doc",
        format: "ecs",
      });
      expect(prepared).toMatchObject({ id: "env", token: "secret-token" });
      expect(warned).toHaveBeenCalledTimes(1);
    } finally {
      warned.mockRestore();
    }
  });
});
