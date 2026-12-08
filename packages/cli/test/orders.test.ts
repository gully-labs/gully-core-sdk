import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DCA_ABI, RANGE_ORDERS_ABI } from "@gullylabs/core-sdk/orders";
import { decodeFunctionData, erc20Abi, getAddress, type Address } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { commandTree } from "../src/commands/completion.js";
import { LAUNCHPAD_SPECS, runLaunchpad, runLaunchpadClaim, runLaunchpadEarnings } from "../src/commands/launchpad.js";
import {
  DCA_SPECS,
  ORDERS_NOT_AUDITED,
  ORDERS_SPECS,
  parseDuration,
  runDca,
  runDcaCancel,
  runDcaCreate,
  runDcaList,
  runOrders,
  runOrdersCancel,
  runOrdersList,
  runOrdersPlace,
  runOrdersWithdraw,
} from "../src/commands/orders.js";
import { EXIT } from "../src/util/log.js";
import { BOOK, KEY, POOL_ID, SENDER, TOKEN_A, stockChain } from "./helpers/fixture.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

const ORDERS = BOOK.rangeOrders as Address;
const DCA = BOOK.dca as Address;
const OTHER: Address = "0x9000000000000000000000000000000000000009";
const ETH = 10n ** 18n;

let rpc: Rpc;
const chain = (): string[] => ["--chain", "485590", "--rpc", rpc.url];
const chainApi = (): string[] => [...chain(), "--api", rpc.url];
const dry = ["--dry-run", "--from", SENDER];
const parse = (s: string): any => JSON.parse(s);

function order(maker: Address): Record<string, unknown> {
  return { maker, epochId: 3n, feeBps: 10, integratorBps: 0, integrator: "0x0000000000000000000000000000000000000000", liquidity: 10n ** 18n, tip: 0n, snap0X128: 0n, snap1X128: 0n };
}

function plan(owner: Address): Record<string, unknown> {
  return {
    owner,
    recipient: owner,
    zeroForOne: true,
    feeBps: 10,
    integratorBps: 0,
    integrator: "0x0000000000000000000000000000000000000000",
    interval: 3600,
    slicesLeft: 4,
    nextAt: 1_731_000_000n,
    deadline: 1_900_000_000n,
    amountPerSlice: ETH,
    tipPerSlice: 0n,
    minPriceX96: 1n << 95n,
    key: KEY,
  };
}

beforeEach(async () => {
  rpc = await startMock();
  stockChain(rpc);
  rpc.on(ORDERS, RANGE_ORDERS_ABI as never, "protocolFeeBps", 10);
  rpc.on(DCA, DCA_ABI as never, "protocolFeeBps", 10);
});
afterEach(async () => {
  await rpc.stop();
});

