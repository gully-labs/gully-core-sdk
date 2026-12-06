// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFunctionRevertedError, encodeErrorResult, getAddress, type PublicClient } from "viem";
import { describe, expect, it } from "vitest";

import {
  CAIRN_CHAIN_IDS,
  CAIRN_DEPLOYMENTS,
  CAIRN_FEED_ABI,
  cairnDeployment,
  findFeed,
  listFeeds,
  readFeed,
  readFeedFlagged,
  readUpdateFee,
  requireFeed,
  requireFeedPrice,
} from "../src/cairn/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rec = (f: string) => JSON.parse(readFileSync(join(root, "records", f), "utf8"));
const CRYPTO = rec("gully-oracle-99901.json");
const STOCKS = rec("gully-oracle-stocks-99901.json");
const FEES = rec("gully-oracle-fees-99901.json");
const D = CAIRN_DEPLOYMENTS[99901];

describe("Cairn book == the gully-ops records (byte copies in records/)", () => {
  it("is mainnet only: Kinetiq Elysium 99901, no testnet chain", () => {
    expect(CAIRN_CHAIN_IDS).toEqual([99901]);
    expect(cairnDeployment(485590)).toBeUndefined();
    expect(CRYPTO.chainId).toBe(99901);
    expect(STOCKS.chainId).toBe(99901);
    expect(FEES.chainId).toBe(99901);
  });

  it("council, batcher, owner, signers, threshold", () => {
    expect(D.council).toBe(CRYPTO.contracts.council.address);
    expect(D.batcher).toBe(CRYPTO.contracts.batcher.address);
    expect(D.owner).toBe(CRYPTO.owner);
    expect(D.owner).toBe(STOCKS.owner);
    expect(D.owner).toBe(FEES.owner);
    expect(STOCKS.council).toBe(D.council);
    expect(FEES.council).toBe(D.council);
    expect(D.signers).toEqual(CRYPTO.signers);
    expect(D.threshold).toBe(CRYPTO.threshold);
    expect(D.audited).toBe(false);
    expect(CRYPTO.audited).toBe(false);
    expect(D.explorer).toBe(CRYPTO.explorer);
  });

  it("fee contracts and the update fee at deploy", () => {
    expect(D.access).toBe(FEES.contracts.access.address);
    expect(D.feedFactory).toBe(FEES.contracts.factory.address);
    expect(D.poolTwapOracle).toBe(FEES.contracts.poolTwapOracle.address);
    expect(D.updateFeeWeiAtDeploy).toBe(BigInt(FEES.prices.updateFeeWei));
  });

  it("crypto feeds: every record feed, same address and parameters", () => {
    const book = listFeeds({ kind: "crypto" });
    expect(book.map((f) => [f.pair, f.address])).toEqual(Object.entries(CRYPTO.feeds));
    for (const f of book) {
      const p = CRYPTO.params[f.pair];
      expect([f.heartbeat, f.staleAfter, f.deviationBps]).toEqual([p.heartbeat, p.staleAfter, p.deviationBps]);
      expect(f.version).toBe(1);
      expect(f.marketHours).toBe(false);
      expect(f.label).toBeNull();
    }
  });

  it("stock feeds: every ticker, perp-implied, market hours", () => {
    const book = listFeeds({ kind: "stock-perp" });
    expect(book.map((f) => [f.ticker, f.address, f.pair])).toEqual(Object.entries(STOCKS.tickers).map(([t, v]: [string, any]) => [t, v.address, v.description]));
    expect(Object.entries(STOCKS.feeds)).toEqual(book.map((f) => [f.pair, f.address]));
    for (const f of book) {
      expect(f.label).toBe(STOCKS.label);
      expect(f.pair).toContain("(perp-implied)");
      expect(f.marketHours).toBe(true);
      expect(f.version).toBe(2);
      expect([f.heartbeat, f.staleAfter, f.deviationBps]).toEqual([STOCKS.params.heartbeat, STOCKS.params.staleAfter, STOCKS.params.deviationBps]);
      expect(f.venues).toEqual(STOCKS.tickers[f.ticker!].venues);
    }
  });

  it("addresses are checksummed and unique; ids match the API slugs", () => {
    const all = listFeeds();
    expect(all).toHaveLength(16);
    for (const f of all) expect(getAddress(f.address)).toBe(f.address);
    expect(new Set(all.map((f) => f.address.toLowerCase())).size).toBe(16);
    expect(new Set(all.map((f) => f.id)).size).toBe(16);
    expect(findFeed("eth-usd")?.pair).toBe("ETH / USD");
    expect(findFeed("NVDA")?.id).toBe("nvda-usd-perp-implied");
    expect(findFeed("nvda / usd (perp-implied)")?.ticker).toBe("NVDA");
    expect(findFeed(D.feeds[1]!.address.toLowerCase())?.id).toBe("btc-usd");
    expect(() => requireFeed("doge-usd")).toThrow(/no Cairn feed/);
    expect(() => listFeeds({ chainId: 485590 })).toThrow(/not live on chain 485590/);
  });
});

