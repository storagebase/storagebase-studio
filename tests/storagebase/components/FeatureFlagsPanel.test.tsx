import "../../setup-dom";

import React from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { FeatureFlagsPanel } = await import("@/components/storagebase/admin/FeatureFlagsPanel");

/**
 * The admin feature-flag panel: reads GET /api/sb/admin/feature-flags (both OFF by default),
 * toggles each switch, saves both booleans by POST, reports persistence and errors.
 */

interface FetchCall {
  url: string;
  init?: RequestInit;
}

let calls: FetchCall[] = [];
let responses: Array<{ status?: number; body: unknown }> = [];
let fetchError: Error | null = null;

function mockFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (fetchError) {
      const error = fetchError;
      fetchError = null;
      throw error;
    }
    const next = responses.shift() ?? {
      status: 200,
      body: { flags: { export: false, copy: false, messaging: false }, persistent: true },
    };
    return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  calls = [];
  responses = [];
  fetchError = null;
  mockFetch();
});

afterEach(() => cleanup());

describe("FeatureFlagsPanel", () => {
  test("loads both flags OFF, toggles them, and saves both booleans", async () => {
    responses = [
      { body: { flags: { export: false, copy: false, messaging: false }, persistent: true } },
      { body: { flags: { export: true, copy: true, messaging: false }, persistent: true } },
    ];
    render(<FeatureFlagsPanel />);
    const exportSwitch = screen.getByTestId("feature-export-switch");
    const copySwitch = screen.getByTestId("feature-copy-switch");
    const messagingSwitch = screen.getByTestId("feature-messaging-switch");
    await waitFor(() => expect((screen.getByTestId("feature-flags-save") as HTMLButtonElement).disabled).toBe(false));
    expect(exportSwitch.getAttribute("aria-checked")).toBe("false");
    expect(copySwitch.getAttribute("aria-checked")).toBe("false");
    expect(messagingSwitch.getAttribute("aria-checked")).toBe("false");
    expect(calls[0]).toMatchObject({ url: "/api/sb/admin/feature-flags" });
    expect(calls[0]?.init?.method).toBe("GET");

    fireEvent.click(exportSwitch);
    fireEvent.click(copySwitch);
    fireEvent.click(messagingSwitch);
    expect(exportSwitch.getAttribute("aria-checked")).toBe("true");
    expect(copySwitch.getAttribute("aria-checked")).toBe("true");
    expect(messagingSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByTestId("feature-flags-save"));
    await waitFor(() => expect(screen.getByTestId("feature-flags-notice").textContent).toBe("Feature flags saved."));
    const post = calls.find((call) => call.init?.method === "POST");
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({ export: true, copy: true, messaging: true });
    expect(screen.queryByTestId("feature-flags-error")).toBeNull();
  });

  test("shows the in-memory warning when the server store is not persistent", async () => {
    responses = [{ body: { flags: { export: true, copy: false, messaging: true }, persistent: false } }];
    render(<FeatureFlagsPanel />);
    await waitFor(() => expect(screen.getByTestId("feature-flags-persistent-warning")).toBeDefined());
    expect(screen.getByTestId("feature-export-switch").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("feature-messaging-switch").getAttribute("aria-checked")).toBe("true");
  });

  test("reports a refused load, a network load failure, and a refused save with the server sentence", async () => {
    responses = [{ status: 403, body: { error: "Admin required" } }];
    const first = render(<FeatureFlagsPanel />);
    await waitFor(() => expect(screen.getByTestId("feature-flags-error").textContent).toBe("Admin required"));
    expect((screen.getByTestId("feature-flags-save") as HTMLButtonElement).disabled).toBe(false);
    first.unmount();

    responses = [{ status: 500, body: "not json" }];
    render(<FeatureFlagsPanel />);
    await waitFor(() =>
      expect(screen.getByTestId("feature-flags-error").textContent).toBe("The flags could not be read (500)."),
    );
    cleanup();

    responses = [];
    fetchError = new Error("offline");
    render(<FeatureFlagsPanel />);
    await waitFor(() => expect(screen.getByTestId("feature-flags-error").textContent).toBe("offline"));
    cleanup();

    responses = [
      { body: { flags: { export: false, copy: false, messaging: false }, persistent: true } },
      { status: 500, body: { error: "save failed" } },
      { status: 500, body: "not json again" },
    ];
    render(<FeatureFlagsPanel />);
    await waitFor(() => expect((screen.getByTestId("feature-flags-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("feature-flags-save"));
    await waitFor(() => expect(screen.getByTestId("feature-flags-error").textContent).toBe("save failed"));
    fireEvent.click(screen.getByTestId("feature-flags-save"));
    await waitFor(() =>
      expect(screen.getByTestId("feature-flags-error").textContent).toBe("The flags could not be saved (500)."),
    );
  });

  test("a save network failure is reported", async () => {
    responses = [{ body: { flags: { export: false, copy: false, messaging: false }, persistent: true } }];
    render(<FeatureFlagsPanel />);
    await waitFor(() => expect((screen.getByTestId("feature-flags-save") as HTMLButtonElement).disabled).toBe(false));
    fetchError = new Error("write offline");
    fireEvent.click(screen.getByTestId("feature-flags-save"));
    await waitFor(() => expect(screen.getByTestId("feature-flags-error").textContent).toBe("write offline"));
  });
});
