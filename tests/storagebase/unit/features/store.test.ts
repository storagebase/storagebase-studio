import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { logger } from "@/lib/logger";
import type { ForkStore } from "@/storagebase/store/types";

let currentStore: ForkStore | null = null;
let storeError: Error | null = null;

mock.module("@/storagebase/store", () => ({
  getForkStore: async () => {
    if (storeError) throw storeError;
    return currentStore;
  },
}));

const {
  readStoragebaseFeatureFlags,
  resetStoragebaseFeatureFlagMemoryForTests,
  storagebaseFeatureEnabled,
  writeStoragebaseFeatureFlags,
} = await import("@/storagebase/features/store");
const {
  DEFAULT_STORAGEBASE_FEATURE_FLAGS,
  FEATURE_FLAGS_RECORD_ID,
  FEATURE_FLAGS_RECORD_KIND,
  isStoragebaseFeatureFlag,
  normalizeStoragebaseFeatureFlags,
} = await import("@/storagebase/features/types");

interface FakeStore {
  records: Array<Record<string, unknown>>;
  put: Array<{ kind: string; id: string; value: unknown; actor: string }>;
  listError?: Error;
  putError?: Error;
}

function fakeStore(): { store: FakeStore; forkStore: ForkStore } {
  const fake: FakeStore = { records: [], put: [] };
  const forkStore = {
    listRecords: async () => {
      if (fake.listError) throw fake.listError;
      return fake.records;
    },
    putRecord: async (kind: string, id: string, value: unknown, actor: string) => {
      if (fake.putError) throw fake.putError;
      fake.put.push({ kind, id, value, actor });
      fake.records = fake.records.filter((record) => record.id !== id);
      fake.records.push({ ...(value as Record<string, unknown>), id });
    },
  } as unknown as ForkStore;
  return { store: fake, forkStore };
}

beforeEach(() => {
  currentStore = null;
  storeError = null;
  resetStoragebaseFeatureFlagMemoryForTests();
});

afterEach(() => {
  resetStoragebaseFeatureFlagMemoryForTests();
});

describe("feature flag vocabulary", () => {
  test("only export, copy and messaging are flags, and normalization fails closed", () => {
    expect(isStoragebaseFeatureFlag("export")).toBe(true);
    expect(isStoragebaseFeatureFlag("copy")).toBe(true);
    expect(isStoragebaseFeatureFlag("messaging")).toBe(true);
    expect(isStoragebaseFeatureFlag("both")).toBe(false);
    expect(isStoragebaseFeatureFlag(null)).toBe(false);

    expect(normalizeStoragebaseFeatureFlags(undefined)).toEqual(DEFAULT_STORAGEBASE_FEATURE_FLAGS);
    expect(normalizeStoragebaseFeatureFlags(null)).toEqual({ export: false, copy: false, messaging: false });
    expect(normalizeStoragebaseFeatureFlags({ export: "true", copy: 1 })).toEqual({
      export: false,
      copy: false,
      messaging: false,
    });
    expect(normalizeStoragebaseFeatureFlags({ export: true, copy: true, messaging: true })).toEqual({
      export: true,
      copy: true,
      messaging: true,
    });
    expect(DEFAULT_STORAGEBASE_FEATURE_FLAGS).toEqual({ export: false, copy: false, messaging: false });
    expect([DEFAULT_STORAGEBASE_FEATURE_FLAGS].map((flags) => flags.export)).toEqual([false]);
  });
});

