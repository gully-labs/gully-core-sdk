// SPDX-License-Identifier: MIT
/**
 * Reading Cairn feeds on chain. FAIL CLOSED: `readFeed` returns a price only when the contract's own fail-closed
 * read (`latestRoundData`, which reverts when the feed is paused, empty or stale) answered, the answer is positive
 * and the round is younger than the feed's `staleAfter` by the caller's clock too. Anything else is `ok: false`
 * with a reason, never a number. `readFeedFlagged` is for display and monitoring only (it never reverts): never use
 * it to price anything that moves money.
 *
 * Beta: the contracts are not audited and every signer is run by Gully Labs today. Stock feeds are perp-implied.
 */
import { BaseError, ContractFunctionRevertedError, formatUnits, type Address, type PublicClient } from "viem";

import { CAIRN_ACCESS_ABI, CAIRN_FEED_ABI, CAIRN_FEED_V2_ABI } from "./abi.js";
import { requireCairnDeployment, requireFeed, type CairnFeed } from "./book.js";

/** US equities session flag carried by every stock-feed round (crypto feeds report "regular" all the time). */
export const CAIRN_MARKET_STATUSES = ["unknown", "pre", "regular", "post", "overnight", "closed"] as const;
export type CairnMarketStatus = (typeof CAIRN_MARKET_STATUSES)[number];

export function cairnMarketStatusName(status: number): CairnMarketStatus {
  return CAIRN_MARKET_STATUSES[status] ?? "unknown";
}

export interface CairnMarketState {
  readonly status: CairnMarketStatus;
  /** A regular session, fresh and not paused. */
  readonly open: boolean;
  readonly halted: boolean;
  readonly stale: boolean;
  readonly updatedAt: number;
}

export type CairnReadFailure = "paused" | "stale" | "no-data" | "not-subscribed" | "bad-answer" | "market-closed" | "unreadable";

export type CairnFeedRead =
  | {
      readonly ok: true;
      readonly feed: CairnFeed;
      readonly roundId: bigint;
      readonly answer: bigint;
      /** The answer as a decimal string (no float rounding). */
      readonly price: string;
      readonly updatedAt: number;
      readonly ageSeconds: number;
      /** Stock feeds only. */
      readonly market?: CairnMarketState;
    }
  | { readonly ok: false; readonly feed: CairnFeed; readonly reason: CairnReadFailure; readonly detail: string };

export interface ReadFeedOptions {
  readonly client: PublicClient;
  /** A feed from the book, or its id, pair, ticker or address. */
  readonly feed: CairnFeed | string;
  readonly chainId?: number;
  /** Unix seconds; default the caller's clock. */
  readonly now?: number;
  /** Stock feeds: refuse unless the US market is in a regular session (`marketState().open`). Default false. */
  readonly requireOpen?: boolean;
}

const asFeed = (feed: CairnFeed | string, chainId: number): CairnFeed => (typeof feed === "string" ? requireFeed(feed, chainId) : feed);

function revertName(e: unknown): string | null {
  if (!(e instanceof BaseError)) return null;
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
  return r instanceof ContractFunctionRevertedError ? (r.data?.errorName ?? null) : null;
}

function failureOf(e: unknown): { reason: CairnReadFailure; detail: string } {
  const name = revertName(e);
  if (name === "Paused") return { reason: "paused", detail: "the feed is paused by its owner Safe" };
  if (name === "Stale") return { reason: "stale", detail: "the last round is older than the feed's staleAfter" };
  if (name === "NoData") return { reason: "no-data", detail: "the feed has no round yet" };
  if (name === "NotSubscribed") return { reason: "not-subscribed", detail: "this feed needs a subscription for this reader" };
  const msg = e instanceof Error ? e.message.split("\n")[0] ?? "" : String(e);
  return { reason: "unreadable", detail: msg.replace(/https?:\/\/\S+/g, "<rpc>") };
}

/** Reads a feed's market state (stock feeds; never reverts). */
export async function readMarketState(client: PublicClient, feed: CairnFeed): Promise<CairnMarketState> {
  const [status, open, halted, stale, updatedAt] = await client.readContract({ address: feed.address, abi: CAIRN_FEED_V2_ABI, functionName: "marketState" });
  return { status: cairnMarketStatusName(status), open, halted, stale, updatedAt: Number(updatedAt) };
}

