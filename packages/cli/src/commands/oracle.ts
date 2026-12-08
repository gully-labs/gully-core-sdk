// SPDX-License-Identifier: MIT
/**
 * `gullycore oracle feeds|read|pool`: prices read from the chain. Read only: nothing here signs.
 *
 *   feeds          the Cairn price feeds (Kinetiq Elysium 99901, mainnet), from the SDK's address book.
 *   read <feed>    one Cairn feed: the price in dollars, how old it is, its round, and for a stock feed whether
 *                  the market is open and the "perp-implied" label. FAIL CLOSED: a paused, empty or stale feed
 *                  is reported as that (exit 1), never as a price.
 *   pool <poolId>  a Gully Core pool's average price from its price oracle hook, beside the live price.
 *
 * Cairn is in beta, not audited, and its signers are run by Gully Labs: every Cairn output says so.
 */

import { CAIRN_CHAIN_IDS, PERP_IMPLIED_LABEL, cairnDeployment, findFeed, listFeeds, readFeed, readFeedFlagged, type CairnFeed, type CairnFlaggedRead } from "@gullylabs/core-sdk/cairn";
import { readOracleHook, readVaultTwap } from "@gullylabs/core-sdk/vaults";
import type { PublicClient } from "viem";

import { API_FLAGS, apiBase } from "../lib/api.js";
import { parseIntStrict } from "../lib/amounts.js";
import { ui } from "../lib/brand.js";
import { CHAIN_FLAGS, assertLiveChain, chainName, requireDeployment, resolveChain, type ChainContext } from "../lib/chain.js";
import { helpText, parseCommand, type CommandSpec, type ParsedCommand } from "../lib/command.js";
import { assertPoolId, findPool, readPoolState } from "../lib/pools.js";
import { resolveToken } from "../lib/tokens.js";
import { getString } from "../util/args.js";
import { EXIT, UsageError, UserError } from "../util/log.js";

/** Said on every Cairn output, and carried in its JSON as `notice`. */
export const CAIRN_LINE = "Cairn is in beta and not audited. Signers are run by Gully Labs.";

const CAIRN_CHAIN = CAIRN_CHAIN_IDS[0] as number;
const ZERO_HOOK = "0x0000000000000000000000000000000000000000";
const MAX_WINDOW = 86_400;

export const ORACLE_FEEDS_SPEC: CommandSpec = {
  name: "oracle feeds",
  summary: "the Cairn price feeds on Kinetiq Elysium; --live reads each one",
  usage: "gullycore oracle feeds [--kind crypto|stock] [--live] [--chain 99901]",
  flags: {
    ...CHAIN_FLAGS,
    kind: { kind: "string", describe: "only crypto feeds, or only stock feeds", placeholder: "<crypto|stock>" },
    live: { kind: "boolean", describe: "read each feed's latest round from the chain" },
  },
  examples: ["gullycore oracle feeds", "gullycore oracle feeds --kind stock --live --json"],
};

export const ORACLE_READ_SPEC: CommandSpec = {
  name: "oracle read",
  summary: "one Cairn feed: price in dollars, age, round, market state; a stale or paused feed is an error",
  usage: "gullycore oracle read <feed> [--chain 99901]",
  flags: { ...CHAIN_FLAGS },
  examples: ["gullycore oracle read eth-usd", "gullycore oracle read NVDA --json"],
};

export const ORACLE_POOL_SPEC: CommandSpec = {
  name: "oracle pool",
  summary: "a pool's average price from its price oracle hook, beside the live price",
  usage: "gullycore oracle pool <poolId> [--window <seconds>] --chain <chain>",
  bytes32Positional: true,
  flags: { ...CHAIN_FLAGS, ...API_FLAGS, window: { kind: "string", describe: "the averaging window, seconds (the oracle's minimum to 86400)", placeholder: "<seconds>", defaultLabel: "1800" } },
  examples: ["gullycore oracle pool 0x… --chain gully-testnet", "gullycore oracle pool 0x… --window 3600 --chain gully-testnet --json"],
};

export const ORACLE_SPECS = [ORACLE_FEEDS_SPEC, ORACLE_READ_SPEC, ORACLE_POOL_SPEC];

