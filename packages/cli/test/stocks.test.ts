import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UNIVERSAL_ROUTER_ABI } from "@gullylabs/core-sdk/trading";
import type { Address } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { commandTree } from "../src/commands/completion.js";
import { STOCKS_SPECS, STOCK_NOTICE, STOCK_QUOTE_CHAINS, STOCK_TRADE_CHAIN, gapText, runStocks, runStocksList, runStocksQuote, runStocksSwap, runStocksVenues, stockFeeText, usdText } from "../src/commands/stocks.js";
import { buildPoolSwap } from "../src/lib/callpath.js";
import { EXIT } from "../src/util/log.js";
import { BOOK, KEY, SENDER, TOKEN_A, TOKEN_B, stockChain, throwawayKeystore } from "./helpers/fixture.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

/* In these tests TOKEN_B is the stock ("dLUMA", a demo share) and TOKEN_A the currency it trades against,
   worth one dollar a unit, so a $5 buy pays exactly 5 units. */
const STOCK = TOKEN_B;
const LEG = TOKEN_A;
const ETH = 10n ** 18n;
const DEADLINE = 1_900_000_000;

let rpc: Rpc;
let dir: string;
const parse = (s: string): any => JSON.parse(s);
const chain = (): string[] => ["--chain", "485590", "--rpc", rpc.url, "--api", rpc.url];
const P = "/v1/chains/485590/stocks";

const LIST = {
  chainId: 485590,
  trading: true,
  mainnet: false,
  tokens: [
    { address: STOCK, symbol: "dLUMA", ticker: "dLUMA", decimals: 18, issuer: "Meridian Stocks (demo)", rebasing: false, demo: true, excluded: null },
    { address: "0x5000000000000000000000000000000000000005", symbol: "dKORA", ticker: "dKORA", decimals: 18, issuer: "Meridian Stocks (demo)", rebasing: false, demo: true, excluded: null },
  ],
};

function quoteView(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chainId: 485590,
    token: { address: STOCK, symbol: "dLUMA", ticker: "dLUMA", decimals: 18, issuer: "Meridian Stocks (demo)", rebasing: false, demo: true },
    side: "buy",
    amountUsd: 5,
    tokenIn: LEG,
    tokenOut: STOCK,
    amountIn: (5n * ETH).toString(),
    amountOut: (ETH / 10n).toString(),
    minAmountOut: ((ETH / 10n) * 9950n / 10000n).toString(),
    slippageBps: 50,
    blockNumber: "5000",
    expiresAt: 1_900_000_100,
    route: { kind: "single", venue: "GULLYCORE_INFINITY_CL", venueName: "Gully Core", legs: [] },
    fee: { bps: 0, amount: "0", usd: 0, gullyCore: true, readFrom: null, rule: "0 on Gully Core pools" },
    effectiveUsd: 50,
    venueUsd: 50,
    fair: { usd: 49.93, basis: "demo", market: "open", session: "demo session open (Mon-Fri UTC)", source: "demo-oracle", sourceText: "Meridian demo reference", uncertaintyBps: 0, reason: null, updatedAt: 1 },
    gapBps: 14,
    guard: { verdict: "ok", code: "within-band", text: "Within 1% of the demo reference.", warnBps: 100, refuseBps: 300, sanityBps: 1500 },
    market: { state: "open", session: "demo session open (Mon-Fri UTC)", basis: "demo" },
    venues: [
      { venue: "GULLYCORE_INFINITY_CL", venueName: "Gully Core", gullyCore: true, feeBps: 0, amountOut: (ETH / 10n).toString(), effectiveUsd: 50, gapBps: 14, best: true },
      { venue: "OTHER_V3", venueName: "Other v3", gullyCore: false, feeBps: 15, amountOut: (ETH / 11n).toString(), effectiveUsd: 55, gapBps: 1015, best: false },
    ],
    quotedWith: { token: LEG, symbol: "AAA", decimals: 18, usd: 1, assumed: false, sourceText: "test" },
    priceImpactBps: 3,
    trading: true,
    ...over,
  };
}

