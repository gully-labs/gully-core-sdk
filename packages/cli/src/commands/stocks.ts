// SPDX-License-Identifier: MIT
/**
 * `gullycore stocks list|quote|venues|swap`: the Gully Core stock router.
 *
 * The Gully Core API compares every venue that holds a tokenised stock and judges the result against a fair
 * price (a price feed for a listed stock, the demo's own reference for a test network's demo share). These
 * commands show that: the price per share, what you would get, the fair price, how far apart they are, the
 * check's verdict, the fee and the venues.
 *
 * QUOTE ONLY ON EVERY MAINNET. `stocks swap` builds a transaction on Gully Chain Testnet (485590) and nowhere
 * else: on any other chain it refuses HERE, before one request is made, whatever the API would answer. The API
 * refuses a mainnet too (403 STOCK_TRADING_OFF); this file does not rely on that.
 *
 * On the test network nothing from the API is signed on trust. The target must be a Gully Core router from the
 * SDK's address book, the sender, recipient and token must be the ones asked for, the amount paid must match
 * the dollars asked for, and the bytes are decoded by the SDK's own checker (`verifySwapCalldata`) before the
 * simulation and the review. Approvals are built locally for the exact amount, as in `gullycore swap`.
 */

import { stockFeedsForTicker } from "@gullylabs/core-sdk";
import { GullyCoreRouterError, UnverifiedSwapCalldata, approvalsOf, swapKindFromCalldata, verifySwapCalldata } from "@gullylabs/core-sdk/router";
import { UNIVERSAL_ROUTER_ABI } from "@gullylabs/core-sdk/trading";
import { erc20Abi, getAddress, isAddress, isAddressEqual, zeroAddress, type Abi, type Address, type Hex } from "viem";

import { API_FLAGS, apiBase, routerFailure } from "../lib/api.js";
import { PERMIT2_ABI } from "../lib/approvals.js";
import { bpsPercent, formatUnitsTrim } from "../lib/amounts.js";
import { ui } from "../lib/brand.js";
import { CHAIN_FLAGS, assertLiveChain, chainName, requireDeployment, resolveChain, type ChainContext } from "../lib/chain.js";
import { helpText, parseCommand, requireFlag, type CommandSpec } from "../lib/command.js";
import { loadConfig } from "../lib/config.js";
import { assertMayWrite, flowExit, runFlow, type FlowTx } from "../lib/flow.js";
import type { Output } from "../lib/output.js";
import { canPrompt } from "../lib/prompt.js";
import { SLIPPAGE_FLAGS, assertMinOut, slippageBps } from "../lib/slippage.js";
import { balanceOf, nativeToken, type ResolvedToken } from "../lib/tokens.js";
import { SIGNER_FLAGS, canSend, resolveSigner, signModeOf } from "../lib/tx.js";
import { EXIT, UsageError, UserError } from "../util/log.js";
import { approvalsFrom } from "./swap.js";

/** The chains the stock router quotes on. */
export const STOCK_QUOTE_CHAINS: readonly number[] = [4663, 8453, 56, 485590];
/** The one chain a stock swap may be built on: Gully Chain Testnet. Never a mainnet. */
export const STOCK_TRADE_CHAIN = 485590;
/** The API's own ceiling on a stock trade's slippage. */
const STOCK_MAX_SLIPPAGE_BPS = 1_000;
const STOCK_MAX_USD = 1_000_000;

/** Carried by every stock output, and in its JSON as `notice`. */
export const STOCK_NOTICE = "Tokenised stock quotes are information, not advice.";

const TOKEN_FLAG = { token: { kind: "string", describe: "the stock token: its symbol or ticker from gullycore stocks list, or its address", placeholder: "<symbol|address>" } } as const;
const USD_FLAG = { "amount-usd": { kind: "string", describe: "the size of the trade, in US dollars", placeholder: "<n>" } } as const;
const SIDE_FLAG = { side: { kind: "string", describe: "buy or sell", placeholder: "<buy|sell>", defaultLabel: "buy" } } as const;

export const STOCKS_LIST_SPEC: CommandSpec = {
  name: "stocks list",
  summary: "the tokenised stocks the stock router knows on a chain",
  usage: "gullycore stocks list --chain <chain>",
  flags: { ...CHAIN_FLAGS, ...API_FLAGS },
  examples: ["gullycore stocks list --chain robinhood", "gullycore stocks list --chain base --json"],
};

export const STOCKS_QUOTE_SPEC: CommandSpec = {
  name: "stocks quote",
  summary: "price a stock trade in dollars: price per share, fair price, the gap, the check, fee, venues",
  usage: "gullycore stocks quote --token <symbol|address> --side buy|sell --amount-usd <n> --chain <chain>",
  flags: { ...CHAIN_FLAGS, ...API_FLAGS, ...TOKEN_FLAG, ...SIDE_FLAG, ...USD_FLAG, ...SLIPPAGE_FLAGS },
  examples: ["gullycore stocks quote --token AAPL --side buy --amount-usd 100 --chain robinhood", "gullycore stocks quote --token dLUMA --side sell --amount-usd 25 --chain gully-testnet --json"],
};

export const STOCKS_VENUES_SPEC: CommandSpec = {
  name: "stocks venues",
  summary: "the best venue for each stock on a chain right now, buy side",
  usage: "gullycore stocks venues --chain <chain> [--token <symbol|address>] [--amount-usd <n>]",
  flags: { ...CHAIN_FLAGS, ...API_FLAGS, ...TOKEN_FLAG, "amount-usd": { ...USD_FLAG["amount-usd"], defaultLabel: "100" } },
  examples: ["gullycore stocks venues --chain base", "gullycore stocks venues --chain robinhood --token AAPL --amount-usd 500"],
};

