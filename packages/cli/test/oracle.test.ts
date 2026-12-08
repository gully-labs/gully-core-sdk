import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeCLPoolParameters, poolKeyToId, type PoolKey } from "@gullylabs/core-sdk";
import { CAIRN_FEED_ABI, CAIRN_FEED_V2_ABI, PERP_IMPLIED_LABEL, findFeed, listFeeds } from "@gullylabs/core-sdk/cairn";
import { ORACLE_HOOK_ABI, ORACLE_KIND } from "@gullylabs/core-sdk/vaults";
import type { Address, Hex } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { commandTree } from "../src/commands/completion.js";
import { CAIRN_LINE, ORACLE_SPECS, ageText, feedUsd, ratioText, runOracle, runOracleFeeds, runOraclePool, runOracleRead } from "../src/commands/oracle.js";
import { EXIT } from "../src/util/log.js";
import { BOOK, KEY, POOL_ID, apiPool, stockChain } from "./helpers/fixture.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

const ETH_FEED = findFeed("eth-usd")!;
const NVDA_FEED = findFeed("NVDA")!;
const ORACLE_HOOK = BOOK.oracleHook as Address;
const ORACLE_KEY: PoolKey = { ...KEY, hooks: ORACLE_HOOK, parameters: encodeCLPoolParameters(0, 60) };
const ORACLE_POOL_ID: Hex = poolKeyToId(ORACLE_KEY);

let rpc: Rpc;
let dir: string;
const parse = (s: string): any => JSON.parse(s);
const now = (): bigint => BigInt(Math.floor(Date.now() / 1000));
const elysium = (): string[] => ["--rpc", rpc.url];
const testnet = (): string[] => ["--chain", "485590", "--rpc", rpc.url, "--api", rpc.url];

/** A round on a feed, `age` seconds old. */
function round(feed: { address: Address }, answer: bigint, age: number, id = 42n): void {
  const at = now() - BigInt(age);
  rpc.on(feed.address, CAIRN_FEED_ABI, "latestRoundData", [id, answer, at, at, id]);
  rpc.on(feed.address, CAIRN_FEED_ABI, "readFlagged", [id, answer, at, 2, false, false]);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gullycore-oracle-"));
  process.env["GULLYCORE_CONFIG"] = join(dir, "config.json");
});
afterAll(() => {
  delete process.env["GULLYCORE_CONFIG"];
  rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await rpc.stop();
});