describe("routes, help and where they run", () => {
  it("every subcommand has help, a completion entry and a route; an unknown one is a usage error", async () => {
    const tree = commandTree();
    expect(Object.keys(tree["orders"]?.subs ?? {})).toEqual(["place", "list", "cancel", "withdraw"]);
    expect(Object.keys(tree["dca"]?.subs ?? {})).toEqual(["create", "list", "cancel"]);
    expect(Object.keys(tree["launchpad"]?.subs ?? {})).toEqual(["register", "settings", "show", "earnings", "claim"]);
    for (const [run, specs] of [[runOrders, ORDERS_SPECS], [runDca, DCA_SPECS]] as const) {
      for (const s of specs) {
        const r = await capture(() => run([s.name.split(" ")[1] as string, "--help"]));
        expect(r.code).toBe(0);
        expect(r.stdout).toContain(`gullycore ${s.name}`);
      }
    }
    for (const s of LAUNCHPAD_SPECS.filter((x) => ["launchpad earnings", "launchpad claim"].includes(x.name))) {
      const r = await capture(() => runLaunchpad([s.name.split(" ")[1] as string, "--help"]));
      expect(r.stdout).toContain(`gullycore ${s.name}`);
    }
    expect((await capture(() => runLaunchpad(["register", "--help"]))).stdout).toContain("gullycore site create");
    await expect(capture(() => runOrders(["burn"]))).rejects.toThrow(/unknown orders command/);
    await expect(capture(() => runDca(["burn"]))).rejects.toThrow(/unknown dca command/);
    await expect(capture(() => runLaunchpad(["burn"]))).rejects.toThrow(/unknown launchpad command/);
  });

  it("a chain whose record names no orders or DCA contract says so before any read", async () => {
    const none = ["--deployment", JSON.stringify({ rangeOrders: null, dca: null })];
    await expect(capture(() => runOrdersList([...chain(), ...none, "--maker", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^No limit orders on this chain yet/) });
    await expect(capture(() => runDcaList([...chain(), ...none, "--owner", SENDER]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^No DCA plans on this chain yet/) });
    expect(rpc.sent).toHaveLength(0);
  });

  it("durations", () => {
    expect(parseDuration("300", "x")).toBe(300);
    expect(parseDuration("5m", "x")).toBe(300);
    expect(parseDuration("2h", "x")).toBe(7200);
    expect(parseDuration("1d", "x")).toBe(86_400);
    expect(() => parseDuration("soon", "x")).toThrow(/duration/);
  });
});

describe("gullycore orders", () => {
  it("place: a sell of currency0 rests above the price; exact approval, then place; nothing sent on a dry run", async () => {
    stockChain(rpc, { allowance: 0n });
    const r = await capture(() => runOrdersPlace([POOL_ID, "--sell", TOKEN_A, "--amount", "2", "--price", "1.5", "--tip", "0.01", ...chainApi(), ...dry, "--json"]));
    expect(r.code).toBe(0);
    const doc = parse(r.stdout);
    expect(doc.result.notice).toBe(ORDERS_NOT_AUDITED);
    expect(doc.result.zeroForOne).toBe(true);
    expect(Number(doc.result.tickLower)).toBeGreaterThan(0);
    expect(Number(doc.result.tickLower) % 60).toBe(0);
    expect(doc.txs).toHaveLength(2);
    expect(decodeFunctionData({ abi: erc20Abi, data: doc.txs[0].data })).toMatchObject({ functionName: "approve", args: [ORDERS, 2n * ETH + ETH / 100n] });
    const place = decodeFunctionData({ abi: RANGE_ORDERS_ABI as never, data: doc.txs[1].data }) as { functionName: string; args: [{ amountIn: bigint; zeroForOne: boolean }] };
    expect(place.functionName).toBe("place");
    expect(place.args[0].amountIn).toBe(2n * ETH);
    expect(rpc.sent).toHaveLength(0);
  });

  it("place: a level on the wrong side of the price is refused, and a level is required once", async () => {
    await expect(capture(() => runOrdersPlace([POOL_ID, "--sell", TOKEN_A, "--amount", "1", "--price", "0.5", ...chainApi(), ...dry]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED });
    await expect(capture(() => runOrdersPlace([POOL_ID, "--sell", TOKEN_A, "--amount", "1", ...chainApi(), ...dry]))).rejects.toThrow(/exactly one of --price/);
    await expect(capture(() => runOrdersPlace([POOL_ID, "--sell", TOKEN_A, "--amount", "1", "--price", "2", "--tick", "120", ...chainApi(), ...dry]))).rejects.toThrow(/exactly one of --price/);
    expect(rpc.sent).toHaveLength(0);
  });

  it("place --safe-batch: approval and place in one Transaction Builder file from the Safe", async () => {
    stockChain(rpc, { allowance: 0n });
    const dir = mkdtempSync(join(tmpdir(), "gullycore-orders-"));
    try {
      const file = join(dir, "b.json");
      const r = await capture(() => runOrdersPlace([POOL_ID, "--sell", TOKEN_A, "--amount", "1", "--tick", "600", ...chainApi(), "--safe-batch", file]));
      expect(r.code).toBe(0);
      const b = JSON.parse(readFileSync(file, "utf8"));
      expect(b.chainId).toBe("485590");
      expect(b.transactions.map((t: { to: string }) => t.to)).toEqual([getAddress(TOKEN_A), ORDERS]);
      expect(rpc.sent).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("list: an address with no orders is an empty list, as JSON too", async () => {
    const r = await capture(() => runOrdersList([...chain(), "--maker", SENDER, "--json"]));
    expect(r.code).toBe(0);
    expect(parse(r.stdout).result).toMatchObject({ contract: ORDERS, maker: SENDER, orders: [] });
  });

  it("cancel and withdraw: the maker's call; anyone else is refused before any signature", async () => {
    rpc.on(ORDERS, RANGE_ORDERS_ABI as never, "getOrder", order(SENDER));
    for (const run of [runOrdersCancel, runOrdersWithdraw]) {
      const r = await capture(() => run(["7", ...chain(), ...dry, "--json"]));
      expect(r.code).toBe(0);
      const sim = parse(r.stdout);
      expect(sim.result.orderId).toBe("7");
      expect(sim.result.to).toBe(SENDER);
    }
    rpc.on(ORDERS, RANGE_ORDERS_ABI as never, "getOrder", order(OTHER));
    await expect(capture(() => runOrdersCancel(["7", ...chain(), ...dry]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED });
    await expect(capture(() => runOrdersCancel(["0", ...chain(), ...dry]))).rejects.toThrow(/positive whole number/);
    expect(rpc.sent).toHaveLength(0);
  });
});

describe("gullycore dca", () => {
  it("create: escrow approval, then create with the schedule and a price bound under the spot", async () => {
    stockChain(rpc, { allowance: 0n });
    const r = await capture(() => runDcaCreate([POOL_ID, "--sell", TOKEN_A, "--amount-per-slice", "1", "--slices", "4", "--every", "1h", ...chainApi(), ...dry, "--json"]));
    expect(r.code).toBe(0);
    const doc = parse(r.stdout);
    expect(doc.result.escrow).toBe((4n * ETH).toString());
    expect(doc.result.notice).toBe(ORDERS_NOT_AUDITED);
    expect(decodeFunctionData({ abi: erc20Abi, data: doc.txs[0].data })).toMatchObject({ functionName: "approve", args: [DCA, 4n * ETH] });
    const c = decodeFunctionData({ abi: DCA_ABI as never, data: doc.txs[1].data }) as { functionName: string; args: [{ slices: number; interval: number; minPriceX96: bigint; amountPerSlice: bigint }] };
    expect(c.functionName).toBe("create");
    expect(c.args[0].slices).toBe(4);
    expect(c.args[0].interval).toBe(3600);
    /* 5% under a 1:1 price, in Q96. */
    expect(c.args[0].minPriceX96).toBe(((1n << 96n) * 9500n) / 10000n);
    expect(rpc.sent).toHaveLength(0);
  });

  it("create: refuses a too-short interval, both bounds at once, and too many slices", async () => {
    const base = [POOL_ID, "--sell", TOKEN_A, "--amount-per-slice", "1", ...chainApi(), ...dry];
    await expect(capture(() => runDcaCreate([...base, "--slices", "3", "--every", "30"]))).rejects.toThrow(/at least 60 seconds/);
    await expect(capture(() => runDcaCreate([...base, "--slices", "3", "--every", "1h", "--min-out-per-slice", "1", "--max-price-drop", "5"]))).rejects.toThrow(/exclusive/);
    await expect(capture(() => runDcaCreate([...base, "--slices", "20000", "--every", "1h"]))).rejects.toThrow();
  });

  it("list and cancel: the owner's plan; another owner's plan is refused", async () => {
    const r = await capture(() => runDcaList([...chain(), "--owner", SENDER, "--json"]));
    expect(parse(r.stdout).result.plans).toEqual([]);
    rpc.on(DCA, DCA_ABI as never, "getPlan", plan(SENDER));
    const c = await capture(() => runDcaCancel(["2", ...chain(), ...dry, "--json"]));
    expect(c.code).toBe(0);
    expect(parse(c.stdout).result.planId).toBe("2");
    rpc.on(DCA, DCA_ABI as never, "getPlan", plan(OTHER));
    await expect(capture(() => runDcaCancel(["2", ...chain(), ...dry]))).rejects.toMatchObject({ exitCode: EXIT.REFUSED });
    expect(rpc.sent).toHaveLength(0);
  });
});

describe("gullycore launchpad earnings / claim: inputs", () => {
  it("refuses a missing or bad account and a bad Launchpad address before any read", async () => {
    await expect(capture(() => runLaunchpadEarnings([...chain()]))).rejects.toThrow(/--account must be an address/);
    await expect(capture(() => runLaunchpadEarnings([...chain(), "--account", "nope"]))).rejects.toThrow(/--account must be an address/);
    await expect(capture(() => runLaunchpadClaim([...chain(), "--from-block", "x", ...dry]))).rejects.toThrow();
  });
});
