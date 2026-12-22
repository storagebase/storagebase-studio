/**
 * The fork's image is upstream's Dockerfile plus marked blocks. The 2.0.0 sync changed upstream's install stage and
 * left the fork's copy behind, so the image stopped building with no check red. Holding the two files equal outside
 * the blocks makes every sync that changes upstream's Dockerfile say so here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const FORK_BLOCK = /^# FORK DELTA BEGIN\n[\s\S]*?^# FORK DELTA END\n/gm;

describe("deploy/storagebase/Dockerfile.storagebase", () => {
  const fork = read("deploy/storagebase/Dockerfile.storagebase");

  test("is upstream's Dockerfile outside the FORK DELTA blocks", () => {
    const squeeze = (text: string) => text.replace(/\n{2,}/g, "\n\n").trim();

    expect(squeeze(fork.replace(FORK_BLOCK, ""))).toBe(squeeze(read("Dockerfile")));
  });

  test("installs the fork's workspace and stages its SDKs inside the blocks", () => {
    const blocks = (fork.match(FORK_BLOCK) ?? []).join("");

    expect(blocks).toContain("COPY packages/storagebase-deps/package.json");
    expect(blocks).toContain("COPY bunfig.toml");
    expect(blocks).toContain("node scripts/storagebase/stage-resource-sdks.mjs .next/standalone");
  });
});
