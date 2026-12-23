import "../../../setup-dom";
import { resetMockPathname, setMockPathname } from "../../../helpers/mock-navigation";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { mockGlobalFetch, restoreGlobalFetch } from "../../../helpers/mock-fetch";
import { SectionRail } from "@/components/storagebase/sections/SectionRail";
import { SectionShell } from "@/components/storagebase/sections/SectionShell";
import { StorageBaseShell } from "@/components/storagebase/sections/StorageBaseShell";
import {
  resetStoragebaseFeatureFlagsForTests,
  setStoragebaseFeatureFlagsForTests,
} from "@/storagebase/features/client";

function signIn(role: "admin" | "user") {
  mockGlobalFetch({ "api/auth/me": { json: { user: { role } } } });
}

describe("SectionRail", () => {
  beforeEach(() => {
    resetStoragebaseFeatureFlagsForTests();
  });

  afterEach(() => {
    cleanup();
    resetStoragebaseFeatureFlagsForTests();
    resetMockPathname();
    restoreGlobalFetch();
  });

  test("links every section by name, marking the one you are on", async () => {
    signIn("user");
    setMockPathname("/messaging");
    render(<SectionRail />);
    const rail = screen.getByRole("navigation", { name: "Sections" });
    const links = within(rail).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Databases",
      "Blob storage",
      "Messaging",
      "Vaults",
    ]);
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/", "/storage", "/messaging", "/vaults"]);
    expect(within(rail).getByRole("link", { name: "Messaging" }).getAttribute("aria-current")).toBe("page");
    expect(within(rail).getByRole("link", { name: "Databases" }).getAttribute("aria-current")).toBeNull();
    // The strip's short labels are visible text below the breakpoint.
    expect(within(rail).getByText("MQ")).toBeDefined();
    // A non-admin never sees Admin, even after the user has loaded.
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(within(rail).queryByRole("link", { name: "Admin" })).toBeNull();
  });

  test("admins get the fork's audit page at the bottom, and the root path is Databases", async () => {
    signIn("admin");
    render(<SectionRail />);
    const admin = await screen.findByRole("link", { name: "Admin" });
    expect(admin.getAttribute("href")).toBe("/sb-admin/audit");
    expect(screen.getByRole("link", { name: "Databases" }).getAttribute("aria-current")).toBe("page");
  });

  test("the shell puts the rail beside the page", () => {
    signIn("user");
    render(
      <SectionShell>
        <div data-testid="page-body">page</div>
      </SectionShell>,
    );
    expect(screen.getByTestId("section-rail")).toBeDefined();
    expect(screen.getByTestId("section-page").contains(screen.getByTestId("page-body"))).toBe(true);
  });

  test("inside the shell Messaging is hidden before any flag answer arrives", () => {
    signIn("user");
    render(<SectionRail inShell />);
    expect(screen.queryByRole("link", { name: "Messaging" })).toBeNull();
    expect(screen.getByRole("link", { name: "Databases" })).toBeDefined();
    // Outside the shell (unmanaged render) all sections remain visible until the flag says otherwise.
    cleanup();
    render(<SectionRail />);
    expect(screen.getByRole("link", { name: "Messaging" })).toBeDefined();
  });

  test("hides Messaging while the installed shell has the messaging flag OFF and shows it when ON", async () => {
    signIn("user");
    setStoragebaseFeatureFlagsForTests({ messaging: false });
    render(<SectionRail />);
    expect(screen.queryByRole("link", { name: "Messaging" })).toBeNull();
    expect(screen.getByRole("link", { name: "Vaults" })).toBeDefined();
    act(() => setStoragebaseFeatureFlagsForTests({ messaging: true }));
    expect(await screen.findByRole("link", { name: "Messaging" })).toBeDefined();
  });

  test("the S1 wrapper is the same shell, so the studio slot keeps its full-height override", () => {
    signIn("user");
    render(
      <StorageBaseShell>
        <div data-testid="studio-body">studio</div>
      </StorageBaseShell>,
    );
    expect(screen.getByTestId("section-rail")).toBeDefined();
    expect(screen.getByTestId("section-page").className).toContain("[&>*]:h-full!");
    expect(screen.getByTestId("section-page").contains(screen.getByTestId("studio-body"))).toBe(true);
  });
});
