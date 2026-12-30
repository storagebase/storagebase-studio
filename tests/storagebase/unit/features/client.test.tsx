import "../../../setup-dom";

import React from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

const mockToastError = mock((_message: string) => {});
mock.module("sonner", () => ({
  toast: {
    error: mockToastError,
    success: mock((_message: string) => {}),
  },
}));

import {
  FEATURE_FLAGS_CHANGED_STORAGE_KEY,
  announceStoragebaseFeatureFlagsChanged,
  installStoragebaseFeatureFlags,
  refreshStoragebaseFeatureFlags,
  resetStoragebaseFeatureFlagsForTests,
  setStoragebaseFeatureFlagsForTests,
  storagebaseAllowCopy,
  storagebaseAllowExport,
  storagebaseBypassFeatureFlags,
  storagebaseFeatureFlagsSnapshotForTests,
  storagebaseHandleNativeCopy,
  storagebaseSetAuditConnection,
  useStoragebaseFeatureFlags,
} from "@/storagebase/features/client";

/**
 * The browser feature-flag state: default OFF until the server answer, fail closed on every
 * error, fire-and-forget audit reports for allowed actions, refusal toasts for disabled ones,
 * bypass isolation, and the copy event gate.
 */

interface FetchCall {
  url: string;
  init?: RequestInit;
}

let calls: FetchCall[] = [];
let fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installFetch(override?: (url: string, init?: RequestInit) => Promise<Response>): void {
  fetchImpl =
    override ??
    (async (url, init) => {
      if (url.includes("/api/sb/audit/export-copy")) return jsonResponse({ recorded: true });
      if (url.includes("/api/sb/feature-flags"))
        return jsonResponse({ flags: { export: true, copy: false, messaging: true } });
      return jsonResponse({ error: "not found" }, 404);
    });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return fetchImpl(url, init);
  }) as unknown as typeof fetch;
}

function auditBodies(): Array<Record<string, unknown>> {
  return calls
    .filter((call) => call.url.includes("/api/sb/audit/export-copy"))
    .map((call) => JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>);
}

beforeEach(() => {
  calls = [];
  mockToastError.mockClear();
  resetStoragebaseFeatureFlagsForTests();
  installFetch();
});

afterEach(() => {
  cleanup();
  resetStoragebaseFeatureFlagsForTests();
});

function Probe() {
  const snapshot = useStoragebaseFeatureFlags();
  return (
    <div data-testid="probe">
      {`${snapshot.installed}:${snapshot.loaded}:${snapshot.flags.export}:${snapshot.flags.copy}:${snapshot.flags.messaging}`}
    </div>
  );
}