export const STOCKS_SWAP_SPEC: CommandSpec = {
  name: "stocks swap",
  summary: "trade a demo stock on Gully Chain Testnet; quote only on every other chain",
  usage: "gullycore stocks swap --token <symbol|address> --side buy|sell --amount-usd <n> --chain gully-testnet [signing]",
  flags: {
    ...CHAIN_FLAGS,
    ...SIGNER_FLAGS,
    ...API_FLAGS,
    ...TOKEN_FLAG,
    ...SIDE_FLAG,
    ...USD_FLAG,
    ...SLIPPAGE_FLAGS,
    recipient: { kind: "string", describe: "who receives the output (default: the sender)", placeholder: "<address>" },
  },
  examples: ["gullycore stocks swap --token dLUMA --side buy --amount-usd 5 --chain gully-testnet --dry-run --from 0x…"],
};

export const STOCKS_SPECS = [STOCKS_LIST_SPEC, STOCKS_QUOTE_SPEC, STOCKS_VENUES_SPEC, STOCKS_SWAP_SPEC];

/* ------------------------------------------------------------------ the API --- */

type Obj = Record<string, any>;

/**
 * One request to the stock routes. They answer the document itself (no `data` envelope); an envelope is
 * accepted too. A failure is a `GullyCoreRouterError` carrying the API's code, so the router's own approval
 * parser and failure mapping apply.
 */
async function stockApi(base: string, method: "GET" | "POST", path: string, body?: unknown, env: Record<string, string | undefined> = process.env): Promise<Obj> {
  const u = new URL(base);
  if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new UserError("the API origin must be https (http only for localhost)");
  const key = env["GULLYCORE_API_KEY"];
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(key !== undefined && key !== "" ? { "X-API-Key": key } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new GullyCoreRouterError("TRANSPORT", `the Gully Core API could not be reached: ${(err as Error).message}`, null);
  }
  let json: Obj;
  try {
    json = (await res.json()) as Obj;
  } catch {
    throw new GullyCoreRouterError("TRANSPORT", `the Gully Core API answered ${res.status} with something that is not JSON`, res.status);
  }
  if (!res.ok) {
    const e = (json?.["error"] ?? {}) as Obj;
    throw new GullyCoreRouterError(String(e["code"] ?? "INTERNAL"), String(e["message"] ?? `HTTP ${res.status}`), res.status, e["details"]);
  }
  if (typeof json !== "object" || json === null) throw new GullyCoreRouterError("UNTRUSTED_RESPONSE", "the stock router's answer is not an object", res.status);
  const inner = json["data"];
  return typeof inner === "object" && inner !== null && !Array.isArray(inner) ? (inner as Obj) : json;
}

export function stockChainsText(): string {
  return STOCK_QUOTE_CHAINS.map((id) => `${chainName(id)} (${id})`).join(", ");
}

function notServed(ctx: Pick<ChainContext, "name">): UserError {
  return new UserError(`The stock router does not serve this chain yet (${ctx.name})`, `it quotes on: ${stockChainsText()}`, EXIT.NO_DEPLOYMENT);
}

/** A stock route failure in plain words with the right exit code. Anything else goes the router's way. */
function stockFailure(err: unknown, ctx: ChainContext, token?: string): unknown {
  if (!(err instanceof GullyCoreRouterError)) return err;
  const code = String(err.code);
  switch (code) {
    case "UNSUPPORTED_CHAIN":
      return notServed(ctx);
    case "NOT_FOUND":
      /* A stock path the API does not have at all: an older API, or a chain it was not configured for. */
      return notServed(ctx);
    case "NOT_A_STOCK":
      return new UserError(`${token ?? "that token"} is not a stock the router knows on ${ctx.name}`, `gullycore stocks list --chain ${ctx.chainId} shows the ones it knows`);
    case "EXCLUDED":
      return new UserError(`this stock token cannot be routed: ${err.message}`, "a token whose balance changes by itself is left out on purpose", EXIT.REFUSED);
    case "MARKET_CLOSED":
      return new UserError(`The market is closed. ${err.message}`, "quotes for this stock open with its next session", EXIT.REFUSED);
    case "GUARD_REFUSED":
      return new UserError(`The fair price check refused this trade. ${err.message}`, "nothing was built or signed; try again when the price is closer to the fair price", EXIT.REFUSED);
    case "STOCK_TRADING_OFF":
      return new UserError(`Stock trading is quote only on ${ctx.name}. Use gullycore stocks quote.`, "nothing was built or signed", EXIT.REFUSED);
    case "NO_ROUTE":
      return new UserError(`no venue can fill this stock trade on ${ctx.name} at this size`, "try a smaller --amount-usd; gullycore stocks venues shows who holds it");
    case "LEG_UNREADABLE":
    case "DEPENDENCY_UNAVAILABLE":
    case "TIMEOUT":
      return new UserError(`the stock router could not read a price it needs: ${err.message}`, "try again shortly", EXIT.NETWORK);
    case "VALIDATION_FAILED":
    case "BAD_REQUEST":
      return new UsageError(`the stock router did not accept the request: ${err.message}`);
    case "RATE_LIMITED":
      return new UserError("too many stock quotes just now", "wait a little and try again; GULLYCORE_API_KEY raises the limit");
    default:
      return routerFailure(err);
  }
}

/* ------------------------------------------------------------- small readers --- */

