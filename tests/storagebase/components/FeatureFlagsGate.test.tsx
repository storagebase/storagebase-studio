import "../../setup-dom";

import React from "react";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import { FeatureFlagsGate } from "@/components/storagebase/features/FeatureFlagsGate";
import {
  FEATURE_FLAGS_CHANGED_STORAGE_KEY,
  resetStoragebaseFeatureFlagsForTests,
  storagebaseFeatureFlagsSnapshotForTests,
} from "@/storagebase/features/client";

/**
 * The shell's feature-flag gate: mounting installs the flag state and fetches the server answer,
 * the native copy listener runs the fork's copy gate, and unmounting removes both.
 */

let calls: Array<{ url: string; init?: RequestInit }> = [];
const originalFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  resetStoragebaseFeatureFlagsForTests();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url.includes("/api/sb/feature-flags")) {
      return new Response(JSON.stringify({ flags: { export: true, copy: false, messaging: true }, persistent: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ recorded: true }), { status: 200 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  resetStoragebaseFeatureFlagsForTests();
  globalThis.fetch = originalFetch;
});

describe("FeatureFlagsGate", () => {
  test("installs, loads flags, gates native copy events and uninstalls on unmount", async () => {
    const view = render(<FeatureFlagsGate />);
    expect(storagebaseFeatureFlagsSnapshotForTests().installed).toBe(true);
    await waitFor(() =>
      expect(storagebaseFeatureFlagsSnapshotForTests().flags).toEqual({
        export: true,
        copy: false,
        messaging: true,
      }),
    );
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    document.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(true);
    await act(async () => {
      view.unmount();
    });
    expect(storagebaseFeatureFlagsSnapshotForTests().installed).toBe(false);
    const after = new Event("copy", { bubbles: true, cancelable: true });
    document.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    expect(calls.some((call) => call.url.includes("/api/sb/feature-flags"))).toBe(true);
  });

  test("revalidates on cross-tab storage announcements, focus, visibility, interactions and the poll timer", async () => {
    const originalInterval = window.setInterval;
    const originalClear = window.clearInterval;
    const timer: { tick: (() => void) | null } = { tick: null };
    window.setInterval = ((handler: () => void) => {
      timer.tick = handler;
      return 4242;
    }) as unknown as typeof window.setInterval;
    window.clearInterval = (() => {}) as typeof window.clearInterval;
    const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visibilityState: "visible" | "hidden" = "visible";
    Object.defineProperty(document, "visibilityState", {
      get: () => visibilityState,
      configurable: true,
    });
    const now = spyOn(Date, "now");
    let clock = 100_000;
    now.mockImplementation(() => clock);
    try {
      const view = render(<FeatureFlagsGate />);
      await waitFor(() =>
        expect(storagebaseFeatureFlagsSnapshotForTests().flags).toEqual({
          export: true,
          copy: false,
          messaging: true,
        }),
      );
      const loads = () => calls.filter((call) => call.url.includes("/api/sb/feature-flags")).length;
      const initial = loads();

      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(loads()).toBe(initial + 1));

      const unrelated = new Event("storage");
      Object.defineProperty(unrelated, "key", { value: "other-key" });
      window.dispatchEvent(unrelated);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(loads()).toBe(initial + 1);

      const changed = new Event("storage");
      Object.defineProperty(changed, "key", { value: FEATURE_FLAGS_CHANGED_STORAGE_KEY });
      window.dispatchEvent(changed);
      await waitFor(() => expect(loads()).toBe(initial + 2));

      visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(loads()).toBe(initial + 2);
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(loads()).toBe(initial + 3));

      clock += 1000;
      document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      await waitFor(() => expect(loads()).toBe(initial + 4));
      document.dispatchEvent(new Event("keydown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(loads()).toBe(initial + 4);
      clock += 1000;
      document.dispatchEvent(new Event("keydown", { bubbles: true }));
      await waitFor(() => expect(loads()).toBe(initial + 5));

      visibilityState = "hidden";
      timer.tick?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(loads()).toBe(initial + 5);
      visibilityState = "visible";
      timer.tick?.();
      await waitFor(() => expect(loads()).toBe(initial + 6));

      await act(async () => {
        view.unmount();
      });
    } finally {
      now.mockRestore();
      window.setInterval = originalInterval;
      window.clearInterval = originalClear;
      if (visibility === undefined) delete (document as unknown as Record<string, unknown>).visibilityState;
      else Object.defineProperty(document, "visibilityState", visibility);
    }
  });
});
