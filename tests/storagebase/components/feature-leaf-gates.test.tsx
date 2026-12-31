import "../../setup-dom";
import "../../helpers/mock-sonner";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import React from "react";
import { mockToastError } from "../../helpers/mock-sonner";
import { restoreGlobalFetch } from "../../helpers/mock-fetch";
import { downloadBlob, downloadText } from "@/lib/export/download";
import { writeToClipboard } from "@/components/copy-button";
import {
  resetStoragebaseFeatureFlagsForTests,
  setStoragebaseFeatureFlagsForTests,
  storagebaseFeatureFlagsSnapshotForTests,
} from "@/storagebase/features/client";
import { FeatureFlagsGate } from "@/components/storagebase/features/FeatureFlagsGate";

/**
 * The two leaf seams: `downloadBlob`/`downloadText` and `writeToClipboard` respect the installed
 * shell's flags (default OFF: refused with a toast, no URL/anchor/clipboard work; ON: allowed and
 * audited via the fork report endpoint). Outside an installed shell they stay inert so upstream
 * tests and embedders keep their existing behaviour.
 */

const originalFetch = globalThis.fetch;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");

let created = 0;
let calls: Array<{ url: string; body?: string }> = [];
let writeText = mock(async (_text: string) => {});

beforeEach(() => {
  created = 0;
  calls = [];
  writeText = mock(async (_text: string) => {});
  Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });
  URL.createObjectURL = ((_blob: Blob) => {
    created += 1;
    return `blob:test/${created}`;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    return new Response(JSON.stringify({ recorded: true }), { status: 200 });
  }) as unknown as typeof fetch;
  resetStoragebaseFeatureFlagsForTests();
  mockToastError.mockClear();
});

afterEach(() => {
  resetStoragebaseFeatureFlagsForTests();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  if (originalClipboard === undefined) {
    Object.defineProperty(globalThis.navigator, "clipboard", { value: undefined, configurable: true });
  } else {
    Object.defineProperty(globalThis.navigator, "clipboard", originalClipboard);
  }
  restoreGlobalFetch();
});

describe("leaf export gate", () => {
  test("an installed shell with export OFF refuses file downloads before touching the DOM", () => {
    setStoragebaseFeatureFlagsForTests({ export: false, copy: false });
    downloadText('{"a":1}', "application/json", "rows.json");
    downloadBlob(new Blob(["x"]), "chart.csv");
    expect(created).toBe(0);
    expect(document.querySelectorAll("a[download]")).toHaveLength(0);
    expect(mockToastError).toHaveBeenCalledTimes(2);
    expect(mockToastError).toHaveBeenCalledWith("Exporting is disabled by the administrator.");
  });

  test("with export ON the download proceeds and reports one export audit event with file metadata", async () => {
    setStoragebaseFeatureFlagsForTests({ export: true, copy: false });
    downloadText("a,b\n1,2", "text/csv;charset=utf-8", "results.csv");
    expect(created).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const report = calls.find((call) => call.url.includes("/api/sb/audit/export-copy"));
    expect(report).toBeDefined();
    expect(JSON.parse(report?.body ?? "{}")).toMatchObject({
      kind: "export",
      target: "results.csv",
      format: "text/csv;charset=utf-8",
      counts: { bytes: expect.any(Number) },
    });
    expect(report?.body).not.toContain("a,b");
  });
});

describe("installed shell gating", () => {
  test("reads the server flags, blocks while OFF and allows after a live refresh turns them ON", async () => {
    let flags = { export: false, copy: false, messaging: false };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sb/feature-flags")) {
        return new Response(JSON.stringify({ flags }), { status: 200 });
      }
      return new Response(JSON.stringify({ recorded: true }), { status: 200 });
    }) as unknown as typeof fetch;
    resetStoragebaseFeatureFlagsForTests();
    const view = render(<FeatureFlagsGate />);
    await waitFor(() => expect(storagebaseFeatureFlagsSnapshotForTests().loaded).toBe(true));
    downloadText("a,b", "text/csv", "rows.csv");
    expect(created).toBe(0);
    await expect(writeToClipboard("blocked")).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();

    flags = { export: true, copy: true, messaging: false };
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(storagebaseFeatureFlagsSnapshotForTests().flags.export).toBe(true));
    downloadText("a,b", "text/csv", "rows.csv");
    expect(created).toBe(1);
    await expect(writeToClipboard("allowed")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("allowed");
    view.unmount();
  });
});

describe("leaf copy gate", () => {
  test("an installed shell with copy OFF refuses clipboard writes and reports nothing", async () => {
    setStoragebaseFeatureFlagsForTests({ export: true, copy: false });
    await expect(writeToClipboard("secret text")).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Copying is disabled by the administrator.");
    expect(calls.filter((call) => call.url.includes("/api/sb/audit/export-copy"))).toHaveLength(0);
  });

  test("with copy ON the clipboard write happens and reports only the character count", async () => {
    setStoragebaseFeatureFlagsForTests({ export: true, copy: true });
    await expect(writeToClipboard("sensitive row")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("sensitive row");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const report = calls.find((call) => call.url.includes("/api/sb/audit/export-copy"));
    expect(JSON.parse(report?.body ?? "{}")).toEqual({
      kind: "copy",
      action: "copy.clipboard",
      target: "clipboard",
      format: "text",
      counts: { characters: 13 },
    });
    expect(report?.body).not.toContain("sensitive");
  });

  test("outside an installed shell the leaf stays inert: no toast and no report", async () => {
    await expect(writeToClipboard("plain")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("plain");
    expect(mockToastError).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.url.includes("/api/sb/audit/export-copy"))).toHaveLength(0);
  });
});