/** "45 s", "12 min", "3.5 h", "2 days". */
export function ageText(seconds: number): string {
  if (seconds < 90) return `${seconds} s`;
  if (seconds < 5_400) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${Number((seconds / 3_600).toFixed(1))} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

/** A feed's decimal answer as dollars: two places from a dollar up, four significant digits below. */
export function feedUsd(price: string): string {
  const n = Number(price);
  if (!Number.isFinite(n)) return `$${price}`;
  if (n !== 0 && Math.abs(n) < 1) return `$${Number(n.toPrecision(4)).toString()}`;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A ratio for a screen: six significant digits, never an exponent for an everyday size. */
export function ratioText(x: number): string {
  if (!Number.isFinite(x) || x <= 0) return "not known";
  if (x >= 1e-9 && x < 1e15) return Number(x.toPrecision(6)).toLocaleString("en-US", { maximumSignificantDigits: 6, useGrouping: false });
  return x.toExponential(4);
}

/** Cairn's chain. Not the config's default network: Cairn is on one chain, so that is the default here. */
function cairnChain(cmd: ParsedCommand): ChainContext {
  const named = getString(cmd.args, "chain") ?? getString(cmd.args, "network") ?? String(CAIRN_CHAIN);
  const ctx = resolveChain({ chain: named, rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  if (cairnDeployment(ctx.chainId) === undefined) {
    throw new UserError(`Cairn feeds are not on ${ctx.name}`, `Cairn runs on ${chainName(CAIRN_CHAIN)} (${CAIRN_CHAIN}) only`, EXIT.NO_DEPLOYMENT);
  }
  return ctx;
}

const feedJson = (f: CairnFeed): Record<string, unknown> => ({ id: f.id, pair: f.pair, kind: f.kind, ticker: f.ticker, address: f.address, decimals: f.decimals, label: f.label, heartbeatSeconds: f.heartbeat, staleAfterSeconds: f.staleAfter });

function noticeLines(out: { line(t?: string): void }, perp: boolean): void {
  out.line("");
  if (perp) out.line(ui.muted(PERP_IMPLIED_LABEL));
  out.line(CAIRN_LINE);
}

export async function runOracleFeeds(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, ORACLE_FEEDS_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(ORACLE_FEEDS_SPEC));
    return 0;
  }
  const ctx = cairnChain(cmd);
  const kindFlag = cmd.str("kind");
  if (kindFlag !== undefined && kindFlag !== "crypto" && kindFlag !== "stock") throw new UsageError("--kind must be crypto or stock");
  const feeds = listFeeds({ chainId: ctx.chainId, ...(kindFlag === undefined ? {} : { kind: kindFlag === "stock" ? ("stock-perp" as const) : ("crypto" as const) }) });
  const live = cmd.bool("live");
  const now = Math.floor(Date.now() / 1000);
  const reads = new Map<string, CairnFlaggedRead | null>();
  if (live) {
    await assertLiveChain(ctx);
    /* One at a time: the chain's public node refuses bursts. A feed that cannot be read says so; it is never skipped silently. */
    for (const f of feeds) {
      try {
        reads.set(f.id, await readFeedFlagged({ client: ctx.client as PublicClient, feed: f, chainId: ctx.chainId }));
      } catch {
        reads.set(f.id, null);
      }
    }
  }
  const stateOf = (r: CairnFlaggedRead | null | undefined): string | null => (r === undefined ? null : r === null ? "unreadable" : r.paused ? "paused" : r.stale ? "stale" : r.price === null ? "no-data" : "fresh");
  out.line(ui.bold(`${feeds.length} Cairn feed${feeds.length === 1 ? "" : "s"} on ${ctx.name}`));
  for (const f of feeds) {
    const r = reads.get(f.id);
    const state = stateOf(r);
    const price = state === "fresh" && r ? `${feedUsd(r.price as string)}  ${ageText(Math.max(0, now - r.updatedAt))} old` : state === null ? "" : state === "unreadable" ? "could not be read" : state === "no-data" ? "no round yet" : state;
    out.line(`  ${f.id.padEnd(28)} ${f.pair}${f.label !== null && !f.pair.includes(f.label) ? ` (${f.label})` : ""}${price === "" ? "" : `  ${price}`}`);
    out.line(`    ${ui.muted(f.address)}`);
  }
  if (!live) out.line(ui.muted("gullycore oracle read <feed> reads one; --live reads them all."));
  noticeLines(out, feeds.some((f) => f.label !== null));
  out.result("oracle feeds", {
    chainId: ctx.chainId,
    result: {
      chain: ctx.name,
      live,
      feeds: feeds.map((f) => {
        const r = reads.get(f.id);
        const state = stateOf(r);
        return {
          ...feedJson(f),
          ...(live ? { state, priceUsd: state === "fresh" && r ? r.price : null, roundId: r ? r.roundId : null, updatedAt: r ? r.updatedAt : null, ageSeconds: r ? Math.max(0, now - r.updatedAt) : null, marketStatus: r && f.marketHours ? r.marketStatus : null } : {}),
        };
      }),
      notice: CAIRN_LINE,
    },
  });
  return 0;
}

const FAILURE_WORDS: Readonly<Record<string, string>> = {
  paused: "is paused, so it gives no price",
  stale: "is stale: its last update is older than the feed allows, so it gives no price",
  "no-data": "has no round yet, so it gives no price",
  "not-subscribed": "needs a subscription for this reader",
  "bad-answer": "answered a value that is not a price",
  "market-closed": "is outside the regular market session",
  unreadable: "could not be read",
};

export async function runOracleRead(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, ORACLE_READ_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(ORACLE_READ_SPEC));
    return 0;
  }
  const query = cmd.args.positionals[0];
  if (query === undefined || query.trim() === "") throw new UsageError("name a feed: gullycore oracle read <feed>", "an id like eth-usd, a stock ticker like NVDA, or the feed's address; gullycore oracle feeds lists them");
  const ctx = cairnChain(cmd);
  const feed = findFeed(query, ctx.chainId);
  if (feed === undefined) throw new UserError(`no Cairn feed "${query}" on ${ctx.name}`, "gullycore oracle feeds lists them");
  await assertLiveChain(ctx);
  const client = ctx.client as PublicClient;
  const r = await readFeed({ client, feed, chainId: ctx.chainId });
  if (!r.ok) {
    /* The display read never reverts: it can say why the fail-closed read refused. It is never used as a price. */
    let reason: string = r.reason;
    let last = "";
    try {
      const flagged = await readFeedFlagged({ client, feed, chainId: ctx.chainId });
      if (r.reason === "unreadable") reason = flagged.paused ? "paused" : flagged.stale ? "stale" : flagged.price === null ? "no-data" : "unreadable";
      if (flagged.updatedAt > 0) last = `its last round is ${ageText(Math.max(0, Math.floor(Date.now() / 1000) - flagged.updatedAt))} old; `;
    } catch {
      /* the first read's reason stands */
    }
    const network = reason === "unreadable";
    throw new UserError(`${feed.pair} ${FAILURE_WORDS[reason] ?? "gave no price"}`, `${last}${network ? "check --rpc, or try again. " : ""}${CAIRN_LINE}`, network ? EXIT.NETWORK : EXIT.ERROR);
  }
  const perp = feed.label !== null;
  out.line(ui.bold(`${feed.pair}${perp && !feed.pair.includes("perp-implied") ? " (perp-implied)" : ""}`));
  out.rows([
    ["Price", feedUsd(r.price)],
    ["Updated", `${ageText(r.ageSeconds)} ago`],
    ["Round", r.roundId.toString()],
    ...(r.market !== undefined ? ([["Market", r.market.open ? "open" : `closed (${r.market.status})`]] as const) : []),
    ...(perp ? ([["Kind", "perp-implied, not the stock's exchange price"]] as const) : []),
    ["Feed", feed.address],
  ]);
  if (r.market !== undefined && !r.market.open) out.line("The stock market is closed right now, so this price can sit further from the exchange price.");
  noticeLines(out, perp);
  out.result("oracle read", {
    chainId: ctx.chainId,
    result: {
      feed: feedJson(feed),
      priceUsd: r.price,
      answer: r.answer,
      roundId: r.roundId,
      updatedAt: r.updatedAt,
      ageSeconds: r.ageSeconds,
      market: r.market === undefined ? null : { open: r.market.open, status: r.market.status, halted: r.market.halted },
      perpImplied: perp,
      perpImpliedNote: perp ? PERP_IMPLIED_LABEL : null,
      notice: CAIRN_LINE,
    },
  });
  return 0;
}

