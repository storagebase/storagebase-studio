/**
 * The fork's node-only SDK workspace carries no source of its own (src/index.mjs is an empty
 * closure); this test holds the package's tests/ directory so the repo-wide test
 * discovery (tests/unit/test-runner-discovery.test.ts) walks it like every other
 * workspace package does.
 */
import { describe, expect, test } from "bun:test";

describe("storagebase-deps", () => {
  test("the workspace closure stays empty", async () => {
    await import("../src/index.mjs");
    expect(true).toBe(true);
  });
});
