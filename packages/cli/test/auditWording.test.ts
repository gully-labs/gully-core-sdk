/* Owner rule 2026-12-08: the "not audited" wording lives on ONE docs page per project (Gully Core:
   docs.gullycore.xyz/trust/). This repo holds no such page, so nothing it ships (source, records, READMEs,
   changelogs, templates, assets) carries the wording. "built on PancakeSwap Infinity's audited core" is a
   different sentence and is not matched. Never add a claim of an audit either. */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const WORDING = /not audited|unaudited|not been audited|no external audit/i;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "test", "coverage", ".turbo"]);
const TEXT = /\.(ts|tsx|js|mjs|cjs|json|md|txt|css|html|sol|toml|yml|yaml|sh)$/;

function walk(path: string): string[] {
  const s = statSync(path);
  if (s.isFile()) return TEXT.test(path) && !/\.test\.tsx?$/.test(path) && s.size < 4_000_000 ? [path] : [];
  return readdirSync(path).flatMap((f) => (SKIP_DIRS.has(f) ? [] : walk(join(path, f))));
}

const files = walk(ROOT);

describe("audit wording stays on the one docs page, not in this repo", () => {
  it("scans the shipped files of every package", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((f) => f.endsWith("gully-core-solana-devnet.json"))).toBe(true);
  });
  it("no shipped file says the contracts are not audited", () => {
    const hits = files.filter((f) => WORDING.test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f).split(sep).join("/"));
    expect(hits).toEqual([]);
  });
});
