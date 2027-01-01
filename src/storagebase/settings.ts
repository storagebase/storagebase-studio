/**
 * Environment settings owned by the StorageBase fork, spread into Studio's settings list so the
 * upstream census in tests/unit/lib/settings/definitions.test.ts sees every variable the fork
 * documents in .env.example. None has an admin control: they are deployment configuration.
 */
import type { SettingDefinition } from "@/lib/settings/definitions";

export const STORAGEBASE_SETTINGS = {
  STORAGEBASE_AUDIT_RETENTION_DAYS: {
    group: "storage",
    label: "Audit retention",
    help: "Days StorageBase keeps audit rows before pruning, with zero keeping all.",
    class: "public",
  },
  STORAGEBASE_RESOURCE_SEED_PATH: {
    group: "connections",
    label: "Resource seed file",
    help: "Path to the YAML file that preconfigures StorageBase resource connections.",
    class: "public",
  },
  STORAGEBASE_SIEM_TARGETS: {
    group: "governance",
    label: "SIEM targets",
    help: "JSON list of security targets that receive StorageBase audit events.",
    class: "secret",
  },
} as const satisfies Record<string, SettingDefinition>;