const untrusted = (what: string): UserError => new UserError(`the stock router's answer could not be checked: ${what}`, "nothing was signed", EXIT.REFUSED);

function big(v: unknown, what: string): bigint {
  if (typeof v !== "string" || !/^[0-9]{1,78}$/.test(v)) throw untrusted(`${what} is not a whole number`);
  return BigInt(v);
}

function addr(v: unknown, what: string): Address {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw untrusted(`${what} is not an address`);
  return getAddress(v);
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Dollars for a screen: "$1,234.50", "$0.004321". Null says so. */
export function usdText(v: number | null): string {
  if (v === null) return "not known";
  const abs = Math.abs(v);
  if (abs !== 0 && abs < 1) return `$${Number(v.toPrecision(4)).toString()}`;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A gap against the fair price in words: 14 -> "0.14% above the fair price". */
export function gapText(bps: number | null): string {
  if (bps === null) return "not known (no fair price)";
  const pct = `${Number((Math.abs(bps) / 100).toFixed(2)).toString()}%`;
  if (Math.abs(bps) < 0.5) return "level with the fair price";
  return `${pct} ${bps > 0 ? "above" : "below"} the fair price`;
}

const VERDICT_WORDS: Readonly<Record<string, string>> = { ok: "Passed", warn: "Warning", refuse: "Refused" };

function parseUsd(raw: string, flag = "--amount-usd"): number {
  const t = raw.trim().replace(/^\$/, "").replace(/[,_]/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) throw new UsageError(`${flag} must be a dollar amount like 100 or 25.50`);
  const n = Number(t);
  if (!(n > 0)) throw new UsageError(`${flag} must be above zero`);
  if (n > STOCK_MAX_USD) throw new UsageError(`${flag} is above the stock router's limit of $1,000,000`);
  return n;
}

function parseSide(raw: string | undefined): "buy" | "sell" {
  const s = (raw ?? "buy").trim().toLowerCase();
  if (s !== "buy" && s !== "sell") throw new UsageError("--side must be buy or sell");
  return s;
}

interface Listed {
  readonly address: Address;
  readonly symbol: string;
  readonly ticker: string;
  readonly decimals: number;
  readonly issuer: string;
  readonly demo: boolean;
  readonly excluded: string | null;
}

function listedOf(raw: unknown): Listed[] {
  if (!Array.isArray(raw)) return [];
  const out: Listed[] = [];
  for (const t of raw as Obj[]) {
    if (typeof t?.["address"] !== "string" || !isAddress(t["address"], { strict: false })) continue;
    out.push({
      address: getAddress(t["address"]),
      symbol: String(t["symbol"] ?? ""),
      ticker: String(t["ticker"] ?? t["symbol"] ?? ""),
      decimals: Number(t["decimals"] ?? 18),
      issuer: String(t["issuer"] ?? ""),
      demo: t["demo"] === true,
      excluded: text(t["excluded"]),
    });
  }
  return out;
}

async function readList(api: string, ctx: ChainContext): Promise<{ trading: boolean; mainnet: boolean | null; tokens: Listed[] }> {
  let d: Obj;
  try {
    d = await stockApi(api, "GET", `/v1/chains/${ctx.chainId}/stocks`);
  } catch (err) {
    throw stockFailure(err, ctx);
  }
  return { trading: d["trading"] === true, mainnet: typeof d["mainnet"] === "boolean" ? d["mainnet"] : null, tokens: listedOf(d["tokens"]) };
}

/** `--token` as an address: itself, or the one stock on the chain with that symbol (else that ticker). */
async function resolveStock(api: string, ctx: ChainContext, raw: string): Promise<{ address: Address; label: string }> {
  const t = raw.trim();
  if (isAddress(t, { strict: false })) return { address: getAddress(t), label: getAddress(t) };
  const { tokens } = await readList(api, ctx);
  const q = t.toLowerCase();
  const bySymbol = tokens.filter((x) => x.symbol.toLowerCase() === q);
  const hits = bySymbol.length > 0 ? bySymbol : tokens.filter((x) => x.ticker.toLowerCase() === q);
  if (hits.length === 1) return { address: (hits[0] as Listed).address, label: (hits[0] as Listed).symbol };
  if (hits.length === 0) throw new UserError(`"${t}" is not a stock the router knows on ${ctx.name}`, `gullycore stocks list --chain ${ctx.chainId} shows the ones it knows`);
  throw new UserError(`"${t}" matches ${hits.length} stock tokens on ${ctx.name}`, `name one by its symbol or address: ${hits.map((h) => `${h.symbol} ${h.address}`).join(", ")}`);
}

/** The chain, checked to be one the stock router quotes on. A `--deployment` override is the user's own API. */
function stockChain(cmd: { str(name: string): string | undefined }): ChainContext {
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  if (!STOCK_QUOTE_CHAINS.includes(ctx.chainId) && ctx.overrideSource === null) throw notServed(ctx);
  return ctx;
}

/* ---------------------------------------------------------------- the quote --- */

interface Quote {
  readonly raw: Obj;
  readonly token: { address: Address; symbol: string; ticker: string; decimals: number; issuer: string; demo: boolean };
  readonly side: "buy" | "sell";
  readonly amountUsd: number;
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly minAmountOut: bigint;
  readonly slippageBps: number;
  readonly expiresAt: number | null;
  readonly priceUsd: number | null;
  readonly fairUsd: number | null;
  readonly fairSource: string | null;
  readonly fairBasis: string | null;
  readonly gapBps: number | null;
  readonly guard: { verdict: string; code: string | null; text: string };
  readonly fee: { bps: number; usd: number | null; gullyCore: boolean; readFrom: string | null; rule: string | null };
  readonly venue: { id: string; name: string };
  readonly routeKind: string;
  readonly market: { state: string; session: string | null };
  /** The currency the stock trades against here (ETH, a dollar coin), with its dollars. */
  readonly leg: { token: Address; symbol: string; decimals: number; usd: number | null };
  readonly venues: readonly { id: string; name: string; gullyCore: boolean; feeBps: number | null; priceUsd: number | null; gapBps: number | null; best: boolean }[];
  readonly trading: boolean | null;
}

function parseQuote(d: Obj): Quote {
  const t = (d["token"] ?? {}) as Obj;
  const fair = (d["fair"] ?? {}) as Obj;
  const guard = (d["guard"] ?? {}) as Obj;
  const fee = (d["fee"] ?? {}) as Obj;
  const route = (d["route"] ?? {}) as Obj;
  const market = (d["market"] ?? {}) as Obj;
  const leg = (d["quotedWith"] ?? {}) as Obj;
  const side = d["side"] === "sell" ? "sell" : "buy";
  return {
    raw: d,
    token: { address: addr(t["address"], "token"), symbol: String(t["symbol"] ?? ""), ticker: String(t["ticker"] ?? ""), decimals: Number(t["decimals"] ?? 18), issuer: String(t["issuer"] ?? ""), demo: t["demo"] === true },
    side,
    amountUsd: Number(d["amountUsd"]),
    tokenIn: addr(d["tokenIn"], "tokenIn"),
    tokenOut: addr(d["tokenOut"], "tokenOut"),
    amountIn: big(d["amountIn"], "amountIn"),
    amountOut: big(d["amountOut"], "amountOut"),
    minAmountOut: big(d["minAmountOut"], "minAmountOut"),
    slippageBps: Number(d["slippageBps"] ?? 0),
    expiresAt: num(d["expiresAt"]),
    priceUsd: num(d["effectiveUsd"]),
    fairUsd: num(fair["usd"]),
    fairSource: text(fair["sourceText"]),
    fairBasis: text(fair["basis"]),
    gapBps: num(d["gapBps"]),
    guard: { verdict: String(guard["verdict"] ?? "refuse"), code: text(guard["code"]), text: String(guard["text"] ?? "") },
    fee: { bps: Number(fee["bps"] ?? 0), usd: num(fee["usd"]), gullyCore: fee["gullyCore"] === true, readFrom: text(fee["readFrom"]), rule: text(fee["rule"]) },
    venue: { id: String(route["venue"] ?? ""), name: String(route["venueName"] ?? route["venue"] ?? "") },
    routeKind: String(route["kind"] ?? "single"),
    market: { state: String(market["state"] ?? fair["market"] ?? "unknown"), session: text(market["session"] ?? fair["session"]) },
    leg: { token: addr(leg["token"], "the currency it trades against"), symbol: String(leg["symbol"] ?? ""), decimals: Number(leg["decimals"] ?? 18), usd: num(leg["usd"]) },
    venues: (Array.isArray(d["venues"]) ? (d["venues"] as Obj[]) : []).map((v) => ({
      id: String(v["venue"] ?? ""),
      name: String(v["venueName"] ?? v["venue"] ?? ""),
      gullyCore: v["gullyCore"] === true,
      feeBps: num(v["feeBps"]),
      priceUsd: num(v["effectiveUsd"]),
      gapBps: num(v["gapBps"]),
      best: v["best"] === true,
    })),
    trading: typeof d["trading"] === "boolean" ? d["trading"] : null,
  };
}

/** The Gully fee on a stock route in words: none on a Gully Core pool, the fill router's on any other venue. */
export function stockFeeText(fee: { bps: number; usd: number | null; gullyCore: boolean }): string {
  if (fee.gullyCore || fee.bps === 0) return "0% Gully fee (a Gully Core pool)";
  return `${bpsPercent(fee.bps)} Gully fee${fee.usd !== null ? `, about ${usdText(fee.usd)}` : ""} (another venue; read from the fill router)`;
}

const marketWords = (m: { state: string; session: string | null }): string => (m.state === "open" ? "open" : m.state === "closed" ? "closed" : "not known") + (m.session !== null ? ` (${m.session})` : "");

/** The closing lines every stock output carries. */
function closingLines(out: Output, market: { state: string; session: string | null } | null): void {
  out.line("");
  out.line(ui.muted(STOCK_NOTICE));
  if (market !== null && market.state === "closed") out.line(`The market is closed right now${market.session !== null ? ` (${market.session})` : ""}. A price while it is closed can sit further from the fair price.`);
}

function review(out: Output, ctx: ChainContext, q: Quote): void {
  const stock = (v: bigint): string => `${formatUnitsTrim(v, q.token.decimals, 6)} ${q.token.symbol}`;
  const legAmount = (v: bigint): string => `${formatUnitsTrim(v, q.leg.decimals, 6)} ${q.leg.symbol}`;
  const legUsd = (v: bigint): string => (q.leg.usd === null ? legAmount(v) : `${usdText((Number(v) / 10 ** q.leg.decimals) * q.leg.usd)} (${legAmount(v)})`);
  out.line(ui.bold(`${q.side === "buy" ? "Buy" : "Sell"} ${usdText(q.amountUsd)} of ${q.token.symbol}${q.token.demo ? " (demo share)" : ""} on ${ctx.name}`));
  out.rows([
    ["Price per share", usdText(q.priceUsd)],
    ...(q.side === "buy"
      ? ([
          ["You pay", legUsd(q.amountIn)],
          ["You get", stock(q.amountOut)],
          ["At least", stock(q.minAmountOut)],
        ] as const)
      : ([
          ["You sell", stock(q.amountIn)],
          ["You get", legUsd(q.amountOut)],
          ["At least", legUsd(q.minAmountOut)],
        ] as const)),
    ["Fair price", `${usdText(q.fairUsd)}${q.fairBasis === "last-close" ? " (last close)" : q.fairBasis === "demo" ? " (demo reference)" : ""}${q.fairSource !== null ? `, from ${q.fairSource}` : ""}`],
    ["Gap", gapText(q.gapBps)],
    ["Fair price check", `${VERDICT_WORDS[q.guard.verdict] ?? q.guard.verdict}. ${q.guard.text}`.trim()],
    ["Fee", stockFeeText(q.fee)],
    ["Best venue", `${q.venue.name}${q.routeKind === "split" ? " (split across venues)" : ""}`],
    ["Market", marketWords(q.market)],
  ]);
  const others = q.venues.filter((v) => !v.best && v.id !== q.venue.id);
  if (others.length > 0) {
    out.line(ui.bold("Other venues"));
    for (const v of others) out.line(`  ${v.name}  ${usdText(v.priceUsd)} per share  ${gapText(v.gapBps)}  ${v.gullyCore || v.feeBps === 0 ? "0% Gully fee" : v.feeBps === null ? "fee not known" : `${bpsPercent(v.feeBps)} Gully fee`}`);
  }
}

function quoteJson(q: Quote): Record<string, unknown> {
  return {
    token: q.token,
    side: q.side,
    amountUsd: q.amountUsd,
    priceUsd: q.priceUsd,
    fairUsd: q.fairUsd,
    fairBasis: q.fairBasis,
    fairSource: q.fairSource,
    gapBps: q.gapBps,
    guard: q.guard,
    fee: q.fee,
    venue: q.venue,
    routeKind: q.routeKind,
    venues: q.venues,
    market: q.market,
    quotedWith: q.leg,
    tokenIn: q.tokenIn,
    tokenOut: q.tokenOut,
    amountIn: q.amountIn,
    amountOut: q.amountOut,
    minAmountOut: q.minAmountOut,
    slippageBps: q.slippageBps,
    expiresAt: q.expiresAt,
  };
}

interface Ask {
  readonly token: Address;
  readonly label: string;
  readonly side: "buy" | "sell";
  readonly amountUsd: number;
  readonly bps: number | null;
}

async function fetchQuote(api: string, ctx: ChainContext, a: Ask): Promise<Quote> {
  const qs = new URLSearchParams({ token: a.token, side: a.side, amountUsd: String(a.amountUsd) });
  if (a.bps !== null) qs.set("slippageBps", String(a.bps));
  let d: Obj;
  try {
    d = await stockApi(api, "GET", `/v1/chains/${ctx.chainId}/stocks/quote?${qs.toString()}`);
  } catch (err) {
    throw stockFailure(err, ctx, a.label);
  }
  const q = parseQuote(d);
  if (!isAddressEqual(q.token.address, a.token) || q.side !== a.side) throw untrusted("the quote is for a different token or side than the one asked for");
  return q;
}

function stockSlippage(cmd: { str(name: string): string | undefined; bool(name: string): boolean }, explicitOnly: boolean): number | null {
  const flag = cmd.str("slippage");
  if (flag === undefined && explicitOnly) return null;
  const bps = slippageBps(flag, loadConfig().slippage, cmd.bool("accept-high-slippage"));
  if (bps > STOCK_MAX_SLIPPAGE_BPS) throw new UsageError(`--slippage is above the stock router's limit of ${bpsPercent(STOCK_MAX_SLIPPAGE_BPS)}`);
  return bps;
}

/* ------------------------------------------------------------------ commands --- */

export async function runStocksList(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, STOCKS_LIST_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(STOCKS_LIST_SPEC));
    return 0;
  }
  const ctx = stockChain(cmd);
  const { trading, mainnet, tokens } = await readList(apiBase(cmd.str("api")), ctx);
  const rows = tokens.map((t) => {
    /* A listed stock is judged against a verified price feed in the SDK's registry; a demo share against the demo's own reference. */
    const priceFeed = t.demo ? "demo-reference" : stockFeedsForTicker(ctx.chainId, t.ticker).length > 0 ? "feed" : "none";
    return { ...t, chainId: ctx.chainId, priceFeed, routable: t.excluded === null };
  });
  out.line(ui.bold(`${rows.length} stock token${rows.length === 1 ? "" : "s"} on ${ctx.name}`));
  out.line(ui.muted(trading && ctx.chainId === STOCK_TRADE_CHAIN ? "Test network: these can be traded with gullycore stocks swap." : "Quote only on this chain: gullycore stocks quote."));
  if (rows.length === 0) out.line("  None yet.");
  for (const r of rows) {
    const feed = r.priceFeed === "feed" ? "price feed: yes" : r.priceFeed === "demo-reference" ? "price: the demo's own reference" : "price feed: none recorded";
    out.line(`  ${r.ticker.padEnd(8)} ${r.symbol.padEnd(10)} ${r.issuer}  ${ui.muted(feed)}${r.excluded !== null ? `  not routed: ${r.excluded}` : ""}`);
    out.line(`    ${ui.muted(r.address)}`);
  }
  out.line(ui.muted("gullycore stocks venues shows each one's price now and whether its market is open."));
  closingLines(out, null);
  out.result("stocks list", { chainId: ctx.chainId, result: { chain: ctx.name, trading: trading && ctx.chainId === STOCK_TRADE_CHAIN, quoteOnly: !(trading && ctx.chainId === STOCK_TRADE_CHAIN), mainnet, tokens: rows, notice: STOCK_NOTICE } });
  return 0;
}

