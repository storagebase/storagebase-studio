"use client";

import { useEffect } from "react";
import { installStoragebaseFeatureFlags, storagebaseHandleNativeCopy } from "@/storagebase/features/client";

/**
 * Mounted once by the fork shell (SectionShell): installs the client feature-flag state, loads
 * the admin's flags (both OFF until the answer arrives), and intercepts the browser's native
 * copy event so Ctrl/Cmd+C is gated and audited like every Copy control. Removed on unmount,
 * which also resets the leaf gates to their inert unmanaged state.
 */
export function FeatureFlagsGate() {
  useEffect(() => {
    const uninstall = installStoragebaseFeatureFlags();
    const onCopy = (event: ClipboardEvent) => {
      storagebaseHandleNativeCopy(event);
    };
    document.addEventListener("copy", onCopy, true);
    return () => {
      document.removeEventListener("copy", onCopy, true);
      uninstall();
    };
  }, []);
  return null;
}