/** What POST /stocks/swap answers for a $5 buy of the stock by `sender`: a real universal-router swap. */
function swapAnswer(sender: Address, over: { to?: Address; amountIn?: bigint; quote?: Record<string, unknown>; recipient?: Address } = {}): Record<string, unknown> {
  const amountIn = over.amountIn ?? 5n * ETH;
  const minOut = (ETH / 10n) * 9950n / 10000n;
  const call = buildPoolSwap({ router: BOOK.universalRouter, kind: "CL", key: KEY, tokenIn: LEG, amountIn, minOut, recipient: sender, sender, deadline: BigInt(DEADLINE) });
  return {
    quote: quoteView({ amountIn: amountIn.toString(), ...(over.quote ?? {}) }),
    swap: {
      tx: { chainId: 485590, from: sender, to: over.to ?? call.to, data: call.data, value: call.value.toString(), gas: "300000" },
      minAmountOut: minOut.toString(),
      deadline: DEADLINE,
      recipient: over.recipient ?? sender,
      simulation: { ok: true },
      quote: { route: { execution: "gullycore-universal-router" }, protocolFee: { bps: 0 } },
    },
  };
}

const buy = (): string[] => ["--token", "dLUMA", "--side", "buy", "--amount-usd", "5", ...chain()];

/** Every request the command made to the API, by method and path. */
function watchApi(): { posts: () => string[]; all: () => string[] } {
  const spy = vi.spyOn(globalThis, "fetch");
  const rows = (): { method: string; url: string }[] =>
    spy.mock.calls.map(([input, init]) => ({ method: String(init?.method ?? "GET"), url: String(input) })).filter((c) => c.url.includes("/v1/"));
  return { posts: () => rows().filter((c) => c.method === "POST").map((c) => c.url), all: () => rows().map((c) => c.url) };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gullycore-stocks-"));
  process.env["GULLYCORE_CONFIG"] = join(dir, "config.json");
});
afterAll(() => {
  delete process.env["GULLYCORE_CONFIG"];
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  rpc = await startMock();
  stockChain(rpc);
  rpc.api(P, LIST);
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env["GULLYCORE_KEYSTORE_PASSWORD"];
  await rpc.stop();
});

