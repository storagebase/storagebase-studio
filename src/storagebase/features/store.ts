import { logger } from "@/lib/logger";
import { getForkStore } from "@/storagebase/store";
import {
  DEFAULT_STORAGEBASE_FEATURE_FLAGS,
  FEATURE_FLAGS_RECORD_ID,
  FEATURE_FLAGS_RECORD_KIND,
  normalizeStoragebaseFeatureFlags,
  type StoragebaseFeatureFlag,
  type StoragebaseFeatureFlags,
  type StoragebaseFeatureFlagsState,
  type StoredStoragebaseFeatureFlags,
} from "./types";

/**
 * Server-side feature-flag state (StorageBase fork): persisted as a fork-owned record of kind
 * `"feature-flags"` in `storagebase_records` when `STORAGE_PROVIDER` names sqlite or postgres.
 * With `local` storage there is no durable store, so an administrator's choice lives in process
 * memory and the answer says `persistent: false`; the default is always both flags OFF.
 *
 * Reads never cache across requests, so an admin toggle is seen by the next gated request and by
 * every replica sharing the store. `storagebaseFeatureEnabled` fails closed: a store that cannot
 * be opened answers false rather than risk enabling an export or copy.
 */

interface MemoryFlagState {
  flags: StoragebaseFeatureFlags;
  updatedAt: string | null;
  updatedBy: string | null;
}

const MEMORY_KEY = Symbol.for("storagebase.featureFlags.memory");
const ROUTE = "storagebase/features/store";

function memoryState(): MemoryFlagState {
  const holder = globalThis as { [MEMORY_KEY]?: MemoryFlagState };
  holder[MEMORY_KEY] ??= {
    flags: { ...DEFAULT_STORAGEBASE_FEATURE_FLAGS },
    updatedAt: null,
    updatedBy: null,
  };
  return holder[MEMORY_KEY];
}

function stateFromStored(record: StoredStoragebaseFeatureFlags | undefined): StoragebaseFeatureFlagsState {
  if (record === undefined) {
    return {
      flags: { ...DEFAULT_STORAGEBASE_FEATURE_FLAGS },
      persistent: true,
      updatedAt: null,
      updatedBy: null,
    };
  }
  return {
    flags: normalizeStoragebaseFeatureFlags(record),
    persistent: true,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
    updatedBy: typeof record.updatedBy === "string" ? record.updatedBy : null,
  };
}

/** The effective flags and where they live. Store errors propagate so the admin route can report them. */
export async function readStoragebaseFeatureFlags(): Promise<StoragebaseFeatureFlagsState> {
  const store = await getForkStore();
  if (store === null) {
    const memory = memoryState();
    return {
      flags: { ...memory.flags },
      persistent: false,
      updatedAt: memory.updatedAt,
      updatedBy: memory.updatedBy,
    };
  }
  const records = await store.listRecords<StoredStoragebaseFeatureFlags>(FEATURE_FLAGS_RECORD_KIND);
  return stateFromStored(records.find((record) => (record as { id?: unknown }).id === FEATURE_FLAGS_RECORD_ID));
}

/** One flag's effective value, failing closed when the flag store cannot be read. */
export async function storagebaseFeatureEnabled(flag: StoragebaseFeatureFlag): Promise<boolean> {
  try {
    const state = await readStoragebaseFeatureFlags();
    return state.flags[flag] === true;
  } catch (error) {
    logger.warn("The StorageBase feature flag store could not be read; treating the flag as off", {
      route: ROUTE,
      flag,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Replaces both flags from an admin write: the store when there is one, process memory otherwise. */
export async function writeStoragebaseFeatureFlags(
  flags: StoragebaseFeatureFlags,
  actor: string,
): Promise<StoragebaseFeatureFlagsState> {
  const normalized = normalizeStoragebaseFeatureFlags(flags);
  const updatedAt = new Date().toISOString();
  const store = await getForkStore();
  if (store === null) {
    const memory = memoryState();
    memory.flags = normalized;
    memory.updatedAt = updatedAt;
    memory.updatedBy = actor;
    return { flags: { ...normalized }, persistent: false, updatedAt, updatedBy: actor };
  }
  const record: StoredStoragebaseFeatureFlags = { ...normalized, updatedAt, updatedBy: actor };
  await store.putRecord(FEATURE_FLAGS_RECORD_KIND, FEATURE_FLAGS_RECORD_ID, record, actor);
  return { flags: normalized, persistent: true, updatedAt, updatedBy: actor };
}

/** Test seam: forget the process-memory fallback so each test starts from both flags OFF. */
export function resetStoragebaseFeatureFlagMemoryForTests(): void {
  const holder = globalThis as { [MEMORY_KEY]?: MemoryFlagState };
  delete holder[MEMORY_KEY];
}
