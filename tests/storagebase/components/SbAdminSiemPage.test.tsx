import "../../setup-dom";

import { mock } from "bun:test";
import * as realAuth from "@/lib/auth";

const mockGetSession = mock(
  async (): Promise<{ role: string; username: string } | null> => ({
    role: "admin",
    username: "admin@libredb.org",
  }),
);

mock.module("@/lib/auth", () => ({
  ...realAuth,
  getSession: mockGetSession,
}));

mock.module("@/components/storagebase/admin/SiemSettingsPanel", () => ({
  SiemSettingsPanel: () => <div data-testid="siem-settings-panel-stub">SiemSettingsPanel</div>,
}));

const { default: SbAdminSiemPage } = await import("@/app/(storagebase)/sb-admin/siem/page");

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import React from "react";

describe("SbAdminSiemPage", () => {
  afterEach(() => {
    cleanup();
    mockGetSession.mockClear();
  });

  test("renders the panel for an admin session with links to audit and feature flags", async () => {
    mockGetSession.mockImplementation(async () => ({ role: "admin", username: "admin@libredb.org" }));
    const view = render(<>{await SbAdminSiemPage()}</>);
    expect(view.getByTestId("sb-admin-siem")).not.toBeNull();
    expect(view.getByTestId("siem-settings-panel-stub")).not.toBeNull();
    expect(view.getByRole("link", { name: "Audit trail" }).getAttribute("href")).toBe("/sb-admin/audit");
    expect(view.getByRole("link", { name: "Feature flags" }).getAttribute("href")).toBe("/sb-admin/settings");
  });

  test("refuses non-admin and sessionless callers", async () => {
    mockGetSession.mockImplementation(async () => ({ role: "user", username: "bob" }));
    const nonAdmin = render(<>{await SbAdminSiemPage()}</>);
    expect(nonAdmin.getByTestId("sb-admin-siem-denied")).not.toBeNull();
    expect(nonAdmin.queryByTestId("siem-settings-panel-stub")).toBeNull();
    cleanup();

    mockGetSession.mockImplementation(async () => null);
    const sessionless = render(<>{await SbAdminSiemPage()}</>);
    expect(sessionless.getByTestId("sb-admin-siem-denied")).not.toBeNull();
  });
});