describe("installStoragebaseFeatureFlags", () => {
  test("is default OFF while loading, then adopts the server flags; refcount and unmount reset", async () => {
    let release: ((response: Response) => void) | undefined;
    installFetch((url) => {
      if (url.includes("/api/sb/feature-flags")) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ recorded: true }));
    });

    const uninstall = installStoragebaseFeatureFlags();
    expect(storagebaseFeatureFlagsSnapshotForTests()).toEqual({
      installed: true,
      loaded: false,
      flags: { export: false, copy: false, messaging: false },
    });
    expect(calls.some((call) => call.url.includes("/api/sb/feature-flags"))).toBe(true);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({});

    const second = installStoragebaseFeatureFlags();
    await act(async () => {
      release?.(jsonResponse({ flags: { export: true, copy: true, messaging: true } }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(storagebaseFeatureFlagsSnapshotForTests()).toEqual({
        installed: true,
        loaded: true,
        flags: { export: true, copy: true, messaging: true },
      }),
    );
    expect(calls.filter((call) => call.url.includes("/api/sb/feature-flags"))).toHaveLength(1);

    uninstall();
    uninstall();
    expect(storagebaseFeatureFlagsSnapshotForTests().installed).toBe(true);
    second();
    expect(storagebaseFeatureFlagsSnapshotForTests()).toEqual({
      installed: false,
      loaded: false,
      flags: { export: false, copy: false, messaging: false },
    });
  });

  test("a non-OK answer, a malformed answer and a network failure all fail closed and mark loaded", async () => {
    for (const impl of [
      async () => jsonResponse({ error: "down" }, 503),
      async () => new Response("not json", { status: 200 }),
      async () => {
        throw new Error("offline");
      },
    ]) {
      installFetch(impl);
      const uninstall = installStoragebaseFeatureFlags();
      await waitFor(() => expect(storagebaseFeatureFlagsSnapshotForTests().loaded).toBe(true));
      expect(storagebaseFeatureFlagsSnapshotForTests().flags).toEqual({
        export: false,
        copy: false,
        messaging: false,
      });
      uninstall();
    }
  });

  test("an answer that arrives after unmount is dropped", async () => {
    let release: ((response: Response) => void) | undefined;
    installFetch(
      (url) =>
        new Promise<Response>((resolve) => {
          if (url.includes("/api/sb/feature-flags")) {
            release = resolve;
          } else {
            resolve(jsonResponse({ recorded: true }));
          }
        }),
    );
    const uninstall = installStoragebaseFeatureFlags();
    uninstall();
    release?.(jsonResponse({ flags: { export: true, copy: true, messaging: true } }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(storagebaseFeatureFlagsSnapshotForTests().installed).toBe(false);
  });

  test("refreshStoragebaseFeatureFlags is inert outside the shell and refreshes an installed shell", async () => {
    await refreshStoragebaseFeatureFlags();
    expect(calls).toHaveLength(0);

    let current = { export: false, copy: false, messaging: false };
    installFetch(async (url) => {
      if (url.includes("/api/sb/feature-flags")) return jsonResponse({ flags: current });
      return jsonResponse({ recorded: true });
    });
    const uninstall = installStoragebaseFeatureFlags();
    await waitFor(() => expect(storagebaseFeatureFlagsSnapshotForTests().loaded).toBe(true));
    expect(storagebaseFeatureFlagsSnapshotForTests().flags).toEqual({ export: false, copy: false, messaging: false });
    current = { export: true, copy: true, messaging: true };
    await refreshStoragebaseFeatureFlags();
    expect(storagebaseFeatureFlagsSnapshotForTests().flags).toEqual({
      export: true,
      copy: true,
      messaging: true,
    });
    uninstall();
  });

  test("announceStoragebaseFeatureFlagsChanged writes the cross-tab key and tolerates storage refusal", () => {
    window.localStorage.removeItem(FEATURE_FLAGS_CHANGED_STORAGE_KEY);
    announceStoragebaseFeatureFlagsChanged();
    expect(window.localStorage.getItem(FEATURE_FLAGS_CHANGED_STORAGE_KEY)).not.toBeNull();

    const windowRef = window as unknown as { localStorage: Storage };
    const original = Object.getOwnPropertyDescriptor(windowRef, "localStorage");
    Object.defineProperty(windowRef, "localStorage", {
      value: {
        setItem: () => {
          throw new Error("quota exceeded");
        },
      },
      configurable: true,
    });
    try {
      expect(() => announceStoragebaseFeatureFlagsChanged()).not.toThrow();
    } finally {
      if (original === undefined) delete (windowRef as unknown as Record<string, unknown>).localStorage;
      else Object.defineProperty(windowRef, "localStorage", original);
    }
  });

  test("the React hook subscribes to snapshot changes and renders the flags", async () => {
    render(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("false:false:false:false:false");
    act(() => setStoragebaseFeatureFlagsForTests({ export: true }));
    expect(screen.getByTestId("probe").textContent).toBe("true:true:true:false:false");
    // A messaging-only change republishes the snapshot.
    act(() => setStoragebaseFeatureFlagsForTests({ export: true, messaging: true }));
    expect(screen.getByTestId("probe").textContent).toBe("true:true:true:false:true");
    act(() => setStoragebaseFeatureFlagsForTests({ export: true }, false));
    expect(screen.getByTestId("probe").textContent).toBe("false:true:true:false:false");
    // Publishing the same snapshot does not notify or change the rendered value.
    act(() => setStoragebaseFeatureFlagsForTests({ export: true }, false));
    expect(screen.getByTestId("probe").textContent).toBe("false:true:true:false:false");
  });
});

describe("leaf gates", () => {
  test("outside the installed shell both actions are allowed and never reported", () => {
    expect(storagebaseAllowExport({ target: "file.csv" })).toBe(true);
    expect(storagebaseAllowCopy()).toBe(true);
    expect(auditBodies()).toHaveLength(0);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("disabled actions are refused with one toast and no report", () => {
    setStoragebaseFeatureFlagsForTests({ export: false, copy: false });
    expect(storagebaseAllowExport()).toBe(false);
    expect(storagebaseAllowCopy()).toBe(false);
    expect(mockToastError.mock.calls.map((call) => call[0])).toEqual([
      "Exporting is disabled by the administrator.",
      "Copying is disabled by the administrator.",
    ]);
    expect(auditBodies()).toHaveLength(0);
  });

  test("enabled actions report metadata merged with the connection context, never content", async () => {
    setStoragebaseFeatureFlagsForTests({ export: true, copy: true });
    storagebaseSetAuditConnection({ id: "conn-1", name: "Orders", type: "postgres" });
    expect(
      storagebaseAllowExport({
        action: "export.csv",
        target: "query_result_export.csv",
        format: "text/csv",
        datasource: "database",
        connectionId: "conn-override",
        counts: { bytes: 42, rows: 2, ok: true, bad_key: 1, nope: Number.NaN, extra: "x" } as unknown as Record<
          string,
          number | boolean
        >,
      }),
    ).toBe(true);
    expect(storagebaseAllowCopy({ target: "clipboard", counts: { characters: 9 } })).toBe(true);
    await waitFor(() => expect(auditBodies()).toHaveLength(2));
    expect(auditBodies()[0]).toEqual({
      kind: "export",
      action: "export.csv",
      target: "query_result_export.csv",
      format: "text/csv",
      datasource: "database",
      connectionId: "conn-override",
      connectionName: "Orders",
      engine: "postgres",
      counts: { bytes: 42, rows: 2, ok: true },
    });
    expect(auditBodies()[1]).toEqual({
      kind: "copy",
      action: "copy.clipboard",
      target: "clipboard",
      format: "text",
      datasource: "database",
      connectionId: "conn-1",
      connectionName: "Orders",
      engine: "postgres",
      counts: { characters: 9 },
    });
    // Never sends clipboard or file content.
    expect(JSON.stringify(auditBodies())).not.toContain("SELECT");
    expect(calls.filter((call) => call.url.includes("/api/sb/audit/export-copy"))[0]?.init?.keepalive).toBe(true);

    // Defaults when no metadata is given, and a context-less report.
    storagebaseSetAuditConnection(null);
    expect(storagebaseAllowExport()).toBe(true);
    expect(storagebaseAllowCopy()).toBe(true);
    await waitFor(() => expect(auditBodies()).toHaveLength(4));
    expect(auditBodies()[2]).toEqual({ kind: "export", action: "export.file", target: "file" });
    expect(auditBodies()[3]).toEqual({ kind: "copy", action: "copy.clipboard", target: "clipboard", format: "text" });
  });

  test("report network failures are swallowed", async () => {
    setStoragebaseFeatureFlagsForTests({ export: true });
    let attempted = 0;
    globalThis.fetch = (async () => {
      attempted += 1;
      throw new Error("audit route unreachable");
    }) as unknown as typeof fetch;
    expect(storagebaseAllowExport()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(attempted).toBe(1);
  });

  test("an empty counts object and more than eight counts are bounded", async () => {
    setStoragebaseFeatureFlagsForTests({ export: true, copy: true });
    expect(storagebaseAllowExport({ counts: {} })).toBe(true);
    const many: Record<string, number> = {};
    for (let i = 0; i < 12; i += 1) many[`count${i}`] = i;
    expect(storagebaseAllowExport({ counts: many })).toBe(true);
    await waitFor(() => expect(auditBodies()).toHaveLength(2));
    expect(auditBodies()[0]).not.toHaveProperty("counts");
    expect(Object.keys(auditBodies()[1]?.counts as Record<string, number>)).toEqual([
      "count0",
      "count1",
      "count2",
      "count3",
      "count4",
      "count5",
      "count6",
      "count7",
    ]);
  });

  test("a fork-only bypass allows the action without reporting and restores on throw", () => {
    setStoragebaseFeatureFlagsForTests({ export: false, copy: false });
    expect(storagebaseBypassFeatureFlags(() => storagebaseAllowExport())).toBe(true);
    expect(mockToastError).not.toHaveBeenCalled();
    expect(() =>
      storagebaseBypassFeatureFlags(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(storagebaseAllowCopy()).toBe(false);
  });
});

describe("storagebaseHandleNativeCopy", () => {
  function copyEvent(target: Element | Document | null = null): ClipboardEvent {
    const event = new Event("copy", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    if (target !== null) {
      Object.defineProperty(event, "target", { value: target, configurable: true });
    }
    return event;
  }

  test("is inert outside the shell and allows audited selections when ON", async () => {
    expect(storagebaseHandleNativeCopy(copyEvent())).toBe(true);

    setStoragebaseFeatureFlagsForTests({ copy: true });
    const grid = document.createElement("div");
    const event = copyEvent(grid);
    expect(storagebaseHandleNativeCopy(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    await waitFor(() => expect(auditBodies()).toHaveLength(1));
    expect(auditBodies()[0]).toMatchObject({ kind: "copy", action: "copy.selection", target: "selection" });

    // Text boxes and editors keep their own copy and are not reported as datasource copies.
    expect(storagebaseHandleNativeCopy(copyEvent(document.createElement("input")))).toBe(true);
    expect(storagebaseHandleNativeCopy(copyEvent(document.createElement("textarea")))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(auditBodies()).toHaveLength(1);
  });

  test("refuses and prevents the copy event while the flag is OFF", () => {
    setStoragebaseFeatureFlagsForTests({ copy: false });
    const event = copyEvent();
    expect(storagebaseHandleNativeCopy(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(mockToastError).toHaveBeenCalledWith("Copying is disabled by the administrator.");
  });
});
