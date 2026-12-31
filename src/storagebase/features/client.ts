"use client";

import { useSyncExternalStore } from "react";
import { appFetch } from "@/lib/config/base-path";
import { toast } from "sonner";
import {
  DEFAULT_STORAGEBASE_FEATURE_FLAGS,
  normalizeStoragebaseFeatureFlags,
  type StoragebaseFeatureFlag,
  type StoragebaseFeatureFlags,
} from "./types";

/**
 * The browser side of the fork feature flags (StorageBase fork): the app shell installs the state
 * and reads the server's answer; every gated control reads the snapshot through
 * `useStoragebaseFeatureFlags`, and the leaf gates (`storagebaseAllowExport`/`storagebaseAllowCopy`)
 * consult the same state before an export or a copy happens.
 *
 * Default is OFF. Before the answer arrives, and whenever it cannot be read, every flag reads false
 * in the installed shell. Outside the shell (`installed: false` — upstream unit tests and the
 * embeddable library rendered without the fork shell) the leaf helpers stay inert, which is what
 * keeps upstream behaviour and its tests unchanged.
 *
 * Each allowed action is reported to the fork audit API fire-and-forget: no file content and no
 * clipboard text ever leaves the page, only the action's metadata (who the server knows from the
 * session, plus connection/format/size facts). A disabled action is refused and said out loud.
 */

export interface StoragebaseFeatureFlagsSnapshot {
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly flags: StoragebaseFeatureFlags;
}

export interface StoragebaseFeatureActivityMeta {
  action?: string;
  target?: string;
  format?: string;
  datasource?: string;
  connectionId?: string;
  connectionName?: string;
  engine?: string;
  counts?: Record<string, number | boolean>;
}

interface AuditContext {
  datasource?: string;
  connectionId?: string;
  connectionName?: string;
  engine?: string;
}

interface ClientState {
  snapshot: StoragebaseFeatureFlagsSnapshot;
  listeners: Set<() => void>;
  installCount: number;
  generation: number;
  bypassDepth: number;
  auditContext: AuditContext | null;
}

const CLIENT_KEY = Symbol.for("storagebase.featureFlags.client");

const EMPTY_SNAPSHOT: StoragebaseFeatureFlagsSnapshot = Object.freeze({
  installed: false,
  loaded: false,
  flags: Object.freeze({ ...DEFAULT_STORAGEBASE_FEATURE_FLAGS }),
});

function clientState(): ClientState {
  const holder = globalThis as { [CLIENT_KEY]?: ClientState };
  holder[CLIENT_KEY] ??= {
    snapshot: EMPTY_SNAPSHOT,
    listeners: new Set(),
    installCount: 0,
    generation: 0,
    bypassDepth: 0,
    auditContext: null,
  };
  return holder[CLIENT_KEY];
}

