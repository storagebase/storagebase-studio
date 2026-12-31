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

mock.module("@/components/storagebase/admin/FeatureFlagsPanel", () => ({
  FeatureFlagsPanel: () => <div data-testid="feature-flags-panel-stub">FeatureFlagsPanel</div>,
}));

const { default: SbAdminSettingsPage } = await import("@/app/(storagebase)/sb-admin/settings/page");

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import React from "react";

describe("SbAdminSettingsPage", () => {
  afterEach(() => {
    cleanup();
    mockGetSession.mockClear();
  });

  test("renders the panel for an admin session, with a link back to the audit trail", async () => {
    mockGetSession.mockImplementation(async () => ({ role: "admin", username: "admin@libredb.org" }));
    const view = render(<>{await SbAdminSettingsPage()}</>);
    expect(view.getByTestId("sb-admin-settings")).not.toBeNull();
    expect(view.getByTestId("feature-flags-panel-stub")).not.toBeNull();
    expect(view.getByRole("link", { name: "Audit trail" }).getAttribute("href")).toBe("/sb-admin/audit");
    expect(view.getByRole("link", { name: "SIEM settings" }).getAttribute("href")).toBe("/sb-admin/siem");
  });

  test("refuses non-admin and sessionless callers", async () => {
    mockGetSession.mockImplementation(async () => ({ role: "user", username: "bob" }));
    const nonAdmin = render(<>{await SbAdminSettingsPage()}</>);
    expect(nonAdmin.getByTestId("sb-admin-settings-denied")).not.toBeNull();
    expect(nonAdmin.queryByTestId("feature-flags-panel-stub")).toBeNull();
    cleanup();

    mockGetSession.mockImplementation(async () => null);
    const sessionless = render(<>{await SbAdminSettingsPage()}</>);
    expect(sessionless.getByTestId("sb-admin-settings-denied")).not.toBeNull();
  });
});
