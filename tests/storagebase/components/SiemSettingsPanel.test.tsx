import "../../setup-dom";

import React from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { SiemSettingsPanel } = await import("@/components/storagebase/admin/SiemSettingsPanel");

/**
 * The admin SIEM settings panel: load/mask targets, add/edit/delete in the draft list, test one
 * target against the API (success, refusal, network failure), save the full list, and report
 * environment/persistence metadata and validation errors without ever exposing stored secrets.
 */

interface FetchCall {
  url: string;
  init?: RequestInit;
}
interface MockResponse {
  status?: number;
  body: unknown;
}

let calls: FetchCall[] = [];
let responses: MockResponse[] = [];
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
      body: {
        targets: [],
        source: "none",
        persistent: true,
        envConfigured: false,
        updatedAt: null,
        updatedBy: null,
      },
    };
    return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function stateResponse(overrides: Record<string, unknown> = {}): MockResponse {
  return {
    body: {
      targets: [
        {
          id: "elastic",
          url: "https://elastic.example.com/_doc",
          format: "ecs",
          tokenScheme: "ApiKey",
          hasToken: true,
          hasHeaders: true,
          timeoutMs: 1500,
          attempts: 2,
          index: "main",
          source: "studio",
          sourcetype: "storagebase:audit",
        },
        { id: "splunk", url: "https://splunk.example.com/event", format: "splunk", hasToken: false, hasHeaders: false },
      ],
      source: "saved",
      persistent: true,
      envConfigured: false,
      updatedAt: "2026-12-30T10:00:00.000Z",
      updatedBy: "admin",
      ...overrides,
    },
  };
}

function fill(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function openAdd(): void {
  fireEvent.click(screen.getByRole("button", { name: /Add target/ }));
}

beforeEach(() => {
  calls = [];
  responses = [];
  fetchError = null;
  mockFetch();
});

afterEach(() => cleanup());

describe("SiemSettingsPanel loading and display", () => {
  test("shows saved masked targets and metadata without exposing secrets", async () => {
    responses = [stateResponse()];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    expect(screen.getByText("elastic")).toBeDefined();
    expect(screen.getByText("https://elastic.example.com/_doc")).toBeDefined();
    expect(screen.getByText(/ecs · token set · headers set/)).toBeDefined();
    expect(screen.getByTestId("siem-updated-meta").textContent).toContain("2026-12-30T10:00:00.000Z");
    expect(screen.getByTestId("siem-updated-meta").textContent).toContain("admin");
    expect(document.body.textContent).not.toContain("hidden-token");
    expect(calls[0]?.init?.method).toBe("GET");
  });

  test("shows the environment note, persistence warning and empty state", async () => {
    responses = [
      stateResponse({
        targets: [],
        source: "environment",
        persistent: false,
        envConfigured: true,
        updatedAt: null,
        updatedBy: null,
      }),
    ];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("siem-env-note")).toBeDefined());
    expect(screen.getByTestId("siem-persistent-warning")).toBeDefined();
    expect(screen.getByText(/No SIEM targets configured/)).toBeDefined();
    expect(screen.queryByTestId("siem-updated-meta")).toBeNull();
  });

  test("reports load refusal, malformed error fallback and network failure", async () => {
    responses = [{ status: 403, body: { error: "Admin required" } }];
    const first = render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("siem-error").textContent).toBe("Admin required"));
    first.unmount();

    responses = [{ status: 500, body: "not json" }];
    render(<SiemSettingsPanel />);
    await waitFor(() =>
      expect(screen.getByTestId("siem-error").textContent).toBe("The SIEM settings could not be read (500)."),
    );
    cleanup();

    fetchError = new Error("offline");
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("siem-error").textContent).toBe("offline"));
  });
});