describe("gullycore oracle: shape and words", () => {
  beforeEach(async () => {
    rpc = await startMock(99901);
  });
  it("has help, a completion entry and a route for every subcommand; an unknown one is a usage error", async () => {
    expect(ORACLE_SPECS.map((s) => s.name)).toEqual(["oracle feeds", "oracle read", "oracle pool"]);
    expect(Object.keys(commandTree()["oracle"]?.subs ?? {})).toEqual(["feeds", "read", "pool"]);
    for (const sub of ["feeds", "read", "pool"]) {
      const r = await capture(() => runOracle([sub, "--help"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`gullycore oracle ${sub}`);
    }
    expect((await capture(() => runOracle([]))).code).toBe(EXIT.USAGE);
    await expect(capture(() => runOracle(["guess"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
  it("ages, dollars and ratios read plainly", () => {
    expect(ageText(45)).toBe("45 s");
    expect(ageText(720)).toBe("12 min");
    expect(ageText(12_600)).toBe("3.5 h");
    expect(ageText(259_200)).toBe("3 days");
    expect(feedUsd("1676.30000000")).toBe("$1,676.30");
    expect(feedUsd("0.99984000")).toBe("$0.9998");
    expect(ratioText(1.0120713)).toBe("1.01207");
    expect(ratioText(0)).toBe("not known");
  });
  it("the Cairn line says beta and who runs the signers, and nothing about audits", () => {
    expect(CAIRN_LINE).toBe("Cairn is in beta. Signers are run by Gully Labs.");
    expect(CAIRN_LINE).not.toMatch(/audit/i);
  });
});

describe("gullycore oracle feeds", () => {
  beforeEach(async () => {
    rpc = await startMock(99901);
  });
  it("lists the book's feeds without touching the chain, with the Cairn line", async () => {
    const r = await capture(() => runOracleFeeds(elysium()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${listFeeds().length} Cairn feeds on`);
    expect(r.stdout).toContain("eth-usd");
    expect(r.stdout).toContain(ETH_FEED.address);
    expect(r.stdout).toContain("perp-implied");
    expect(r.stdout).toContain(CAIRN_LINE);
    expect(rpc.calls).toHaveLength(0);
  });
  it("--kind and --live --json: each feed's state, one that cannot be read says so", async () => {
    for (const f of listFeeds({ kind: "crypto" })) if (f.id !== "btc-usd") round(f, 167_630_000_000n, 60);
    const d = parse((await capture(() => runOracleFeeds([...elysium(), "--kind", "crypto", "--live", "--json"]))).stdout);
    expect(d.command).toBe("oracle feeds");
    expect(d.result.notice).toBe(CAIRN_LINE);
    expect(d.result.feeds.map((f: any) => f.kind)).toEqual(listFeeds({ kind: "crypto" }).map(() => "crypto"));
    const eth = d.result.feeds.find((f: any) => f.id === "eth-usd");
    expect(eth).toMatchObject({ state: "fresh", priceUsd: "1676.3", roundId: "42", address: ETH_FEED.address });
    expect(d.result.feeds.find((f: any) => f.id === "btc-usd")).toMatchObject({ state: "unreadable", priceUsd: null });
    await expect(capture(() => runOracleFeeds([...elysium(), "--kind", "bonds"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
  it("a stale or paused feed in --live shows as that, never as a price", async () => {
    const at = now() - 10n;
    rpc.on(ETH_FEED.address, CAIRN_FEED_ABI, "readFlagged", [42n, 167_630_000_000n, at, 2, true, false]);
    const r = await capture(() => runOracleFeeds([...elysium(), "--kind", "crypto", "--live"]));
    expect(r.stdout).toMatch(/eth-usd\s+ETH \/ USD\s+stale/);
    expect(r.stdout).not.toContain("$1,676.30");
  });
  it("Cairn is on one chain: any other is exit 3", async () => {
    await expect(capture(() => runOracleFeeds(["--chain", "8453", "--rpc", rpc.url]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^Cairn feeds are not on/), hint: expect.stringContaining("99901") });
    await expect(capture(() => runOracleRead(["eth-usd", "--chain", "485590", "--rpc", rpc.url]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
  });
});

describe("gullycore oracle read", () => {
  beforeEach(async () => {
    rpc = await startMock(99901);
  });
  it("a crypto feed: price in dollars, age, round, and the Cairn line", async () => {
    round(ETH_FEED, 167_630_000_000n, 720);
    const r = await capture(() => runOracleRead(["eth-usd", ...elysium()]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("ETH / USD");
    expect(r.stdout).toMatch(/Price\s+\$1,676\.30/);
    expect(r.stdout).toMatch(/Updated\s+12 min ago/);
    expect(r.stdout).toMatch(/Round\s+42/);
    expect(r.stdout).toContain(CAIRN_LINE);
    expect(r.stdout).not.toContain("perp-implied");
    expect(r.stdout).not.toMatch(/[–—]/);
  });
  it("a stock feed: the perp-implied label and whether the market is open", async () => {
    round(NVDA_FEED, 13_599_000_000n, 60);
    rpc.on(NVDA_FEED.address, CAIRN_FEED_V2_ABI, "marketState", [5, false, false, false, now() - 60n]);
    const r = await capture(() => runOracleRead(["NVDA", ...elysium()]));
    expect(r.stdout).toMatch(/Price\s+\$135\.99/);
    expect(r.stdout).toMatch(/Market\s+closed \(closed\)/);
    expect(r.stdout).toContain("perp-implied, not the stock's exchange price");
    expect(r.stdout).toContain("The stock market is closed right now");
    expect(r.stdout).toContain(PERP_IMPLIED_LABEL);
    expect(r.stdout).toContain(CAIRN_LINE);
  });
  it("--json: stable names, the answer as a string", async () => {
    round(NVDA_FEED, 13_599_000_000n, 60);
    rpc.on(NVDA_FEED.address, CAIRN_FEED_V2_ABI, "marketState", [2, true, false, false, now() - 60n]);
    const d = parse((await capture(() => runOracleRead([NVDA_FEED.address, ...elysium(), "--json"]))).stdout);
    expect(d.command).toBe("oracle read");
    expect(d.chainId).toBe(99901);
    expect(d.result).toMatchObject({ priceUsd: "135.99", answer: "13599000000", roundId: "42", market: { open: true, status: "regular" }, perpImplied: true, perpImpliedNote: PERP_IMPLIED_LABEL, notice: CAIRN_LINE });
    expect(d.result.feed).toMatchObject({ id: NVDA_FEED.id, ticker: "NVDA", address: NVDA_FEED.address, label: "perp-implied" });
    expect(d.result.ageSeconds).toBeGreaterThanOrEqual(59);
  });
  it("a stale feed is an error with exit 1 that names its age, never a price", async () => {
    round(ETH_FEED, 167_630_000_000n, 10_000);
    const run = capture(() => runOracleRead(["eth-usd", ...elysium()]));
    await expect(run).rejects.toMatchObject({ exitCode: EXIT.ERROR, message: expect.stringMatching(/^ETH \/ USD is stale/), hint: expect.stringMatching(/its last round is 2\.8 h old; .*Cairn is in beta/) });
  });
  it("a paused feed is reported as paused", async () => {
    rpc.revert(ETH_FEED.address, CAIRN_FEED_ABI, "latestRoundData");
    rpc.on(ETH_FEED.address, CAIRN_FEED_ABI, "readFlagged", [42n, 167_630_000_000n, now() - 60n, 2, false, true]);
    await expect(capture(() => runOracleRead(["eth-usd", ...elysium()]))).rejects.toMatchObject({ exitCode: EXIT.ERROR, message: "ETH / USD is paused, so it gives no price" });
  });
  it("a feed with no round, and one the chain will not read, say so", async () => {
    rpc.on(ETH_FEED.address, CAIRN_FEED_ABI, "latestRoundData", [0n, 0n, 0n, 0n, 0n]);
    await expect(capture(() => runOracleRead(["eth-usd", ...elysium()]))).rejects.toMatchObject({ exitCode: EXIT.ERROR, message: expect.stringContaining("not a price") });
    await expect(capture(() => runOracleRead(["btc-usd", ...elysium()]))).rejects.toMatchObject({ exitCode: EXIT.NETWORK, message: "BTC / USD could not be read" });
  });
  it("an unknown feed and a missing name are plain errors before any read", async () => {
    await expect(capture(() => runOracleRead(["doge-usd", ...elysium()]))).rejects.toMatchObject({ exitCode: EXIT.ERROR, hint: expect.stringContaining("gullycore oracle feeds") });
    await expect(capture(() => runOracleRead(elysium()))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    expect(rpc.calls).toHaveLength(0);
  });
  it("an RPC on another chain is refused", async () => {
    await rpc.stop();
    rpc = await startMock(8453);
    await expect(capture(() => runOracleRead(["eth-usd", ...elysium()]))).rejects.toThrow(/answers chain 8453, not 99901/);
  });
});

describe("gullycore oracle pool", () => {
  beforeEach(async () => {
    rpc = await startMock();
    stockChain(rpc);
    rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "kind", ORACLE_KIND);
    rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "ORACLE_MIN_WINDOW_SECONDS", 600);
    rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "consult", [120, 45]);
    rpc.api(`/v1/chains/485590/pools/${ORACLE_POOL_ID}`, { ...apiPool(ORACLE_KEY, ORACLE_POOL_ID), hook: { address: ORACLE_HOOK.toLowerCase() } });
  });
  it("shows the average price, the live price, how far apart they are and the last write", async () => {
    const r = await capture(() => runOraclePool([ORACLE_POOL_ID, ...testnet()]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AAA/BBB price oracle");
    expect(r.stdout).toMatch(/Average over 30 min\s+1\.01207 BBB per AAA/);
    expect(r.stdout).toMatch(/Live price\s+1 BBB per AAA/);
    expect(r.stdout).toMatch(/Live price is\s+1\.19% below the average/);
    expect(r.stdout).toMatch(/Last oracle write\s+45 s ago/);
    expect(r.stdout).toMatch(/Ticks\s+average 120, live 0/);
    expect(r.stdout).not.toMatch(/[–—]/);
  });
  it("--window and --json: stable names", async () => {
    const d = parse((await capture(() => runOraclePool([ORACLE_POOL_ID, "--window", "3600", ...testnet(), "--json"]))).stdout);
    expect(d.command).toBe("oracle pool");
    expect(d.result).toMatchObject({ poolId: ORACLE_POOL_ID, hook: ORACLE_HOOK, windowSeconds: 3600, minWindowSeconds: 600, averageTick: 120, liveTick: 0, gapTicks: -120, lastWriteAgeSeconds: 45, averagePrice: "1.01207", livePrice: "1", priceUnit: "BBB per AAA" });
    expect(d.result.gapPercent).toBeCloseTo(-1.1927, 3);
    expect(d.result.token0.symbol).toBe("AAA");
  });
  it("a pool with no hook, and one whose hook is not the price oracle, have no price oracle: exit 3", async () => {
    await expect(capture(() => runOraclePool([POOL_ID, ...testnet()]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^This pool has no price oracle/) });
    const other: PoolKey = { ...KEY, hooks: "0x7000000000000000000000000000000000000007", parameters: encodeCLPoolParameters(0, 60) };
    const otherId = poolKeyToId(other);
    rpc.api(`/v1/chains/485590/pools/${otherId}`, { ...apiPool(other, otherId), hook: { address: other.hooks.toLowerCase() } });
    await expect(capture(() => runOraclePool([otherId, ...testnet()]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
  });
  it("an oracle that cannot answer for the window yet says so; a window outside its range is refused", async () => {
    rpc.revert(ORACLE_HOOK, ORACLE_HOOK_ABI, "consult");
    await expect(capture(() => runOraclePool([ORACLE_POOL_ID, ...testnet()]))).rejects.toMatchObject({ exitCode: EXIT.ERROR, message: expect.stringContaining("cannot give an average over 30 min yet") });
    await expect(capture(() => runOraclePool([ORACLE_POOL_ID, "--window", "60", ...testnet()]))).rejects.toThrow(/--window must be between 600 and 86400/);
  });
  it("a missing or malformed pool id, and a chain with no deployment, are refused", async () => {
    await expect(capture(() => runOraclePool(testnet()))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    await expect(capture(() => runOraclePool(["0x1234", ...testnet()]))).rejects.toThrow(/32 bytes/);
    await expect(capture(() => runOraclePool([ORACLE_POOL_ID, "--chain", "999", "--rpc", rpc.url]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
  });
});