/** The price to use in anything that moves money. Never throws on a feed problem: `ok: false` says why. */
export async function readFeed(options: ReadFeedOptions): Promise<CairnFeedRead> {
  const chainId = options.chainId ?? 99901;
  requireCairnDeployment(chainId);
  const feed = asFeed(options.feed, chainId);
  const fail = (reason: CairnReadFailure, detail: string): CairnFeedRead => ({ ok: false, feed, reason, detail });
  let round: readonly [bigint, bigint, bigint, bigint, bigint];
  let market: CairnMarketState | undefined;
  try {
    const [r, m] = await Promise.all([
      options.client.readContract({ address: feed.address, abi: CAIRN_FEED_ABI, functionName: "latestRoundData" }),
      feed.marketHours ? readMarketState(options.client, feed) : Promise.resolve(undefined),
    ]);
    round = r;
    market = m;
  } catch (e) {
    const f = failureOf(e);
    return fail(f.reason, f.detail);
  }
  const [roundId, answer, , updatedAtRaw] = round;
  if (roundId === 0n || answer <= 0n) return fail("bad-answer", `round ${roundId.toString()} answered ${answer.toString()}`);
  const updatedAt = Number(updatedAtRaw);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const ageSeconds = Math.max(0, now - updatedAt);
  if (ageSeconds > feed.staleAfter) return fail("stale", `last round ${ageSeconds} s old, staleAfter ${feed.staleAfter} s`);
  if (options.requireOpen === true && feed.marketHours && market?.open !== true) {
    return fail("market-closed", `US market session: ${market?.status ?? "unknown"}`);
  }
  return {
    ok: true,
    feed,
    roundId,
    answer,
    price: formatUnits(answer, feed.decimals),
    updatedAt,
    ageSeconds,
    ...(market === undefined ? {} : { market }),
  };
}

/** Like readFeed, but throws on `ok: false`. */
export async function requireFeedPrice(options: ReadFeedOptions): Promise<Extract<CairnFeedRead, { ok: true }>> {
  const r = await readFeed(options);
  if (!r.ok) throw new Error(`Cairn ${r.feed.pair}: ${r.reason} (${r.detail})`);
  return r;
}

export interface CairnFlaggedRead {
  readonly feed: CairnFeed;
  readonly roundId: bigint;
  readonly answer: bigint;
  readonly price: string | null;
  readonly updatedAt: number;
  readonly marketStatus: CairnMarketStatus;
  readonly stale: boolean;
  readonly paused: boolean;
}

/** DISPLAY ONLY: the latest round with flags instead of reverts. Throws only when the chain cannot be read. */
export async function readFeedFlagged(options: Omit<ReadFeedOptions, "requireOpen" | "now">): Promise<CairnFlaggedRead> {
  const chainId = options.chainId ?? 99901;
  const feed = asFeed(options.feed, chainId);
  const [roundId, answer, updatedAt, status, stale, paused] = await options.client.readContract({ address: feed.address, abi: CAIRN_FEED_ABI, functionName: "readFlagged" });
  return {
    feed,
    roundId,
    answer,
    price: roundId === 0n || answer <= 0n ? null : formatUnits(answer, feed.decimals),
    updatedAt: Number(updatedAt),
    marketStatus: cairnMarketStatusName(status),
    stale,
    paused,
  };
}

/** The fee (wei of the chain's native coin, HYPE on Elysium) for one pulled update of `feed`; 0 for push feeds. */
export async function readUpdateFee(options: { readonly client: PublicClient; readonly feed: CairnFeed | string | Address; readonly chainId?: number }): Promise<bigint> {
  const chainId = options.chainId ?? 99901;
  const d = requireCairnDeployment(chainId);
  const address = typeof options.feed === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.feed) ? (options.feed as Address) : asFeed(options.feed, chainId).address;
  return options.client.readContract({ address: d.access, abi: CAIRN_ACCESS_ABI, functionName: "updateFee", args: [address] });
}

export interface CairnAccessPrices {
  readonly feedToken: bigint;
  readonly allToken: bigint;
  readonly feedNative: bigint;
  readonly allNative: bigint;
  /** Wei per pulled update (pull feeds only). */
  readonly updateFee: bigint;
  readonly graceSeconds: number;
}

/** The live prices of GullyOracleAccess (reads are free; subscriptions 0 on Elysium today). */
export async function readAccessPrices(options: { readonly client: PublicClient; readonly chainId?: number }): Promise<CairnAccessPrices> {
  const d = requireCairnDeployment(options.chainId ?? 99901);
  const [feedToken, allToken, feedNative, allNative, updateFee, grace] = await options.client.readContract({ address: d.access, abi: CAIRN_ACCESS_ABI, functionName: "prices" });
  return { feedToken, allToken, feedNative, allNative, updateFee, graceSeconds: Number(grace) };
}