export async function runStocksQuote(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, STOCKS_QUOTE_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(STOCKS_QUOTE_SPEC));
    return 0;
  }
  const ctx = stockChain(cmd);
  const side = parseSide(cmd.str("side"));
  const amountUsd = parseUsd(requireFlag(cmd, "amount-usd"));
  const bps = stockSlippage(cmd, true);
  const api = apiBase(cmd.str("api"));
  const stock = await resolveStock(api, ctx, requireFlag(cmd, "token", "a symbol from gullycore stocks list, or the token's address"));
  const q = await fetchQuote(api, ctx, { token: stock.address, label: stock.label, side, amountUsd, bps });
  review(out, ctx, q);
  if (ctx.chainId !== STOCK_TRADE_CHAIN) out.line(ui.muted(`Quote only on ${ctx.name}: this cannot be traded from here.`));
  closingLines(out, q.market);
  out.result("stocks quote", { chainId: ctx.chainId, result: { ...quoteJson(q), quoteOnly: ctx.chainId !== STOCK_TRADE_CHAIN, notice: STOCK_NOTICE } });
  return 0;
}

export async function runStocksVenues(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, STOCKS_VENUES_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(STOCKS_VENUES_SPEC));
    return 0;
  }
  const ctx = stockChain(cmd);
  const api = apiBase(cmd.str("api"));
  const amountUsd = parseUsd(cmd.str("amount-usd") ?? "100");
  const tokenFlag = cmd.str("token");
  const stock = tokenFlag === undefined ? null : await resolveStock(api, ctx, tokenFlag);
  const qs = new URLSearchParams({ amountUsd: String(amountUsd) });
  if (stock !== null) qs.set("token", stock.address);
  let d: Obj;
  try {
    d = await stockApi(api, "GET", `/v1/chains/${ctx.chainId}/stocks/venues?${qs.toString()}`);
  } catch (err) {
    throw stockFailure(err, ctx, stock?.label);
  }
  const rows = (Array.isArray(d["rows"]) ? (d["rows"] as Obj[]) : []).map((r) => ({
    token: String(r["token"] ?? ""),
    symbol: String(r["symbol"] ?? ""),
    ticker: String(r["ticker"] ?? ""),
    demo: r["demo"] === true,
    venue: text(r["venue"]),
    venueName: text(r["venueName"]),
    priceUsd: num(r["effectiveUsd"]),
    fairUsd: num(r["fairUsd"]),
    gapBps: num(r["gapBps"]),
    guard: text(r["guard"]),
    market: text(r["market"]),
    feeBps: num(r["feeBps"]),
    venues: (Array.isArray(r["venues"]) ? (r["venues"] as Obj[]) : []).map((v) => ({ id: String(v["venue"] ?? ""), name: String(v["venueName"] ?? v["venue"] ?? ""), priceUsd: num(v["effectiveUsd"]), gapBps: num(v["gapBps"]), feeBps: num(v["feeBps"]), gullyCore: v["gullyCore"] === true })),
    reason: text(r["reason"]),
  }));
  out.line(ui.bold(`Best venue for a ${usdText(amountUsd)} buy, ${rows.length} stock${rows.length === 1 ? "" : "s"} on ${ctx.name}`));
  if (rows.length === 0) out.line("  The stock router lists none here.");
  let anyClosed = false;
  for (const r of rows) {
    if (r.market === "closed") anyClosed = true;
    if (r.venue === null) {
      out.line(`  ${r.symbol}  no price: ${r.reason ?? "the router gave no reason"}`);
      continue;
    }
    const fee = r.feeBps === null ? "fee not known" : r.feeBps === 0 ? "0% Gully fee" : `${bpsPercent(r.feeBps)} Gully fee`;
    out.line(`  ${r.symbol}  ${usdText(r.priceUsd)} per share on ${r.venueName ?? r.venue}  fair ${usdText(r.fairUsd)}  ${gapText(r.gapBps)}  check: ${VERDICT_WORDS[r.guard ?? ""] ?? "not known"}  market ${r.market ?? "not known"}  ${fee}`);
    for (const v of r.venues.filter((x) => x.id !== r.venue)) out.line(`    ${ui.muted(`${v.name}  ${usdText(v.priceUsd)}  ${gapText(v.gapBps)}`)}`);
  }
  out.line("");
  out.line(ui.muted("Fee rule: 0% Gully fee on Gully Core pools, the fill router's fee (0.15%) on other venues."));
  closingLines(out, anyClosed ? { state: "closed", session: null } : null);
  out.result("stocks venues", { chainId: ctx.chainId, result: { chain: ctx.name, side: "buy", amountUsd, generatedAt: text(d["generatedAt"]), rows, quoteOnly: ctx.chainId !== STOCK_TRADE_CHAIN, notice: STOCK_NOTICE } });
  return 0;
}