/* A fake viem client: readContract answers from a table keyed by functionName (or throws). */
function client(table: Record<string, unknown | (() => unknown)>): PublicClient {
  return {
    readContract: async ({ functionName }: { functionName: string }) => {
      const v = table[functionName];
      if (v === undefined) throw new Error(`unexpected ${functionName}`);
      return typeof v === "function" ? (v as () => unknown)() : v;
    },
  } as unknown as PublicClient;
}
const revert = (errorName: "Paused" | "NoData" | "Stale" | "NotSubscribed", args: readonly unknown[] = []) => () => {
  throw new ContractFunctionRevertedError({
    abi: CAIRN_FEED_ABI,
    functionName: "latestRoundData",
    data: encodeErrorResult({ abi: CAIRN_FEED_ABI, errorName, args } as never),
  });
};
const NOW = 1_796_527_800;

describe("readFeed fails closed", () => {
  it("a fresh crypto round gives a price string", async () => {
    const r = await readFeed({ client: client({ latestRoundData: [492n, 140110451910n, 1n, BigInt(NOW - 150), 492n] }), feed: "eth-usd", now: NOW });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.price).toBe("1401.1045191");
      expect(r.ageSeconds).toBe(150);
      expect(r.market).toBeUndefined();
    }
  });

  it("paused, stale, no data and not subscribed reverts become reasons, never a price", async () => {
    for (const [name, reason, args] of [
      ["Paused", "paused", []],
      ["NoData", "no-data", []],
      ["Stale", "stale", [1n, 7200n, 9000n]],
      ["NotSubscribed", "not-subscribed", ["0x0000000000000000000000000000000000000001"]],
    ] as const) {
      const r = await readFeed({ client: client({ latestRoundData: revert(name, args) }), feed: "btc-usd", now: NOW });
      expect(r).toMatchObject({ ok: false, reason });
    }
  });

  it("an answer the caller's clock calls stale is refused even if the chain answered", async () => {
    const r = await readFeed({ client: client({ latestRoundData: [5n, 100n, 1n, BigInt(NOW - 7201), 5n] }), feed: "usdc-usd", now: NOW });
    expect(r).toMatchObject({ ok: false, reason: "stale" });
  });

  it("a zero or negative answer is refused", async () => {
    const r = await readFeed({ client: client({ latestRoundData: [5n, 0n, 1n, BigInt(NOW), 5n] }), feed: "hype-usd", now: NOW });
    expect(r).toMatchObject({ ok: false, reason: "bad-answer" });
  });

  it("a network error is 'unreadable' and hides the RPC URL", async () => {
    const r = await readFeed({ client: client({ latestRoundData: () => { throw new Error("fetch failed https://rpc.example/key123"); } }), feed: "eth-usd", now: NOW });
    expect(r).toMatchObject({ ok: false, reason: "unreadable" });
    if (!r.ok) expect(r.detail).not.toContain("key123");
  });

  it("stock feeds carry the market state; requireOpen refuses a closed market", async () => {
    const c = client({ latestRoundData: [57n, 13412050000n, 1n, BigInt(NOW - 60), 57n], marketState: [5, false, false, false, BigInt(NOW - 60)] });
    const r = await readFeed({ client: c, feed: "NVDA", now: NOW });
    expect(r.ok && r.price).toBe("134.1205");
    expect(r.ok && r.market?.status).toBe("closed");
    expect(await readFeed({ client: c, feed: "NVDA", now: NOW, requireOpen: true })).toMatchObject({ ok: false, reason: "market-closed" });
    const open = client({ latestRoundData: [57n, 13412050000n, 1n, BigInt(NOW - 60), 57n], marketState: [2, true, false, false, BigInt(NOW - 60)] });
    expect((await readFeed({ client: open, feed: "NVDA", now: NOW, requireOpen: true })).ok).toBe(true);
  });

  it("requireFeedPrice throws on a failure", async () => {
    await expect(requireFeedPrice({ client: client({ latestRoundData: revert("Paused") }), feed: "eth-usd", now: NOW })).rejects.toThrow(/paused/);
  });

  it("readFeedFlagged is a display read with flags", async () => {
    const f = await readFeedFlagged({ client: client({ readFlagged: [3n, 0n, 0n, 0, true, true] }), feed: "eth-usd" });
    expect(f).toMatchObject({ price: null, stale: true, paused: true, marketStatus: "unknown" });
  });

  it("readUpdateFee reads GullyOracleAccess.updateFee(feed)", async () => {
    let seen: unknown;
    const c = { readContract: async (a: { address: string; args: unknown[] }) => { seen = a; return 123000000000000n; } } as unknown as PublicClient;
    expect(await readUpdateFee({ client: c, feed: "eth-usd" })).toBe(123000000000000n);
    expect(seen).toMatchObject({ address: D.access, args: [D.feeds[0]!.address] });
  });
});