describe("gullycore stocks: shape and words", () => {
  it("has help, a completion entry and a route for every subcommand; an unknown one is a usage error", async () => {
    expect(STOCKS_SPECS.map((s) => s.name)).toEqual(["stocks list", "stocks quote", "stocks venues", "stocks swap"]);
    expect(Object.keys(commandTree()["stocks"]?.subs ?? {})).toEqual(["list", "quote", "venues", "swap"]);
    for (const sub of ["list", "quote", "venues", "swap"]) {
      const r = await capture(() => runStocks([sub, "--help"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`gullycore stocks ${sub}`);
    }
    expect((await capture(() => runStocks([]))).code).toBe(EXIT.USAGE);
    await expect(capture(() => runStocks(["short"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
  it("the one chain a stock may be traded on is the test network, and it is one of the quote chains", () => {
    expect(STOCK_TRADE_CHAIN).toBe(485590);
    expect([...STOCK_QUOTE_CHAINS].sort()).toEqual([4663, 485590, 56, 8453].sort());
  });
  it("dollars, gaps and fees read plainly", () => {
    expect(usdText(1234.5)).toBe("$1,234.50");
    expect(usdText(0.0043211)).toBe("$0.004321");
    expect(usdText(null)).toBe("not known");
    expect(gapText(14)).toBe("0.14% above the fair price");
    expect(gapText(-250)).toBe("2.5% below the fair price");
    expect(gapText(0)).toBe("level with the fair price");
    expect(gapText(null)).toContain("not known");
    expect(stockFeeText({ bps: 0, usd: 0, gullyCore: true })).toBe("0% Gully fee (a Gully Core pool)");
    expect(stockFeeText({ bps: 15, usd: 0.15, gullyCore: false })).toBe("0.15% Gully fee, about $0.15 (another venue; read from the fill router)");
  });
});

describe("gullycore stocks: where it runs", () => {
  it("a chain the stock router does not quote on is refused before any request, exit 3", async () => {
    const api = watchApi();
    for (const run of [() => runStocksList(["--chain", "99901", "--rpc", rpc.url, "--api", rpc.url]), () => runStocksQuote(["--token", "AAPL", "--amount-usd", "5", "--chain", "6714", "--rpc", rpc.url, "--api", rpc.url]), () => runStocksVenues(["--chain", "99901", "--rpc", rpc.url, "--api", rpc.url])]) {
      await expect(capture(run)).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^The stock router does not serve this chain yet/), hint: expect.stringContaining("(4663)") });
    }
    expect(api.all()).toHaveLength(0);
  });
  it("an API that does not serve the chain says the same", async () => {
    rpc.apiError("/v1/chains/8453/stocks", 404, "UNSUPPORTED_CHAIN", "The stock router does not serve this chain");
    await expect(capture(() => runStocksList(["--chain", "8453", "--rpc", rpc.url, "--api", rpc.url]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
  });
  it("an unreachable API is exit 5", async () => {
    await expect(capture(() => runStocksList(["--chain", "485590", "--rpc", rpc.url, "--api", "http://127.0.0.1:9"]))).rejects.toMatchObject({ exitCode: EXIT.NETWORK });
  });
});

describe("gullycore stocks list", () => {
  it("lists the tokens with where their fair price comes from, and the advice line", async () => {
    const r = await capture(() => runStocksList(chain()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("2 stock tokens on");
    expect(r.stdout).toContain("dLUMA");
    expect(r.stdout).toContain("the demo's own reference");
    expect(r.stdout).toContain(STOCK_NOTICE);
    expect(r.stdout).not.toMatch(/[–—]/);
  });
  it("--json: one document; a mainnet is quote only whatever the API says", async () => {
    const d = parse((await capture(() => runStocksList([...chain(), "--json"]))).stdout);
    expect(d.command).toBe("stocks list");
    expect(d.result).toMatchObject({ trading: true, quoteOnly: false, mainnet: false, notice: STOCK_NOTICE });
    expect(d.result.tokens[0]).toMatchObject({ address: STOCK, symbol: "dLUMA", ticker: "dLUMA", chainId: 485590, demo: true, priceFeed: "demo-reference", routable: true });

    rpc.api("/v1/chains/8453/stocks", { chainId: 8453, trading: true, mainnet: true, tokens: [{ address: STOCK, symbol: "ZZZZx", ticker: "ZZZZ", decimals: 18, issuer: "Someone", rebasing: true, demo: false, excluded: "rebasing token: its balance moves, not its price" }] });
    const m = parse((await capture(() => runStocksList(["--chain", "8453", "--rpc", rpc.url, "--api", rpc.url, "--json"]))).stdout);
    expect(m.result).toMatchObject({ trading: false, quoteOnly: true });
    expect(m.result.tokens[0]).toMatchObject({ priceFeed: "none", routable: false });
  });
});

describe("gullycore stocks quote", () => {
  it("shows dollars first: price per share, what you get, the fair price, the gap, the check, the fee, the venues", async () => {
    rpc.api(`${P}/quote`, quoteView());
    const r = await capture(() => runStocksQuote(buy()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Buy $5.00 of dLUMA (demo share)");
    expect(r.stdout).toMatch(/Price per share\s+\$50\.00/);
    expect(r.stdout).toMatch(/You pay\s+\$5\.00 \(5 AAA\)/);
    expect(r.stdout).toMatch(/You get\s+0\.1 dLUMA/);
    expect(r.stdout).toMatch(/Fair price\s+\$49\.93 \(demo reference\), from Meridian demo reference/);
    expect(r.stdout).toMatch(/Gap\s+0\.14% above the fair price/);
    expect(r.stdout).toMatch(/Fair price check\s+Passed\. Within 1% of the demo reference\./);
    expect(r.stdout).toMatch(/Fee\s+0% Gully fee \(a Gully Core pool\)/);
    expect(r.stdout).toMatch(/Best venue\s+Gully Core/);
    expect(r.stdout).toMatch(/Other v3\s+\$55\.00 per share\s+10\.15% above the fair price\s+0\.15% Gully fee/);
    expect(r.stdout).toContain(STOCK_NOTICE);
    expect(r.stdout).not.toContain("The market is closed");
    expect(r.stdout).not.toMatch(/[–—]/);
  });
  it("says when the market is closed, and a warning reads as a warning", async () => {
    rpc.api(`${P}/quote`, quoteView({ market: { state: "closed", session: "weekend", basis: "last-close" }, guard: { verdict: "warn", code: "gap-warn", text: "You would pay 1.4% above the last close." }, gapBps: 140 }));
    const r = await capture(() => runStocksQuote(["--token", STOCK, "--side", "buy", "--amount-usd", "5", ...chain()]));
    expect(r.stdout).toMatch(/Market\s+closed \(weekend\)/);
    expect(r.stdout).toContain("The market is closed right now (weekend).");
    expect(r.stdout).toMatch(/Fair price check\s+Warning\. You would pay 1\.4% above the last close\./);
  });
  it("--json: stable names, amounts as strings", async () => {
    rpc.api(`${P}/quote`, quoteView());
    const d = parse((await capture(() => runStocksQuote([...buy(), "--json"]))).stdout);
    expect(d.command).toBe("stocks quote");
    expect(d.result).toMatchObject({
      side: "buy",
      amountUsd: 5,
      priceUsd: 50,
      fairUsd: 49.93,
      gapBps: 14,
      guard: { verdict: "ok", code: "within-band" },
      fee: { bps: 0, gullyCore: true },
      venue: { id: "GULLYCORE_INFINITY_CL", name: "Gully Core" },
      market: { state: "open" },
      amountIn: "5000000000000000000",
      amountOut: "100000000000000000",
      quoteOnly: false,
      notice: STOCK_NOTICE,
    });
    expect(d.result.token.address).toBe(STOCK);
    expect(d.result.venues).toHaveLength(2);
  });
  it("a sell shows shares sold and dollars received; a mainnet quote says it cannot be traded from here", async () => {
    rpc.api("/v1/chains/8453/stocks", { ...LIST, chainId: 8453, mainnet: true, trading: false });
    rpc.api("/v1/chains/8453/stocks/quote", quoteView({ chainId: 8453, side: "sell", tokenIn: STOCK, tokenOut: LEG, amountIn: (ETH / 10n).toString(), amountOut: (5n * ETH).toString(), minAmountOut: (4975n * ETH / 1000n).toString(), trading: false }));
    const r = await capture(() => runStocksQuote(["--token", "dluma", "--side", "sell", "--amount-usd", "5", "--chain", "8453", "--rpc", rpc.url, "--api", rpc.url]));
    expect(r.stdout).toMatch(/You sell\s+0\.1 dLUMA/);
    expect(r.stdout).toMatch(/You get\s+\$5\.00 \(5 AAA\)/);
    expect(r.stdout).toContain("Quote only on Base");
  });
  it("a closed market the API will not quote is its own refusal, exit 6", async () => {
    rpc.apiError(`${P}/quote`, 409, "MARKET_CLOSED", "The market for dLUMA is closed right now (demo session closed (weekend)). Quotes open with the next session.");
    await expect(capture(() => runStocksQuote(buy()))).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringMatching(/^The market is closed\./) });
  });
  it("a symbol the list does not have, and a token the API does not know, each say so", async () => {
    await expect(capture(() => runStocksQuote(["--token", "NOPE", "--amount-usd", "5", ...chain()]))).rejects.toThrow(/is not a stock the router knows/);
    rpc.apiError(`${P}/quote`, 404, "NOT_A_STOCK", "not a stock token");
    await expect(capture(() => runStocksQuote(buy()))).rejects.toMatchObject({ exitCode: EXIT.ERROR, hint: expect.stringContaining("gullycore stocks list") });
  });
  it("maps the router's other refusals to their exit codes", async () => {
    for (const [status, code, exit] of [[422, "EXCLUDED", EXIT.REFUSED], [404, "NO_ROUTE", EXIT.ERROR], [503, "LEG_UNREADABLE", EXIT.NETWORK], [429, "RATE_LIMITED", EXIT.ERROR], [422, "VALIDATION_FAILED", EXIT.USAGE]] as const) {
      await rpc.stop();
      rpc = await startMock();
      stockChain(rpc);
      rpc.api(P, LIST);
      rpc.apiError(`${P}/quote`, status, code, "said the API");
      await expect(capture(() => runStocksQuote(buy()))).rejects.toMatchObject({ exitCode: exit });
    }
  });
  it("bad input is a usage error before any request", async () => {
    const api = watchApi();
    await expect(capture(() => runStocksQuote([...chain(), "--token", "dLUMA", "--amount-usd", "lots"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    await expect(capture(() => runStocksQuote([...chain(), "--token", "dLUMA", "--amount-usd", "0"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    await expect(capture(() => runStocksQuote([...chain(), "--token", "dLUMA", "--amount-usd", "5", "--side", "short"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    await expect(capture(() => runStocksQuote([...chain(), "--amount-usd", "5"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    expect(api.all()).toHaveLength(0);
  });
  it("refuses an answer for a different token than the one asked for", async () => {
    rpc.api(`${P}/quote`, quoteView({ token: { address: LEG, symbol: "EVIL", ticker: "EVIL", decimals: 18, issuer: "x", demo: false } }));
    await expect(capture(() => runStocksQuote(buy()))).rejects.toMatchObject({ exitCode: EXIT.REFUSED });
  });
});

describe("gullycore stocks venues", () => {
  const VENUES = {
    chainId: 485590,
    amountUsd: 100,
    side: "buy",
    generatedAt: "2026-12-08T00:00:00.000Z",
    rows: [
      { token: STOCK, symbol: "dLUMA", ticker: "dLUMA", demo: true, venue: "GULLYCORE_INFINITY_CL", venueName: "Gully Core", routeKind: "single", effectiveUsd: 50, fairUsd: 49.93, gapBps: 14, guard: "ok", market: "closed", feeBps: 0, venues: [{ venue: "GULLYCORE_INFINITY_CL", venueName: "Gully Core", effectiveUsd: 50, gapBps: 14, feeBps: 0, gullyCore: true }], reason: null },
      { token: "0x5000000000000000000000000000000000000005", symbol: "dKORA", ticker: "dKORA", demo: true, venue: null, venueName: null, routeKind: null, effectiveUsd: null, fairUsd: null, gapBps: null, guard: null, market: null, feeBps: null, venues: [], reason: "no venue holds this token" },
    ],
  };
  it("shows the best venue per stock, a stock with no price as that, and the closed market", async () => {
    rpc.api(`${P}/venues`, VENUES);
    const r = await capture(() => runStocksVenues(chain()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Best venue for a $100.00 buy, 2 stocks on");
    expect(r.stdout).toMatch(/dLUMA\s+\$50\.00 per share on Gully Core\s+fair \$49\.93\s+0\.14% above the fair price\s+check: Passed\s+market closed\s+0% Gully fee/);
    expect(r.stdout).toMatch(/dKORA\s+no price: no venue holds this token/);
    expect(r.stdout).toContain("The market is closed right now.");
    expect(r.stdout).toContain(STOCK_NOTICE);
  });
  it("--json, and --token narrows to one stock by symbol", async () => {
    rpc.api(`${P}/venues`, VENUES);
    const api = watchApi();
    const d = parse((await capture(() => runStocksVenues([...chain(), "--token", "dLUMA", "--amount-usd", "250", "--json"]))).stdout);
    expect(d.command).toBe("stocks venues");
    expect(d.result).toMatchObject({ side: "buy", amountUsd: 250, notice: STOCK_NOTICE });
    expect(d.result.rows[0]).toMatchObject({ symbol: "dLUMA", venue: "GULLYCORE_INFINITY_CL", priceUsd: 50, fairUsd: 49.93, gapBps: 14, guard: "ok", market: "closed", feeBps: 0 });
    expect(d.result.rows[1]).toMatchObject({ venue: null, reason: "no venue holds this token" });
    expect(api.all().some((u) => u.includes(`token=${STOCK}`) && u.includes("amountUsd=250"))).toBe(true);
  });
});

describe("gullycore stocks swap: never on a mainnet", () => {
  it("refuses every mainnet in the CLI itself, with the words quote only, before any request or read", async () => {
    for (const id of ["8453", "56", "4663", "99901", "6714"]) {
      /* the API would even say yes: the refusal does not depend on it */
      rpc.api(`/v1/chains/${id}/stocks`, { ...LIST, trading: true });
      rpc.api(`/v1/chains/${id}/stocks/quote`, quoteView());
      rpc.apiPost(`/v1/chains/${id}/stocks/swap`, swapAnswer(SENDER));
      const api = watchApi();
      for (const signing of [["--from", SENDER], ["--dry-run", "--from", SENDER], ["--from", SENDER, "--yes"]]) {
        const run = capture(() => runStocksSwap(["--token", STOCK, "--side", "buy", "--amount-usd", "5", "--chain", id, "--rpc", rpc.url, "--api", rpc.url, ...signing]));
        await expect(run).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringMatching(/^Stock trading is quote only on .+\. Use gullycore stocks quote\.$/) });
      }
      expect(api.all()).toHaveLength(0);
      expect(api.posts()).toHaveLength(0);
      vi.restoreAllMocks();
    }
    expect(rpc.calls).toHaveLength(0);
    expect(rpc.sent).toHaveLength(0);
  });
  it("a keystore is not even opened on a mainnet", async () => {
    const run = capture(() => runStocksSwap(["--token", STOCK, "--amount-usd", "5", "--chain", "base", "--rpc", rpc.url, "--api", rpc.url, "--keystore", join(dir, "does-not-exist.json"), "--yes"]));
    await expect(run).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringContaining("quote only") });
  });
  it("an override that calls the test network a mainnet is refused too", async () => {
    const run = capture(() => runStocksSwap([...buy(), "--from", SENDER, "--deployment", JSON.stringify({ isMainnet: true })]));
    await expect(run).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringContaining("quote only") });
  });
});

describe("gullycore stocks swap: on the test network", () => {
  it("--print: reviews, checks the transaction against the address book, simulates, prints it unsigned", async () => {
    rpc.api(`${P}/quote`, quoteView());
    rpc.apiPost(`${P}/swap`, swapAnswer(SENDER));
    const r = await capture(() => runStocksSwap([...buy(), "--from", SENDER]));
    expect(r.code).toBe(0);
    expect(r.stdout.indexOf("Fair price check")).toBeLessThan(r.stdout.indexOf("Simulated buy dLUMA"));
    expect(r.stdout).toContain("Unsigned transaction");
    expect(r.stdout).toContain(STOCK_NOTICE);
    expect(rpc.sent).toHaveLength(0);
  });
  it("--dry-run --json: one document with the checked transaction", async () => {
    rpc.api(`${P}/quote`, quoteView());
    rpc.apiPost(`${P}/swap`, swapAnswer(SENDER));
    const d = parse((await capture(() => runStocksSwap([...buy(), "--dry-run", "--from", SENDER, "--json"]))).stdout);
    expect(d.command).toBe("stocks swap");
    expect(d.tx.to).toBe(BOOK.universalRouter);
    expect(d.tx.from).toBe(SENDER);
    expect(d.targetVerifiedBy).toBe("address-book");
    expect(d.quote.amountIn).toBe("5000000000000000000");
    expect(d.result.ok).toBe(true);
    expect(d.result.sent).toHaveLength(0);
    expect(d.notice).toBe(STOCK_NOTICE);
  });
  it("with a keystore and --yes: one transaction is signed and sent", async () => {
    const ks = throwawayKeystore();
    try {
      process.env["GULLYCORE_KEYSTORE_PASSWORD"] = ks.password;
      rpc.api(`${P}/quote`, quoteView());
      rpc.apiPost(`${P}/swap`, swapAnswer(ks.address));
      const r = await capture(() => runStocksSwap([...buy(), "--keystore", ks.file, "--yes", "--json"]));
      expect(r.code).toBe(0);
      expect(rpc.sent).toHaveLength(1);
      expect(parse(r.stdout).result.sent).toHaveLength(1);
    } finally {
      rmSync(ks.dir, { recursive: true, force: true });
    }
  });
  it("a fair price check that refuses stops before the build: exit 6, no POST", async () => {
    rpc.api(`${P}/quote`, quoteView({ gapBps: 420, guard: { verdict: "refuse", code: "gap-refuse", text: "You would pay 4.2% above the demo reference. Refused (limit 3%)." } }));
    rpc.apiPost(`${P}/swap`, swapAnswer(SENDER));
    const api = watchApi();
    await expect(capture(() => runStocksSwap([...buy(), "--from", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringMatching(/^The fair price check refused this trade\. You would pay 4\.2%/) });
    expect(api.posts()).toHaveLength(0);
    expect(rpc.sent).toHaveLength(0);
  });
  it("the API's own refusals at the build: guard 409, market closed 409, trading off 403, each exit 6", async () => {
    for (const [status, code, words] of [[409, "GUARD_REFUSED", /fair price check refused/], [409, "MARKET_CLOSED", /^The market is closed\./], [403, "STOCK_TRADING_OFF", /quote only/]] as const) {
      await rpc.stop();
      rpc = await startMock();
      stockChain(rpc);
      rpc.api(P, LIST);
      rpc.api(`${P}/quote`, quoteView());
      rpc.apiError(`${P}/swap`, status, code, "said the API");
      await expect(capture(() => runStocksSwap([...buy(), "--from", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringMatching(words) });
      expect(rpc.sent).toHaveLength(0);
    }
  });
  it("a simulation that reverts is exit 4 and nothing is sent", async () => {
    rpc.api(`${P}/quote`, quoteView());
    rpc.apiPost(`${P}/swap`, swapAnswer(SENDER));
    /* the overload with a deadline, which is the one a swap calls */
    rpc.revert(BOOK.universalRouter, UNIVERSAL_ROUTER_ABI.filter((f) => f.type === "function" && f.name === "execute" && f.inputs.length === 3), "execute");
    const r = await capture(() => runStocksSwap([...buy(), "--from", SENDER]));
    expect(r.code).toBe(EXIT.SIMULATION);
    expect(rpc.sent).toHaveLength(0);
  });
  it("refuses a transaction it cannot check: another target, another sender, another recipient, more than was asked for, another token", async () => {
    const cases: Record<string, unknown>[] = [
      swapAnswer(SENDER, { to: "0x9999999999999999999999999999999999999999" }),
      swapAnswer("0x8888888888888888888888888888888888888888"),
      swapAnswer(SENDER, { recipient: "0x8888888888888888888888888888888888888888" }),
      swapAnswer(SENDER, { amountIn: 500n * ETH }),
      swapAnswer(SENDER, { quote: { tokenOut: LEG } }),
      { ...swapAnswer(SENDER), swap: { ...(swapAnswer(SENDER)["swap"] as Record<string, unknown>), minAmountOut: "1" } },
      { ...swapAnswer(SENDER), swap: { ...(swapAnswer(SENDER)["swap"] as Record<string, unknown>), tx: { chainId: 485590, from: SENDER, to: BOOK.universalRouter, data: "0xdeadbeef", value: "0" } } },
    ];
    for (const answer of cases) {
      await rpc.stop();
      rpc = await startMock();
      stockChain(rpc);
      rpc.api(P, LIST);
      rpc.api(`${P}/quote`, quoteView());
      rpc.apiPost(`${P}/swap`, answer);
      await expect(capture(() => runStocksSwap([...buy(), "--from", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED });
      expect(rpc.sent).toHaveLength(0);
    }
  });
  it("an unchecked transaction is never signed with a keystore either", async () => {
    const ks = throwawayKeystore();
    try {
      process.env["GULLYCORE_KEYSTORE_PASSWORD"] = ks.password;
      rpc.api(`${P}/quote`, quoteView());
      rpc.apiPost(`${P}/swap`, swapAnswer(ks.address, { to: "0x9999999999999999999999999999999999999999" }));
      await expect(capture(() => runStocksSwap([...buy(), "--keystore", ks.file, "--yes"]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED, hint: "nothing was signed" });
      expect(rpc.sent).toHaveLength(0);
    } finally {
      rmSync(ks.dir, { recursive: true, force: true });
    }
  });
  it("a sell that needs an approval prints the exact approval and says to run again", async () => {
    rpc.api(`${P}/quote`, quoteView({ side: "sell", tokenIn: STOCK, tokenOut: LEG, amountIn: (ETH / 10n).toString(), amountOut: (5n * ETH).toString(), minAmountOut: (4975n * ETH / 1000n).toString() }));
    rpc.apiError(`${P}/swap`, 409, "APPROVAL_REQUIRED", "approval needed", { approvals: [{ kind: "erc20-approve", token: STOCK, spender: BOOK.permit2, to: STOCK, data: "0x", amount: (2n ** 200n).toString() }] });
    const d = parse((await capture(() => runStocksSwap(["--token", "dLUMA", "--side", "sell", "--amount-usd", "5", ...chain(), "--from", SENDER, "--json"]))).stdout);
    expect(d.needsApproval).toBe(true);
    expect(d.txs).toHaveLength(1);
    expect(d.txs[0].to).toBe(STOCK);
    /* the exact amount sold, not the amount the API named */
    expect(d.txs[0].data.endsWith((ETH / 10n).toString(16))).toBe(true);
    expect(rpc.sent).toHaveLength(0);
  });
  it("slippage above the stock router's limit is a usage error", async () => {
    await expect(capture(() => runStocksSwap([...buy(), "--from", SENDER, "--slippage", "20", "--accept-high-slippage"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
});