const FLOW_ABIS = [UNIVERSAL_ROUTER_ABI as unknown as Abi, erc20Abi as unknown as Abi, PERMIT2_ABI as unknown as Abi];

/** How far the amount paid may sit above the dollars asked for before the transaction is refused. */
const PAID_TOLERANCE = 1.02;

interface Built {
  readonly quote: Quote;
  readonly tx: { to: Address; data: Hex; value: bigint };
  readonly minAmountOut: bigint;
  readonly deadline: number;
}

/**
 * Checks a built stock swap against what was asked for and against the address book. Throws (exit 6) on
 * anything that does not match: nothing unverified is ever simulated, printed or signed.
 */
export function verifyStockSwap(ctx: ChainContext, d: Obj, want: { token: Address; side: "buy" | "sell"; amountUsd: number; sender: Address; recipient: Address; bps: number; reviewed: Quote }): Built {
  const book = requireDeployment(ctx);
  const quote = parseQuote((d["quote"] ?? {}) as Obj);
  const swap = (d["swap"] ?? {}) as Obj;
  const rawTx = (swap["tx"] ?? {}) as Obj;
  const to = addr(rawTx["to"], "the transaction's target");
  const data = rawTx["data"];
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]*$/.test(data)) throw untrusted("the transaction's data is not hex");
  const value = big(String(rawTx["value"] ?? ""), "the transaction's value");
  const targets = [book.universalRouter, ...(book.fillRouter !== null && book.fillRouter !== undefined ? [book.fillRouter] : [])];
  if (!targets.some((t) => isAddressEqual(t, to))) throw untrusted(`the transaction's target ${to} is not a Gully Core router in the address book`);
  if (Number(rawTx["chainId"]) !== ctx.chainId) throw untrusted("the transaction is for another chain");
  if (!isAddressEqual(addr(rawTx["from"], "the sender"), want.sender)) throw untrusted("the transaction is from another sender");
  if (!isAddressEqual(addr(swap["recipient"], "the recipient"), want.recipient)) throw untrusted("the transaction pays another recipient");

  if (!isAddressEqual(quote.token.address, want.token) || quote.side !== want.side) throw untrusted("the swap is for a different token or side");
  const stockSide = want.side === "buy" ? quote.tokenOut : quote.tokenIn;
  const otherSide = want.side === "buy" ? quote.tokenIn : quote.tokenOut;
  if (!isAddressEqual(stockSide, want.token)) throw untrusted("the swap does not trade the stock asked for");
  if (!isAddressEqual(otherSide, want.reviewed.leg.token) || !isAddressEqual(otherSide, quote.leg.token)) throw untrusted("the swap trades against a different currency than the quote showed");

  /* The amount is the API's conversion of the dollars asked for. It may not be more than those dollars buy. */
  const priceIn = want.side === "buy" ? quote.leg.usd : quote.fairUsd;
  const decimalsIn = want.side === "buy" ? quote.leg.decimals : quote.token.decimals;
  if (priceIn === null || !(priceIn > 0)) throw untrusted("the amount paid cannot be checked against the dollars asked for (no price for what is paid)");
  const paidUsd = (Number(quote.amountIn) / 10 ** decimalsIn) * priceIn;
  if (!(paidUsd <= want.amountUsd * PAID_TOLERANCE)) throw untrusted(`the swap pays about ${usdText(paidUsd)}, more than the ${usdText(want.amountUsd)} asked for`);

  const minAmountOut = big(swap["minAmountOut"], "the minimum out");
  const deadline = Number(swap["deadline"]);
  if (!Number.isInteger(deadline) || deadline <= 0) throw untrusted("the deadline is missing");
  assertMinOut(minAmountOut, quote.amountOut, want.bps);

  const inner = (swap["quote"] ?? {}) as Obj;
  const kind = swapKindFromCalldata(data as Hex);
  if (kind === null) throw untrusted("the transaction is not a Gully Core router swap");
  const declared = inner["route"]?.["execution"] === "gullycore-fill-router" ? "fill-router" : "universal-router";
  if (declared !== kind) throw untrusted("the route named and the transaction's bytes disagree");
  try {
    verifySwapCalldata(kind, { to, data: data as Hex, value }, {
      tokenIn: quote.tokenIn,
      tokenOut: quote.tokenOut,
      amountIn: quote.amountIn,
      recipient: want.recipient,
      minAmountOut,
      deadline,
      wrappedNative: book.weth,
      ...(kind === "fill-router" ? { feeBps: Number(inner["protocolFee"]?.["bps"] ?? quote.fee.bps) } : {}),
    });
  } catch (err) {
    if (err instanceof UnverifiedSwapCalldata) throw untrusted(err.reason);
    throw err;
  }
  return { quote, tx: { to, data: data as Hex, value }, minAmountOut, deadline };
}

