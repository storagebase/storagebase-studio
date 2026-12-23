import "../../setup-dom";

import React from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import { FeatureFlagsGate } from "@/components/storagebase/features/FeatureFlagsGate";
import {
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
});
