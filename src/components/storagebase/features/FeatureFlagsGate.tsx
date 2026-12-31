"use client";

import { useEffect } from "react";
import {
  FEATURE_FLAGS_CHANGED_STORAGE_KEY,
  installStoragebaseFeatureFlags,
  refreshStoragebaseFeatureFlags,
  storagebaseHandleNativeCopy,
} from "@/storagebase/features/client";

/** How often an open tab revalidates the flags while visible; admin saves also notify tabs at once. */
const REFRESH_INTERVAL_MS = 5000;
/** Interaction-driven revalidation is throttled so typing does not send a request per key. */
const INTERACTION_REFRESH_MS = 1000;

/**
 * Mounted once by the fork shell (SectionShell): installs the client feature-flag state, loads
 * the admin's flags (all OFF until the answer arrives), intercepts the browser's native copy
 * event so Ctrl/Cmd+C is gated and audited like every Copy control, and keeps the flags fresh:
 * a periodic visible-tab revalidation, refresh on focus/visibility and before mouse/touch/tab-focus
 * interactions (throttled), and an immediate refresh on the cross-tab storage announcement an admin
 * save emits. Removed on unmount, which also resets the leaf gates to their inert unmanaged state.
 */
export function FeatureFlagsGate() {
  useEffect(() => {
    const uninstall = installStoragebaseFeatureFlags();
    const refresh = () => {
      void refreshStoragebaseFeatureFlags();
    };
    const onCopy = (event: ClipboardEvent) => {
      storagebaseHandleNativeCopy(event);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === FEATURE_FLAGS_CHANGED_STORAGE_KEY) refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") refresh();
    };
    let lastInteraction = 0;
    const onInteraction = () => {
      const now = Date.now();
      if (now - lastInteraction < INTERACTION_REFRESH_MS) return;
      lastInteraction = now;
      refresh();
    };
    document.addEventListener("copy", onCopy, true);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("pointerdown", onInteraction, true);
    document.addEventListener("focusin", onInteraction, true);
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") refresh();
    }, REFRESH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("keydown", onInteraction, true);
      document.removeEventListener("pointerdown", onInteraction, true);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("copy", onCopy, true);
      uninstall();
    };
  }, []);
  return null;
}