export async function runStocksSwap(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, STOCKS_SWAP_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(STOCKS_SWAP_SPEC));
    return 0;
  }
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  /* THE RULE. Before any request, any read, any key: a stock is never traded off the test network. */
  if (ctx.chainId !== STOCK_TRADE_CHAIN || ctx.isMainnet) {
    throw new UserError(`Stock trading is quote only on ${ctx.name}. Use gullycore stocks quote.`, `stock swaps run on ${chainName(STOCK_TRADE_CHAIN)} (${STOCK_TRADE_CHAIN}) only; nothing was built or signed`, EXIT.REFUSED);
  }
  const d = requireDeployment(ctx);
  const side = parseSide(cmd.str("side"));
  const amountUsd = parseUsd(requireFlag(cmd, "amount-usd"));
  const bps = stockSlippage(cmd, false) as number;
  const tokenFlag = requireFlag(cmd, "token", "a symbol from gullycore stocks list, or the token's address");
  await assertLiveChain(ctx);
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const recipientFlag = cmd.str("recipient");
  if (recipientFlag !== undefined && !isAddress(recipientFlag)) throw new UsageError(`--recipient is not an address: ${recipientFlag}`);
  const recipient = recipientFlag !== undefined ? getAddress(recipientFlag) : getAddress(signer.address);

  const api = apiBase(cmd.str("api"));
  const stock = await resolveStock(api, ctx, tokenFlag);
  const reviewed = await fetchQuote(api, ctx, { token: stock.address, label: stock.label, side, amountUsd, bps });
  review(out, ctx, reviewed);
  closingLines(out, reviewed.market);
  if (reviewed.guard.verdict === "refuse") {
    throw new UserError(`The fair price check refused this trade. ${reviewed.guard.text}`.trim(), "nothing was built or signed", EXIT.REFUSED);
  }
  if (reviewed.trading === false) throw new UserError(`Stock trading is quote only on ${ctx.name}. Use gullycore stocks quote.`, "the API has trading switched off here; nothing was built or signed", EXIT.REFUSED);

  const paid: ResolvedToken = isAddressEqual(reviewed.tokenIn, zeroAddress)
    ? nativeToken(ctx)
    : side === "sell"
      ? { address: reviewed.token.address, symbol: reviewed.token.symbol, name: reviewed.token.symbol, decimals: reviewed.token.decimals, native: false, isTestToken: true }
      : { address: reviewed.leg.token, symbol: reviewed.leg.symbol, name: reviewed.leg.symbol, decimals: reviewed.leg.decimals, native: false, isTestToken: false };
  const held = await balanceOf(ctx, paid, signer.address);
  if (held < reviewed.amountIn) {
    const words = `${signer.address} holds ${formatUnitsTrim(held, paid.decimals, 6)} ${paid.symbol}, less than the ${formatUnitsTrim(reviewed.amountIn, paid.decimals, 6)} this trade pays`;
    if (canSend(signer)) throw new UserError(words);
    out.warn(words);
  }

  const request = { token: stock.address, side, amountUsd, sender: signer.address, recipient, slippageBps: bps };
  const want = { token: stock.address, side, amountUsd, sender: getAddress(signer.address), recipient, bps, reviewed };
  const build = async (): Promise<Built> => verifyStockSwap(ctx, await stockApi(api, "POST", `/v1/chains/${ctx.chainId}/stocks/swap`, request), want);

  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This ${side === "buy" ? "buys" : "sells"} about ${usdText(amountUsd)} of ${reviewed.token.symbol} on the test network.`, expected: side };
  const body = { chainId: ctx.chainId, quote: quoteJson(reviewed), notice: STOCK_NOTICE };
  let built: Built | null = null;
  let approvals: FlowTx[] = [];
  try {
    built = await build();
  } catch (err) {
    const wanted = approvalsOf(err);
    if (wanted.length === 0) throw stockFailure(err, ctx, stock.label);
    const now = (await ctx.client.getBlock()).timestamp;
    const targets = [d.universalRouter, ...(d.fillRouter !== null && d.fillRouter !== undefined ? [d.fillRouter] : [])];
    approvals = approvalsFrom(ctx, signer.address, wanted, { token: reviewed.tokenIn, amount: reviewed.amountIn, permit2: d.permit2, targets, expiry: now + 3_600n, symbol: paid.symbol });
  }
  if (built === null) {
    const first = await runFlow(out, ctx, signer, approvals, confirm, FLOW_ABIS);
    if (first.sent.length === 0 || !first.ok) {
      if (first.ok) out.line(ui.muted("The stock router builds the trade once these approvals have landed: send them, then run this again."));
      out.result("stocks swap", { ...body, needsApproval: true, txs: approvals.map((x) => x.tx), result: first });
      return flowExit(first);
    }
    try {
      built = await build();
    } catch (err) {
      throw stockFailure(err, ctx, stock.label);
    }
  }
  const final = built.quote;
  if (final.amountIn !== reviewed.amountIn || built.minAmountOut !== reviewed.minAmountOut) {
    const unitIn = side === "buy" ? final.leg : final.token;
    const unitOut = side === "buy" ? final.token : final.leg;
    out.line(ui.muted(`Fresh from the chain: you pay ${formatUnitsTrim(final.amountIn, unitIn.decimals, 6)} ${unitIn.symbol} for at least ${formatUnitsTrim(built.minAmountOut, unitOut.decimals, 6)} ${unitOut.symbol}.`));
  }
  if (final.guard.verdict === "refuse") throw new UserError(`The fair price check refused this trade. ${final.guard.text}`.trim(), "nothing was signed", EXIT.REFUSED);
  const tx = { chainId: ctx.chainId, from: signer.address, to: built.tx.to, data: built.tx.data, value: built.tx.value };
  const r = await runFlow(out, ctx, signer, [{ label: `${side} ${final.token.symbol}`, tx }], approvals.length > 0 ? { ...confirm, yes: true, prompting: false } : confirm, FLOW_ABIS);
  out.result("stocks swap", { ...body, quote: quoteJson(final), tx, minAmountOut: built.minAmountOut, deadline: built.deadline, targetVerifiedBy: "address-book", result: r });
  return flowExit(r);
}

const STOCKS_SUBCOMMANDS = "gullycore stocks list | quote | venues | swap";

export async function runStocks(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "list") return runStocksList(rest);
  if (sub === "quote") return runStocksQuote(rest);
  if (sub === "venues") return runStocksVenues(rest);
  if (sub === "swap") return runStocksSwap(rest);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    const cmd = parseCommand([], { name: "stocks", summary: "", usage: "", flags: {} });
    cmd.out.line(STOCKS_SPECS.map(helpText).join("\n\n"));
    return sub === undefined ? EXIT.USAGE : 0;
  }
  throw new UsageError(`unknown stocks command "${sub}"`, STOCKS_SUBCOMMANDS);
}
