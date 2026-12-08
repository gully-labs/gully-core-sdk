import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { commandTree } from "../src/commands/completion.js";
import { ROUTER_FEE_RULE, ROUTER_SPECS, isGullyCoreSource, runRouter, runRouterQuote, runRouterSwap, runRouterVenues, servedChainsText } from "../src/commands/router.js";
import { EXIT } from "../src/util/log.js";
import { BOOK, SENDER, TOKEN_A, TOKEN_B, stockChain } from "./helpers/fixture.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

let rpc: Rpc;
let dir: string;
const parse = (s: string): any => JSON.parse(s);
const testnet = (): string[] => ["--chain", "485590", "--rpc", rpc.url, "--api", rpc.url];
const base = (): string[] => ["--chain", "8453", "--rpc", rpc.url, "--api", rpc.url];
const trade = (): string[] => ["--in", TOKEN_A, "--out", TOKEN_B, "--amount", "1", ...testnet()];

const FILL_ROUTER = "0x7577000000000000000000000000000000000001";
const SOURCES = {
  chainId: 8453,
  routers: { universalRouter: "0x1111111111111111111111111111111111111111", fillRouter: FILL_ROUTER },
  sources: [
    { id: "GULLYCORE_INFINITY_CL", name: "Gully Core", kind: "gullycore-cl", execution: "gullycore-universal-router", target: "0x1111111111111111111111111111111111111111", enabled: true },
    { id: "UNISWAP_V3", name: "Uniswap v3", kind: "v3", execution: "gullycore-fill-router", target: FILL_ROUTER, enabled: true },
    { id: "AERODROME", name: "Aerodrome", kind: "slipstream", execution: "gullycore-fill-router", target: FILL_ROUTER, enabled: false, reason: "paused by the operator" },
  ],
};
const FEE_CONFIG = { configured: true, readFrom: FILL_ROUTER, blockNumber: "1", feeBps: 15, pending: null, maxFeeBps: 30, gullycorePoolFeeBps: 0 };

const QUOTE = {
  requestId: "r",
  chainId: 485590,
  tokenIn: TOKEN_A,
  tokenOut: TOKEN_B,
  amountIn: "1000000000000000000",
  amountOut: "990000000000000000",
  minAmountOut: "985050000000000000",
  slippageBps: 50,
  priceImpactBps: 12,
  gasEstimate: "150000",
  gasCostNative: "1000",
  gasAdjusted: false,
  protocolFee: { bps: 0, amount: "0", currency: TOKEN_A, budget: "0", refund: "0", exempt: true, readFrom: null },
  route: { source: "GULLYCORE_INFINITY_CL", execution: "gullycore-universal-router", to: BOOK.universalRouter, legs: [] },
  quotedAt: 1,
  expiresAt: 2,
  blockNumber: "5000",
  diagnostics: [],
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gullycore-router-"));
  process.env["GULLYCORE_CONFIG"] = join(dir, "config.json");
});
afterAll(() => {
  delete process.env["GULLYCORE_CONFIG"];
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  rpc = await startMock();
  stockChain(rpc);
});
afterEach(async () => {
  await rpc.stop();
});

