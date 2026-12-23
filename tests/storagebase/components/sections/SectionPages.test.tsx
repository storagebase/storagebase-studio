import "../../../setup-dom";
import React from "react";

// The pages are routing glue: the page component and the shell are tested on their own.
mock.module("@/components/storagebase/sections/ResourceSectionPage", () => ({
  ResourceSectionPage: (props: { category: string; initialConnectionId: string | null }) =>
    React.createElement("div", {
      "data-testid": "section-page-body",
      "data-category": props.category,
      "data-connection": String(props.initialConnectionId),
    }),
}));
mock.module("@/components/storagebase/sections/SectionShell", () => ({
  SectionShell: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "section-shell" }, children),
}));

import { mock } from "bun:test";

let messagingEnabled = true;
mock.module("@/storagebase/features/store", () => ({
  storagebaseFeatureEnabled: async (flag: string) => flag === "messaging" && messagingEnabled,
}));

const storage = await import("@/app/(storagebase)/storage/page");
const messaging = await import("@/app/(storagebase)/messaging/page");
const vaults = await import("@/app/(storagebase)/vaults/page");

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

type SectionRoute = {
  default: (props: { searchParams: Promise<{ connection?: string | string[] }> }) => Promise<React.ReactElement>;
  metadata: { title?: unknown };
};

describe("section routes", () => {
  beforeEach(() => {
    messagingEnabled = true;
  });
  afterEach(() => cleanup());

  test.each([
    ["storage", storage as SectionRoute, "blob", "Blob storage | StorageBase Studio"],
    ["messaging", messaging as SectionRoute, "messaging", "Messaging | StorageBase Studio"],
    ["vaults", vaults as SectionRoute, "vault", "Vaults | StorageBase Studio"],
  ])("/%s renders its category's page inside the shell and names the tab", async (_path, route, category, title) => {
    expect(route.metadata.title).toBe(title);
    render(await route.default({ searchParams: Promise.resolve({}) }));
    expect(screen.getByTestId("section-shell")).toBeDefined();
    const body = screen.getByTestId("section-page-body");
    expect(body.getAttribute("data-category")).toBe(category);
    expect(body.getAttribute("data-connection")).toBe("null");
  });

  test("?connection= is the deep link, the first value when repeated", async () => {
    const page = messaging as SectionRoute;
    render(await page.default({ searchParams: Promise.resolve({ connection: "k1" }) }));
    expect(screen.getByTestId("section-page-body").getAttribute("data-connection")).toBe("k1");
    cleanup();
    render(await page.default({ searchParams: Promise.resolve({ connection: ["k2", "k3"] }) }));
    expect(screen.getByTestId("section-page-body").getAttribute("data-connection")).toBe("k2");
  });

  test("the Messaging page renders a disabled notice, not the workbench, while the messaging flag is OFF", async () => {
    messagingEnabled = false;
    const page = messaging as SectionRoute;
    render(await page.default({ searchParams: Promise.resolve({}) }));
    expect(screen.getByTestId("messaging-disabled")).toBeDefined();
    expect(screen.getByText("Messaging is disabled.")).toBeDefined();
    expect(screen.queryByTestId("section-shell")).toBeNull();
    expect(screen.queryByTestId("section-page-body")).toBeNull();
  });
});