describe("process-memory fallback (local storage)", () => {
  test("defaults every flag OFF, persists an admin write in process and reports non-persistent", async () => {
    const initial = await readStoragebaseFeatureFlags();
    expect(initial).toEqual({
      flags: { export: false, copy: false, messaging: false },
      persistent: false,
      updatedAt: null,
      updatedBy: null,
    });
    expect(await storagebaseFeatureEnabled("export")).toBe(false);

    const saved = await writeStoragebaseFeatureFlags({ export: true, copy: false, messaging: true }, "admin");
    expect(saved.flags).toEqual({ export: true, copy: false, messaging: true });
    expect(saved.persistent).toBe(false);
    expect(saved.updatedBy).toBe("admin");
    expect(typeof saved.updatedAt).toBe("string");
    expect((await readStoragebaseFeatureFlags()).flags).toEqual({ export: true, copy: false, messaging: true });
    expect(await storagebaseFeatureEnabled("export")).toBe(true);
    expect(await storagebaseFeatureEnabled("copy")).toBe(false);
    expect(await storagebaseFeatureEnabled("messaging")).toBe(true);

    resetStoragebaseFeatureFlagMemoryForTests();
    expect((await readStoragebaseFeatureFlags()).flags).toEqual({ export: false, copy: false, messaging: false });
  });
});

describe("durable fork-store records", () => {
  test("no record answers the defaults persistently", async () => {
    const { forkStore } = fakeStore();
    currentStore = forkStore;
    const state = await readStoragebaseFeatureFlags();
    expect(state).toEqual({
      flags: { export: false, copy: false, messaging: false },
      persistent: true,
      updatedAt: null,
      updatedBy: null,
    });
  });

  test("a global record is read fail-closed, ignoring other ids and non-boolean values", async () => {
    const { forkStore, store } = fakeStore();
    store.records = [
      { id: "other", export: true, copy: true, updatedAt: "x", updatedBy: "x" },
      {
        id: FEATURE_FLAGS_RECORD_ID,
        export: true,
        copy: "yes",
        messaging: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
        updatedBy: "alice",
      },
    ];
    currentStore = forkStore;
    const state = await readStoragebaseFeatureFlags();
    expect(state).toEqual({
      flags: { export: true, copy: false, messaging: true },
      persistent: true,
      updatedAt: "2026-01-01T00:00:00.000Z",
      updatedBy: "alice",
    });
  });

  test("writing stores the normalized record under the known kind and id and normalizes odd input", async () => {
    const { forkStore, store } = fakeStore();
    currentStore = forkStore;
    const saved = await writeStoragebaseFeatureFlags(
      { export: true, copy: "true", messaging: 1 } as unknown as {
        export: boolean;
        copy: boolean;
        messaging: boolean;
      },
      "admin",
    );
    expect(saved.flags).toEqual({ export: true, copy: false, messaging: false });
    expect(saved.persistent).toBe(true);
    expect(store.put).toHaveLength(1);
    expect(store.put[0]).toMatchObject({
      kind: FEATURE_FLAGS_RECORD_KIND,
      id: FEATURE_FLAGS_RECORD_ID,
      actor: "admin",
      value: { export: true, copy: false, messaging: false, updatedBy: "admin" },
    });
  });

  test("store failures propagate from the read/write helpers and make the gate fail closed", async () => {
    const { forkStore, store } = fakeStore();
    store.listError = new Error("db down");
    currentStore = forkStore;
    await expect(readStoragebaseFeatureFlags()).rejects.toThrow("db down");
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect(await storagebaseFeatureEnabled("export")).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toMatchObject({ flag: "export", error: "db down" });
    } finally {
      warn.mockRestore();
    }

    const second = fakeStore();
    second.store.putError = new Error("write refused");
    currentStore = second.forkStore;
    await expect(writeStoragebaseFeatureFlags({ export: true, copy: true, messaging: true }, "admin")).rejects.toThrow(
      "write refused",
    );
  });

  test("getForkStore throwing is handled as an unreadable store by the gate", async () => {
    storeError = new Error("store unavailable");
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect(await storagebaseFeatureEnabled("copy")).toBe(false);
      expect(warn.mock.calls[0]?.[1]).toMatchObject({ error: "store unavailable" });
    } finally {
      warn.mockRestore();
    }
  });
});