describe("gullycore router: shape", () => {
  it("has help, a completion entry and a route for every subcommand; an unknown one is a usage error", async () => {
    expect(ROUTER_SPECS.map((s) => s.name)).toEqual(["router venues", "router quote", "router swap"]);
    expect(Object.keys(commandTree()["router"]?.subs ?? {})).toEqual(["venues", "quote", "swap"]);
    expect(commandTree()["router"]?.subs["swap"]).toContain("--dry-run");
    for (const sub of ["venues", "quote", "swap"]) {
      const r = await capture(() => runRouter([sub, "--help"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`gullycore router ${sub}`);
    }
    const none = await capture(() => runRouter([]));
    expect(none.code).toBe(EXIT.USAGE);
    expect(none.stdout).toContain("gullycore router venues");
    await expect(capture(() => runRouter(["bridge"]))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
  it("knows a Gully Core source from another venue by how the trade is executed", () => {
    expect(isGullyCoreSource({ kind: "gullycore-bin", execution: "gullycore-universal-router" })).toBe(true);
    expect(isGullyCoreSource({ kind: "v3", execution: "gullycore-fill-router" })).toBe(false);
  });
});

describe("gullycore router venues", () => {
  it("lists each venue with its state and the fee read from the fill router", async () => {
    rpc.api("/v1/chains/8453/sources", SOURCES);
    rpc.api("/v1/chains/8453/fee-config", FEE_CONFIG);
    const r = await capture(() => runRouterVenues(base()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("3 venues on Base");
    expect(r.stdout).toMatch(/Gully Core .*on .*0% Gully fee/);
    expect(r.stdout).toMatch(/Uniswap v3 .*on .*0\.15% Gully fee \(read from the fill router\)/);
    expect(r.stdout).toContain("off: paused by the operator");
    expect(r.stdout).toContain("Fee rule: 0% Gully fee on Gully Core pools, 0.15% on other venues (read from the fill router).");
    expect(r.stdout).not.toMatch(/[–—]/);
    /* the API is the only thing asked: no chain read */
    expect(rpc.calls).toHaveLength(0);
  });
  it("--json: one document with stable names", async () => {
    rpc.api("/v1/chains/8453/sources", SOURCES);
    rpc.api("/v1/chains/8453/fee-config", { ...FEE_CONFIG, feeBps: 10 });
    const r = await capture(() => runRouterVenues([...base(), "--json"]));
    const doc = parse(r.stdout);
    expect(doc.command).toBe("router venues");
    expect(doc.chainId).toBe(8453);
    expect(doc.result.mode).toBe("gully-core-and-other-venues");
    expect(doc.result.venues.map((v: any) => [v.id, v.enabled, v.gullyCore, v.feeBps])).toEqual([
      ["GULLYCORE_INFINITY_CL", true, true, 0],
      ["UNISWAP_V3", true, false, 10],
      ["AERODROME", false, false, 10],
    ]);
    expect(doc.result.venues[2].reason).toBe("paused by the operator");
    expect(doc.result.fee).toMatchObject({ gullyCorePoolsBps: 0, otherVenuesBps: 10, source: "fill-router", readFrom: FILL_ROUTER });
  });
  it("falls back to the rule's text when the fee cannot be read, and says so", async () => {
    rpc.api("/v1/chains/8453/sources", SOURCES);
    const r = await capture(() => runRouterVenues(base()));
    expect(r.stdout).toContain(`Fee rule: ${ROUTER_FEE_RULE}.`);
    expect(r.stdout).toContain("could not be read just now");
    const j = parse((await capture(() => runRouterVenues([...base(), "--json"]))).stdout);
    expect(j.result.fee).toMatchObject({ otherVenuesBps: 15, source: "rule", readFrom: null });
  });
  it("a chain with only Gully Core pools says no routed fee applies", async () => {
    rpc.api("/v1/chains/485590/sources", { routers: { universalRouter: BOOK.universalRouter, fillRouter: null }, sources: [SOURCES.sources[0]] });
    rpc.api("/v1/chains/485590/fee-config", { configured: false, readFrom: null, reason: "not configured" });
    const r = await capture(() => runRouterVenues(testnet()));
    expect(r.stdout).toContain("1 venue on");
    expect(r.stdout).toContain("Only Gully Core pools are routed on this chain");
  });
  it("a chain the router does not serve says so plainly, names the ones it serves, exit 3, and asks nothing", async () => {
    const run = capture(() => runRouterVenues(["--chain", "999", "--rpc", rpc.url, "--api", rpc.url]));
    await expect(run).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^The router does not serve this chain yet/), hint: expect.stringContaining("(8453)") });
    expect(servedChainsText()).toContain("(4663)");
    expect(rpc.calls).toHaveLength(0);
  });
  it("an API that does not know the chain reads as not served; an unreachable API is exit 5", async () => {
    rpc.apiError("/v1/chains/8453/sources", 404, "NOT_FOUND", "Unsupported chain");
    await expect(capture(() => runRouterVenues(base()))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
    await expect(capture(() => runRouterVenues(["--chain", "8453", "--api", "http://127.0.0.1:9"]))).rejects.toMatchObject({ exitCode: EXIT.NETWORK });
  });
});

describe("gullycore router quote / swap: the swap command, routed", () => {
  it("quote: a Gully Core pool route shows a 0% routed fee and the rule", async () => {
    rpc.api("/v1/chains/485590/quote", QUOTE);
    const r = await capture(() => runRouterQuote(trade()));
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Routed fee\s+0% on a Gully Core pool/);
    expect(r.stdout).toContain(`Fee rule: ${ROUTER_FEE_RULE}.`);
    expect(r.stdout).toContain("Minimum out");
  });
  it("quote: a fill at another venue shows the fee read from the fill router", async () => {
    rpc.api("/v1/chains/485590/quote", { ...QUOTE, protocolFee: { ...QUOTE.protocolFee, bps: 15, amount: "1500000000000000", exempt: false, readFrom: BOOK.universalRouter }, route: { ...QUOTE.route, source: "UNISWAP_V3", execution: "gullycore-fill-router" } });
    const r = await capture(() => runRouterQuote(trade()));
    expect(r.stdout).toMatch(/Routed fee\s+0\.15% on another venue \(read from the fill router\)/);
  });
  it("quote --json: exactly one document, the swap command's own", async () => {
    rpc.api("/v1/chains/485590/quote", QUOTE);
    const r = await capture(() => runRouterQuote([...trade(), "--json"]));
    const doc = parse(r.stdout);
    expect(doc.result.via).toBe("router");
    expect(doc.result.fees[0]).toEqual({ label: "Routed fee", value: "0% on a Gully Core pool" });
    expect(r.stderr).toContain("Fee rule");
  });
  it("--pool is not a routed trade: a usage error that points at gullycore swap", async () => {
    await expect(capture(() => runRouterQuote([...trade(), "--pool", `0x${"ab".repeat(32)}`]))).rejects.toMatchObject({ exitCode: EXIT.USAGE, hint: expect.stringContaining("gullycore swap quote --pool") });
    await expect(capture(() => runRouterSwap([...trade(), "--pool", `0x${"ab".repeat(32)}`, "--from", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.USAGE, hint: expect.stringContaining("gullycore swap exec --pool") });
  });
  it("an unserved chain is refused before the swap command runs", async () => {
    const args = ["--in", TOKEN_A, "--out", TOKEN_B, "--amount", "1", "--chain", "999", "--rpc", rpc.url, "--api", rpc.url];
    await expect(capture(() => runRouterQuote(args))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^The router does not serve this chain yet/) });
    await expect(capture(() => runRouterSwap([...args, "--from", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
    expect(rpc.calls).toHaveLength(0);
  });
  it("swap: prints the approvals the router wants, signs nothing", async () => {
    rpc.api("/v1/chains/485590/quote", QUOTE);
    rpc.apiError("/v1/chains/485590/swap", 409, "APPROVAL_REQUIRED", "approval needed", {
      approvals: [{ kind: "erc20-approve", token: TOKEN_A, spender: BOOK.permit2, to: TOKEN_A, data: "0x", amount: "1000000000000000000" }],
    });
    const r = await capture(() => runRouterSwap([...trade(), "--from", SENDER, "--json"]));
    const doc = parse(r.stdout);
    expect(doc.needsApproval).toBe(true);
    expect(doc.txs).toHaveLength(1);
    expect(rpc.sent).toHaveLength(0);
  });
  it("a router failure keeps its plain words", async () => {
    rpc.apiError("/v1/chains/485590/quote", 404, "NO_ROUTE", "no configured source can fill this trade");
    await expect(capture(() => runRouterQuote(trade()))).rejects.toThrow(/router: no configured source/);
  });
});
