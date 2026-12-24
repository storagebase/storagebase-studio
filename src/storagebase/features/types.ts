/**
 * The fork's admin-controlled feature flags (StorageBase fork): export, copy and the Messaging
 * module are switched off by default and only an administrator can turn any on. Export/copy apply
 * to every datasource the studio serves; `messaging` shows the Messaging section in the rail and
 * enables its Kafka workbench and routes.
 *
 * Kept in the fork namespace and never added to an upstream closed union (STORAGEBASE.md P3): the
 * flag vocabulary is this module's own, and the shape is normalized fail-closed — only a literal
 * `true` enables a flag, so a malformed stored record or answer can never silently enable one.
 */

export const STORAGEBASE_FEATURE_FLAGS = ["export", "copy", "messaging"] as const;

export type StoragebaseFeatureFlag = (typeof STORAGEBASE_FEATURE_FLAGS)[number];

export type StoragebaseFeatureFlags = Record<StoragebaseFeatureFlag, boolean>;

/** Every flag OFF: the default before an administrator enables one. */
export const DEFAULT_STORAGEBASE_FEATURE_FLAGS: StoragebaseFeatureFlags = Object.freeze({
  export: false,
  copy: false,
  messaging: false,
});

/** The fork store record kind and id the admin toggles are persisted under. */
export const FEATURE_FLAGS_RECORD_KIND = "feature-flags";
export const FEATURE_FLAGS_RECORD_ID = "global";

export interface StoredStoragebaseFeatureFlags extends StoragebaseFeatureFlags {
  updatedAt: string;
  updatedBy: string;
}

export interface StoragebaseFeatureFlagsState {
  flags: StoragebaseFeatureFlags;
  /** Whether the server store holds the state; false for the process-memory fallback. */
  persistent: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** Whether a feature name is one of the fork's flags. */
export function isStoragebaseFeatureFlag(value: unknown): value is StoragebaseFeatureFlag {
  return value === "export" || value === "copy" || value === "messaging";
}

/** Fail-closed normalization: any value other than literal `true` reads as false. */
export function normalizeStoragebaseFeatureFlags(value: unknown): StoragebaseFeatureFlags {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  return {
    export: record.export === true,
    copy: record.copy === true,
    messaging: record.messaging === true,
  };
}