describe("SiemSettingsPanel target editing", () => {
  test("adds a fully specified target to the list, tests it and saves the settings", async () => {
    responses = [
      stateResponse(),
      { body: { ok: true, status: 202, message: "SIEM target accepted the test event (HTTP 202).", targetId: "cef" } },
      stateResponse({
        targets: [
          {
            id: "cef",
            url: "https://forti.example.com/cef",
            format: "cef",
            tokenScheme: "Bearer",
            hasToken: true,
            hasHeaders: true,
            timeoutMs: 900,
            attempts: 2,
            index: "idx",
            source: "src",
            sourcetype: "type",
          },
        ],
      }),
    ];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    openAdd();
    fill("Target ID", "cef");
    fill("URL", "https://forti.example.com/cef");
    fireEvent.change(screen.getByLabelText("Format"), { target: { value: "cef" } });
    fill("Token", "new-secret");
    fill("Token scheme", "Bearer");
    fill("Headers JSON", '{"X-Api-Key":"header-secret"}');
    fill("Timeout ms", "900");
    fill("Attempts", "2");
    fill("Splunk index", "idx");
    fill("Splunk source", "src");
    fill("Splunk sourcetype", "type");

    fireEvent.click(screen.getByTestId("siem-test-target"));
    await waitFor(() => expect(screen.getByTestId("siem-test-result").textContent).toContain("accepted"));
    expect(screen.getByTestId("siem-test-result").getAttribute("data-ok")).toBe("true");
    const testCall = calls.find((call) => call.init?.method === "POST");
    expect(JSON.parse(String(testCall?.init?.body))).toEqual({
      action: "test",
      target: {
        id: "cef",
        url: "https://forti.example.com/cef",
        format: "cef",
        token: "new-secret",
        headers: { "X-Api-Key": "header-secret" },
        tokenScheme: "Bearer",
        timeoutMs: 900,
        attempts: 2,
        index: "idx",
        source: "src",
        sourcetype: "type",
      },
    });

    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-notice").textContent).toContain("Target added to the list");
    expect(screen.getAllByTestId("siem-target-row")).toHaveLength(3);
    expect(screen.queryByTestId("siem-target-form")).toBeNull();

    fireEvent.click(screen.getByTestId("siem-save"));
    await waitFor(() => expect(screen.getByTestId("siem-notice").textContent).toBe("SIEM settings saved."));
    expect(screen.getAllByTestId("siem-target-row")).toHaveLength(1);
    const saveCall = calls.filter((call) => call.init?.method === "POST").at(-1);
    const body = JSON.parse(String(saveCall?.init?.body)) as { action: string; targets: unknown[] };
    expect(body.action).toBe("save");
    expect(body.targets).toEqual([
      {
        id: "elastic",
        url: "https://elastic.example.com/_doc",
        format: "ecs",
        tokenScheme: "ApiKey",
        timeoutMs: 1500,
        attempts: 2,
        index: "main",
        source: "studio",
        sourcetype: "storagebase:audit",
      },
      {
        id: "splunk",
        url: "https://splunk.example.com/event",
        format: "splunk",
      },
      {
        id: "cef",
        url: "https://forti.example.com/cef",
        format: "cef",
        token: "new-secret",
        headers: { "X-Api-Key": "header-secret" },
        tokenScheme: "Bearer",
        timeoutMs: 900,
        attempts: 2,
        index: "idx",
        source: "src",
        sourcetype: "type",
      },
    ]);
  });

  test("edits an existing target preserving its stored secret when the token field stays blank", async () => {
    responses = [stateResponse(), stateResponse()];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Edit target elastic" }));
    expect((screen.getByLabelText("Token") as HTMLInputElement).placeholder).toBe("Stored token kept");
    expect((screen.getByLabelText("Timeout ms") as HTMLInputElement).value).toBe("1500");
    fill("URL", "https://elastic.example.com/v2/_doc");
    fill("Headers JSON", '{"X-New":"value"}');
    fill("Timeout ms", "1200");
    fill("Attempts", "4");
    fill("Token scheme", "Bearer");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-notice").textContent).toContain("Target updated in the list");
    expect(screen.getByText("https://elastic.example.com/v2/_doc")).toBeDefined();
    fireEvent.click(screen.getByTestId("siem-save"));
    await waitFor(() => expect(screen.getByTestId("siem-notice").textContent).toBe("SIEM settings saved."));
    const saveCall = calls.filter((call) => call.init?.method === "POST").at(-1);
    const body = JSON.parse(String(saveCall?.init?.body)) as { targets: Array<Record<string, unknown>> };
    expect(body.targets[0]).toEqual({
      id: "elastic",
      url: "https://elastic.example.com/v2/_doc",
      format: "ecs",
      headers: { "X-New": "value" },
      tokenScheme: "Bearer",
      timeoutMs: 1200,
      attempts: 4,
      index: "main",
      source: "studio",
      sourcetype: "storagebase:audit",
    });
    expect(body.targets[0]).not.toHaveProperty("token");
  });

  test("clears headers with an empty object and requires a secret placeholder to be absent for new targets", async () => {
    responses = [stateResponse(), stateResponse()];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Edit target elastic" }));
    fill("Headers JSON", "{}");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-notice").textContent).toContain("Target updated in the list");

    openAdd();
    expect((screen.getByLabelText("Token") as HTMLInputElement).placeholder).toBe("Optional token");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("siem-target-form")).toBeNull();
  });

  test("refuses invalid form values before adding or testing", async () => {
    responses = [stateResponse()];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    openAdd();
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toBe("Target ID and URL are required.");

    fireEvent.click(screen.getByTestId("siem-test-target"));
    expect(screen.getByTestId("siem-error").textContent).toBe("Target ID and URL are required.");

    fill("Target ID", "bad");
    fill("URL", "https://bad.example.com");
    fill("Headers JSON", "{not json");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toContain("JSON object");
    fill("Headers JSON", "[]");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toContain("JSON object");
    fill("Headers JSON", '{"X":1}');
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toContain("JSON object");

    fill("Headers JSON", "");
    fill("Timeout ms", "abc");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toBe("Timeout ms must be a number at least 1.");
    fill("Timeout ms", "0");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toBe("Timeout ms must be a number at least 1.");

    fill("Timeout ms", "");
    fill("Attempts", "1.5");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toBe("Attempts must be a whole number at least 1.");
    fill("Attempts", "0");
    fireEvent.click(screen.getByTestId("siem-apply-target"));
    expect(screen.getByTestId("siem-error").textContent).toBe("Attempts must be a whole number at least 1.");
    expect(screen.queryAllByTestId("siem-target-row")).toHaveLength(2);
  });

  test("deleting a target while not editing or while adding leaves the editor state coherent", async () => {
    responses = [stateResponse()];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Delete target splunk" }));
    expect(screen.getAllByTestId("siem-target-row")).toHaveLength(1);
    openAdd();
    fireEvent.click(screen.getByRole("button", { name: "Delete target elastic" }));
    expect(screen.queryAllByTestId("siem-target-row")).toHaveLength(0);
    expect(screen.getByTestId("siem-target-form")).toBeDefined();
  });

  test("deletes targets and keeps editing index coherent", async () => {
    responses = [stateResponse()];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    // Editing index 1, delete index 0 -> edit stays open on the shifted target.
    fireEvent.click(screen.getByRole("button", { name: "Edit target splunk" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete target elastic" }));
    expect(screen.getByTestId("siem-target-form")).toBeDefined();
    expect((screen.getByLabelText("Target ID") as HTMLInputElement).value).toBe("splunk");
    // Delete the edited target -> the form closes.
    fireEvent.click(screen.getByRole("button", { name: "Delete target splunk" }));
    expect(screen.queryByTestId("siem-target-form")).toBeNull();
    expect(screen.queryAllByTestId("siem-target-row")).toHaveLength(0);
    expect(screen.getByTestId("siem-notice").textContent).toContain("Target removed from the list");
  });
});

describe("SiemSettingsPanel test and save failures", () => {
  test("reports a refused test, a network test failure and an invalid test target", async () => {
    responses = [
      stateResponse(),
      { status: 400, body: { error: "target 1 has no http(s) url" } },
      stateResponse(),
      { status: 200, body: { ok: false, status: 500, message: "SIEM target refused the test event (HTTP 500)." } },
    ];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Edit target elastic" }));
    fireEvent.click(screen.getByTestId("siem-test-target"));
    await waitFor(() => expect(screen.getByTestId("siem-test-result").textContent).toBe("target 1 has no http(s) url"));
    expect(screen.getByTestId("siem-test-result").getAttribute("data-ok")).toBe("false");

    responses = [
      { body: { ok: false, status: 500, message: "SIEM target refused the test event (HTTP 500)." } },
      { body: { ok: false, status: 500, message: "SIEM target refused the test event (HTTP 500)." } },
    ];
    fireEvent.click(screen.getByTestId("siem-test-target"));
    await waitFor(() =>
      expect(screen.getByTestId("siem-test-result").textContent).toBe("SIEM target refused the test event (HTTP 500)."),
    );
    expect(screen.getByTestId("siem-test-result").getAttribute("data-ok")).toBe("false");

    responses = [];
    fetchError = new Error("network down");
    fireEvent.click(screen.getByTestId("siem-test-target"));
    await waitFor(() => expect(screen.getByTestId("siem-test-result").textContent).toBe("network down"));
  });

  test("reports save refusal, malformed save refusal and network save failure", async () => {
    responses = [
      stateResponse(),
      { status: 400, body: { error: "Duplicate SIEM target id" } },
      { status: 500, body: "not json" },
    ];
    render(<SiemSettingsPanel />);
    await waitFor(() => expect(screen.getAllByTestId("siem-target-row")).toHaveLength(2));
    fireEvent.click(screen.getByTestId("siem-save"));
    await waitFor(() => expect(screen.getByTestId("siem-error").textContent).toBe("Duplicate SIEM target id"));
    fireEvent.click(screen.getByTestId("siem-save"));
    await waitFor(() =>
      expect(screen.getByTestId("siem-error").textContent).toBe("The SIEM settings could not be saved (500)."),
    );
    fetchError = new Error("save offline");
    fireEvent.click(screen.getByTestId("siem-save"));
    await waitFor(() => expect(screen.getByTestId("siem-error").textContent).toBe("save offline"));
  });
});