const LN_TICK = Math.log(1.0001);

export async function runOraclePool(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, ORACLE_POOL_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(ORACLE_POOL_SPEC));
    return 0;
  }
  const idText = cmd.args.positionals[0];
  if (idText === undefined) throw new UsageError("name a pool: gullycore oracle pool <poolId> --chain <chain>", "gullycore vault pools lists the pools that carry a price oracle");
  const poolId = assertPoolId(idText);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  requireDeployment(ctx);
  await assertLiveChain(ctx);
  const pool = await findPool(ctx, apiBase(cmd.str("api")), poolId);
  const none = (): UserError => new UserError(`This pool has no price oracle on ${ctx.name}`, "only a price-range pool made with Gully Core's price oracle hook keeps an average price; gullycore vault pools lists them", EXIT.NO_DEPLOYMENT);
  if (pool.kind !== "CL" || pool.key.hooks.toLowerCase() === ZERO_HOOK) throw none();
  const client = ctx.client as PublicClient;
  const hook = await readOracleHook(client, pool.key.hooks);
  if (hook === null) throw none();
  const window = parseIntStrict(cmd.str("window") ?? String(Math.max(1_800, hook.minWindow)), "--window", hook.minWindow, MAX_WINDOW);
  const twap = await readVaultTwap(client, pool.key, window);
  if (!twap.ok) {
    throw new UserError(`the pool's price oracle cannot give an average over ${ageText(window)} yet`, `it needs more price history; try a shorter --window (at least ${hook.minWindow} s), or try again later`);
  }
  const state = await readPoolState(ctx, pool);
  if (state.kind !== "CL") throw none();
  const [t0, t1] = await Promise.all([resolveToken(ctx, pool.key.currency0, "currency0"), resolveToken(ctx, pool.key.currency1, "currency1")]);
  const scale = 10 ** (t0.decimals - t1.decimals);
  const averagePrice = Math.exp(twap.tick * LN_TICK) * scale;
  const s = Number(state.sqrtPriceX96) / 2 ** 96;
  const livePrice = s * s * scale;
  const gapPercent = averagePrice > 0 ? (livePrice / averagePrice - 1) * 100 : null;
  const gapWords = gapPercent === null ? "not known" : Math.abs(gapPercent) < 0.005 ? "level with the average" : `${Number(Math.abs(gapPercent).toFixed(2))}% ${gapPercent > 0 ? "above" : "below"} the average`;
  const unit = `${t1.symbol} per ${t0.symbol}`;
  out.line(ui.bold(`${t0.symbol}/${t1.symbol} price oracle`));
  out.rows([
    ["Pool id", pool.poolId],
    [`Average over ${ageText(window)}`, `${ratioText(averagePrice)} ${unit}`],
    ["Live price", `${ratioText(livePrice)} ${unit}`],
    ["Live price is", gapWords],
    ["Last oracle write", `${ageText(twap.lastWriteAge)} ago`],
    ["Ticks", `average ${twap.tick}, live ${state.tick}`],
    ["Oracle hook", hook.hook],
  ]);
  out.result("oracle pool", {
    chainId: ctx.chainId,
    result: {
      poolId: pool.poolId,
      hook: hook.hook,
      windowSeconds: window,
      minWindowSeconds: hook.minWindow,
      token0: { address: t0.address, symbol: t0.symbol, decimals: t0.decimals },
      token1: { address: t1.address, symbol: t1.symbol, decimals: t1.decimals },
      priceUnit: unit,
      averageTick: twap.tick,
      averagePrice: ratioText(averagePrice),
      liveTick: state.tick,
      livePrice: ratioText(livePrice),
      gapPercent: gapPercent === null ? null : Number(gapPercent.toFixed(4)),
      gapTicks: state.tick - twap.tick,
      lastWriteAgeSeconds: twap.lastWriteAge,
    },
  });
  return 0;
}

const ORACLE_SUBCOMMANDS = "gullycore oracle feeds | read <feed> | pool <poolId>";

export async function runOracle(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "feeds" || sub === "list") return runOracleFeeds(rest);
  if (sub === "read") return runOracleRead(rest);
  if (sub === "pool") return runOraclePool(rest);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    const cmd = parseCommand([], { name: "oracle", summary: "", usage: "", flags: {} });
    cmd.out.line(ORACLE_SPECS.map(helpText).join("\n\n"));
    return sub === undefined ? EXIT.USAGE : 0;
  }
  throw new UsageError(`unknown oracle command "${sub}"`, ORACLE_SUBCOMMANDS);
}