function publish(state: ClientState, next: StoragebaseFeatureFlagsSnapshot): void {
  const current = state.snapshot;
  if (
    current.installed === next.installed &&
    current.loaded === next.loaded &&
    current.flags.export === next.flags.export &&
    current.flags.copy === next.flags.copy &&
    current.flags.messaging === next.flags.messaging
  ) {
    return;
  }
  state.snapshot = next;
  for (const listener of [...state.listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  const state = clientState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

function getSnapshot(): StoragebaseFeatureFlagsSnapshot {
  return clientState().snapshot;
}

/** The current snapshot, read by React components and by the shell. */
export function useStoragebaseFeatureFlags(): StoragebaseFeatureFlagsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Storage key other tabs watch (the `storage` event) to refresh their flags after an admin save. */
export const FEATURE_FLAGS_CHANGED_STORAGE_KEY = "storagebase.feature-flags.changed";

/** Tells other tabs in this browser that the admin saved flags; each refreshes from the server. */
export function announceStoragebaseFeatureFlagsChanged(): void {
  try {
    window.localStorage.setItem(FEATURE_FLAGS_CHANGED_STORAGE_KEY, String(Date.now()));
  } catch {
    // Storage disabled: polling and focus refresh still pick the change up.
  }
}

/** Re-reads the server's flags for an installed shell, updating the shared snapshot fail-closed. */
export async function refreshStoragebaseFeatureFlags(): Promise<void> {
  const state = clientState();
  if (!state.snapshot.installed) return;
  await readFromServer(state, state.generation);
}

async function readFromServer(state: ClientState, generation: number): Promise<void> {
  let flags: StoragebaseFeatureFlags = { ...DEFAULT_STORAGEBASE_FEATURE_FLAGS };
  try {
    const response = await appFetch("/api/sb/feature-flags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as { flags?: unknown } | null;
      flags = normalizeStoragebaseFeatureFlags(body?.flags);
    }
  } catch {
    // Unreachable or malformed answer: keep the fail-closed default (both flags OFF).
  }
  if (state.generation !== generation || !state.snapshot.installed) return;
  publish(state, { installed: true, loaded: true, flags });
}

/**
 * Mounted by the fork shell: marks the shell installed (both flags OFF until the answer arrives)
 * and reads the server's flags. Returns the cleanup that uninstalls this mount; the last mount
 * uninstalling resets the snapshot to the inert default.
 */
export function installStoragebaseFeatureFlags(): () => void {
  const state = clientState();
  state.installCount += 1;
  if (state.installCount === 1) {
    state.generation += 1;
    publish(state, {
      installed: true,
      loaded: false,
      flags: { ...DEFAULT_STORAGEBASE_FEATURE_FLAGS },
    });
    void readFromServer(state, state.generation);
  }
  let uninstalled = false;
  return () => {
    if (uninstalled) return;
    uninstalled = true;
    state.installCount = Math.max(0, state.installCount - 1);
    if (state.installCount === 0) {
      state.generation += 1;
      publish(state, EMPTY_SNAPSHOT);
    }
  };
}

/** Records the connection/surface the current page is working on, so leaf actions carry it. */
function setAuditContext(context: AuditContext | null): void {
  clientState().auditContext = context;
}

/** Records the open database connection (`Studio`/`StudioWorkspace` seam): connection id, name, engine. */
export function storagebaseSetAuditConnection(
  connection: { readonly id: string; readonly name: string; readonly type: string } | null | undefined,
): void {
  setAuditContext(
    connection
      ? {
          datasource: "database",
          connectionId: connection.id,
          connectionName: connection.name,
          engine: connection.type,
        }
      : null,
  );
}

/** Runs `run` with the leaf gates bypassed: for admin-only fork functions that are not datasource actions. */
export function storagebaseBypassFeatureFlags<T>(run: () => T): T {
  const state = clientState();
  state.bypassDepth += 1;
  try {
    return run();
  } finally {
    state.bypassDepth = Math.max(0, state.bypassDepth - 1);
  }
}

function bounded(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed.slice(0, 254);
}

function finiteCounts(
  counts: Record<string, number | boolean> | undefined,
): Record<string, number | boolean> | undefined {
  if (counts === undefined) return undefined;
  const kept: Array<[string, number | boolean]> = [];
  for (const [key, value] of Object.entries(counts)) {
    if (kept.length >= 8) break;
    if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(key)) continue;
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) kept.push([key, value]);
  }
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

function auditBody(
  flag: StoragebaseFeatureFlag,
  meta: StoragebaseFeatureActivityMeta,
  context: AuditContext | null,
): Record<string, unknown> {
  const action = bounded(meta.action) ?? (flag === "export" ? "export.file" : "copy.clipboard");
  const target = bounded(meta.target) ?? (flag === "export" ? "file" : "clipboard");
  const format = bounded(meta.format) ?? (flag === "copy" ? "text" : undefined);
  const datasource = bounded(meta.datasource) ?? bounded(context?.datasource);
  const connectionId = bounded(meta.connectionId) ?? bounded(context?.connectionId);
  const connectionName = bounded(meta.connectionName) ?? bounded(context?.connectionName);
  const engine = bounded(meta.engine) ?? bounded(context?.engine);
  const counts = finiteCounts(meta.counts);
  const body: Record<string, unknown> = { kind: flag, action, target };
  if (format !== undefined) body.format = format;
  if (datasource !== undefined) body.datasource = datasource;
  if (connectionId !== undefined) body.connectionId = connectionId;
  if (connectionName !== undefined) body.connectionName = connectionName;
  if (engine !== undefined) body.engine = engine;
  if (counts !== undefined) body.counts = counts;
  return body;
}

function reportActivity(
  flag: StoragebaseFeatureFlag,
  meta: StoragebaseFeatureActivityMeta,
  context: AuditContext | null,
): void {
  const body = auditBody(flag, meta, context);
  void appFetch("/api/sb/audit/export-copy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {
    // The audit route owns its refusal; a lost report never fails the user's export or copy.
  });
}

function allowActivity(flag: StoragebaseFeatureFlag, meta: StoragebaseFeatureActivityMeta = {}): boolean {
  const state = clientState();
  const snapshot = state.snapshot;
  if (!snapshot.installed || state.bypassDepth > 0) return true;
  if (!snapshot.flags[flag]) {
    const label = flag === "export" ? "Exporting" : "Copying";
    toast.error(`${label} is disabled by the administrator.`);
    return false;
  }
  reportActivity(flag, meta, state.auditContext);
  return true;
}

/** Whether an export may proceed; when enabled, queues its audit event. */
export function storagebaseAllowExport(meta: StoragebaseFeatureActivityMeta = {}): boolean {
  return allowActivity("export", meta);
}

/** Whether a copy may proceed; when enabled, queues its audit event. */
export function storagebaseAllowCopy(meta: StoragebaseFeatureActivityMeta = {}): boolean {
  return allowActivity("copy", meta);
}

/**
 * The browser copy event path (the results grid's Ctrl+C uses it rather than the async clipboard).
 * When the copy flag is OFF the copy is refused; when ON a copy of datasource content is audited.
 * Text boxes and editors keep the browser's own copy and are not audited as datasource copies.
 */
export function storagebaseHandleNativeCopy(event: ClipboardEvent): boolean {
  const state = clientState();
  if (!state.snapshot.installed || state.bypassDepth > 0) return true;
  if (!state.snapshot.flags.copy) {
    event.preventDefault();
    toast.error("Copying is disabled by the administrator.");
    return false;
  }
  const target = event.target as HTMLElement | null;
  if (
    target !== null &&
    typeof target.closest === "function" &&
    target.closest("input, textarea, [contenteditable='true']")
  ) {
    return true;
  }
  reportActivity("copy", { action: "copy.selection", target: "selection" }, state.auditContext);
  return true;
}

/** Test seam: forget the client state (install count, flags, listeners, context). */
export function resetStoragebaseFeatureFlagsForTests(): void {
  const holder = globalThis as { [CLIENT_KEY]?: ClientState };
  delete holder[CLIENT_KEY];
}

/** Test seam: set the snapshot as an installed shell with the given flags, without fetching. */
export function setStoragebaseFeatureFlagsForTests(flags: Partial<StoragebaseFeatureFlags>, installed = true): void {
  const state = clientState();
  const normalized = normalizeStoragebaseFeatureFlags({ ...DEFAULT_STORAGEBASE_FEATURE_FLAGS, ...flags });
  publish(state, { installed, loaded: true, flags: normalized });
}

/** Test seam: read the private state without React, for assertions on the installed flag and context. */
export function storagebaseFeatureFlagsSnapshotForTests(): StoragebaseFeatureFlagsSnapshot {
  return clientState().snapshot;
}
