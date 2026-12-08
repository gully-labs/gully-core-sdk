// SPDX-License-Identifier: MIT
/**
 * `gullycore orders place|list|cancel|withdraw` and `gullycore dca create|list|cancel`.
 *
 * LIMIT ORDERS (`GullyCoreRangeOrders`). A sell rests in a Gully Core CL pool as liquidity in one tick-spacing
 * range on the far side of the price. When the pool's price crosses the level, anyone may execute the level and
 * earn the tips its makers left; the maker then withdraws the proceeds. Before the fill the maker may cancel and
 * gets everything back. A fill can be MISSED: if the price crosses and comes back before anyone executes, the
 * order converts back and keeps waiting. Limit orders are not available on launch pools.
 *
 * DCA (`GullyCoreDCA`). A plan escrows `slices x (amount + tip)` of the input currency and swaps one slice
 * through ONE pool you name every `interval` seconds, whenever anyone executes a due slice. A slice whose output
 * is under the plan's price bound reverts and waits. The owner may cancel at any time and gets the rest back.
 *
 * Both contracts' addresses come from the SDK's address book (`rangeOrders`, `dca`); a chain whose record has
 * none answers "No limit orders on this chain yet". Approvals are exact and go to the orders contract itself.
 * Every write is simulated first and can be printed (`--print`), dry run (`--dry-run`) or written as a Safe
 * Transaction Builder file (`--safe-batch`). The orders contracts are not audited: placing and creating say so.
 */

import { buildErc20Approve, readErc20Allowance } from "@gullylabs/core-sdk/lock";
import {
  DCA_ABI,
  DCA_MAX_SLICES,
  DCA_MIN_INTERVAL,
  OrdersInputError,
  RANGE_ORDERS_ABI,
  buildCancelDca,
  buildCancelLimitOrder,
  buildCreateDca,
  buildPlaceLimitOrder,
  buildWithdrawLimitOrder,
  dcaEscrow,
  minOutFromPriceX96,
  minPriceX96FromBound,
  minPriceX96FromSpot,
  priceToTick,
  readMakerOrders,
  readOrder,
  readOwnerPlans,
  readPlan,
  snapLimitLevel,
  tickToPrice,
  type DcaPlanState,
  type MakerOrder,
} from "@gullylabs/core-sdk/orders";
import { erc20Abi, getAddress, isAddress, type Abi, type Address } from "viem";

import { API_FLAGS, apiBase } from "../lib/api.js";
import { bpsPercent, formatUnitsTrim, humanSeconds, parseIntStrict, parsePercentBps, parseUnitsExact } from "../lib/amounts.js";
import { ui } from "../lib/brand.js";
import { CHAIN_FLAGS, assertLiveChain, requireDeployment, resolveChain, type ChainContext } from "../lib/chain.js";
import { helpText, parseCommand, requireFlag, type CommandSpec } from "../lib/command.js";
import { assertMayWrite, flowExit, runFlow, type FlowResult, type FlowTx } from "../lib/flow.js";
import type { Output } from "../lib/output.js";
import { assertPoolId, findPool, readPoolState, type PoolRecord } from "../lib/pools.js";
import { rangeNote, scanRange, scanned } from "../lib/scan.js";
import { canPrompt } from "../lib/prompt.js";
import { resolveToken, type ResolvedToken } from "../lib/tokens.js";
import { SIGNER_FLAGS, resolveSigner, signModeOf, type Signer } from "../lib/tx.js";
import { EXIT, UsageError, UserError } from "../util/log.js";

/** Said once on `orders place` and `dca create`, and carried in their JSON as `notice`. */
export const ORDERS_NOT_AUDITED = "The limit-order and DCA contracts are not audited.";

const ORDER_ABIS: readonly Abi[] = [RANGE_ORDERS_ABI as unknown as Abi, erc20Abi as unknown as Abi];
const DCA_ABIS: readonly Abi[] = [DCA_ABI as unknown as Abi, erc20Abi as unknown as Abi];

const SCAN_FLAGS = {
  "from-block": { kind: "string", describe: "scan the contract's logs from this block; default: the last 400 log windows (about 2,000,000 blocks), never before Gully Core's deployment", placeholder: "<n>" },
} as const;

/* ------------------------------------------------------------------ specs --- */

export const ORDERS_PLACE_SPEC: CommandSpec = {
  name: "orders place",
  summary: "place a limit order: sell one currency of a CL pool once the price reaches a level",
  usage: "gullycore orders place <poolId> --sell <token> --amount <n> (--price <p> | --tick <t>) --chain <chain> [--tip <n>] [signing]",
  bytes32Positional: true,
  flags: {
    ...CHAIN_FLAGS,
    ...API_FLAGS,
    sell: { kind: "string", describe: "the currency you sell: native, a symbol from the address book, or its address", placeholder: "<token>" },
    amount: { kind: "string", describe: "how much you sell, in whole units", placeholder: "<n>" },
    price: { kind: "string", describe: "the level as a price: one currency0 in currency1 (whole units); snapped away from the price", placeholder: "<p>" },
    tick: { kind: "string", describe: "the level as a tick instead of a price; snapped away from the price", placeholder: "<t>" },
    tip: { kind: "string", describe: "left for whoever executes the fill, in the sold currency; default 0", placeholder: "<n>" },
    ...SIGNER_FLAGS,
  },
  examples: ["gullycore orders place 0x<poolId> --sell WETH --amount 0.01 --price 2500 --chain gully-testnet --dry-run --from 0x…"],
};

export const ORDERS_LIST_SPEC: CommandSpec = {
  name: "orders list",
  summary: "the limit orders an address placed: resting, filled (ready to withdraw), closed",
  usage: "gullycore orders list --maker <address> --chain <chain> [--from-block <n>]",
  flags: { ...CHAIN_FLAGS, maker: { kind: "string", describe: "the address that placed the orders", placeholder: "<address>" }, ...SCAN_FLAGS },
  examples: ["gullycore orders list --maker 0x… --chain gully-testnet --json"],
};

export const ORDERS_CANCEL_SPEC: CommandSpec = {
  name: "orders cancel",
  summary: "cancel a limit order that has not filled; everything it holds goes back (the maker only)",
  usage: "gullycore orders cancel <orderId> --chain <chain> [--to <address>] [signing]",
  flags: { ...CHAIN_FLAGS, to: { kind: "string", describe: "where the tokens go; default: the sender", placeholder: "<address>" }, ...SIGNER_FLAGS },
  examples: ["gullycore orders cancel 12 --chain gully-testnet --dry-run --from 0x…"],
};

export const ORDERS_WITHDRAW_SPEC: CommandSpec = {
  name: "orders withdraw",
  summary: "take the proceeds of a filled limit order (the maker only)",
  usage: "gullycore orders withdraw <orderId> --chain <chain> [--to <address>] [signing]",
  flags: { ...CHAIN_FLAGS, to: { kind: "string", describe: "where the proceeds go; default: the sender", placeholder: "<address>" }, ...SIGNER_FLAGS },
  examples: ["gullycore orders withdraw 12 --chain gully-testnet --dry-run --from 0x…"],
};

export const DCA_CREATE_SPEC: CommandSpec = {
  name: "dca create",
  summary: "buy or sell in equal slices on a schedule through one pool you name (dollar-cost averaging)",
  usage: "gullycore dca create <poolId> --sell <token> --amount-per-slice <n> --slices <k> --every <duration> --chain <chain> [signing]",
  bytes32Positional: true,
  flags: {
    ...CHAIN_FLAGS,
    ...API_FLAGS,
    sell: { kind: "string", describe: "the currency each slice sells: native, a symbol from the address book, or its address", placeholder: "<token>" },
    "amount-per-slice": { kind: "string", describe: "how much each slice sells, in whole units", placeholder: "<n>" },
    slices: { kind: "string", describe: `how many slices (1 to ${DCA_MAX_SLICES})`, placeholder: "<k>" },
    every: { kind: "string", describe: `time between slices: 300, 5m, 1h, 1d (at least ${DCA_MIN_INTERVAL} s)`, placeholder: "<duration>" },
    "start-in": { kind: "string", describe: "wait this long before the first slice (5m, 1h); default: at once", placeholder: "<duration>" },
    "max-price-drop": { kind: "string", describe: "a slice reverts and waits when its price is this much worse than now; default 5%", placeholder: "<percent>" },
    "min-out-per-slice": { kind: "string", describe: "the least each slice may buy, in whole units of the other currency (instead of --max-price-drop; needed on a Bin pool)", placeholder: "<n>" },
    tip: { kind: "string", describe: "left per slice for whoever executes it, in the sold currency; default 0", placeholder: "<n>" },
    recipient: { kind: "string", describe: "who receives each slice's output; default: the sender", placeholder: "<address>" },
    ...SIGNER_FLAGS,
  },
  examples: ["gullycore dca create 0x<poolId> --sell USDC.e --amount-per-slice 5 --slices 10 --every 1d --chain gully-testnet --dry-run --from 0x…"],
};

export const DCA_LIST_SPEC: CommandSpec = {
  name: "dca list",
  summary: "an address's live DCA plans: slices left, when the next one is due, the price bound",
  usage: "gullycore dca list --owner <address> --chain <chain> [--from-block <n>]",
  flags: { ...CHAIN_FLAGS, owner: { kind: "string", describe: "the address that created the plans", placeholder: "<address>" }, ...SCAN_FLAGS },
  examples: ["gullycore dca list --owner 0x… --chain gully-testnet --json"],
};

export const DCA_CANCEL_SPEC: CommandSpec = {
  name: "dca cancel",
  summary: "stop a DCA plan; the rest of its escrow goes back (the owner only)",
  usage: "gullycore dca cancel <planId> --chain <chain> [--to <address>] [signing]",
  flags: { ...CHAIN_FLAGS, to: { kind: "string", describe: "where the rest goes; default: the sender", placeholder: "<address>" }, ...SIGNER_FLAGS },
  examples: ["gullycore dca cancel 3 --chain gully-testnet --dry-run --from 0x…"],
};

export const ORDERS_SPECS = [ORDERS_PLACE_SPEC, ORDERS_LIST_SPEC, ORDERS_CANCEL_SPEC, ORDERS_WITHDRAW_SPEC];
export const DCA_SPECS = [DCA_CREATE_SPEC, DCA_LIST_SPEC, DCA_CANCEL_SPEC];

/* ---------------------------------------------------------------- helpers --- */

function showHelp(spec: CommandSpec, out: { line(t: string): void }): number {
  out.line(helpText(spec));
  return 0;
}

function contractOf(ctx: ChainContext, which: "rangeOrders" | "dca"): Address {
  const d = requireDeployment(ctx) as { readonly rangeOrders?: Address | null; readonly dca?: Address | null };
  const a = d[which];
  if (a === undefined || a === null) {
    const what = which === "rangeOrders" ? "limit orders" : "DCA plans";
    throw new UserError(`No ${what} on this chain yet (${ctx.name})`, "gullycore chain list shows where Gully Core runs", EXIT.NO_DEPLOYMENT);
  }
  return a;
}

/** `300`, `90s`, `5m`, `1h`, `1d` in seconds. */
export function parseDuration(text: string, what: string): number {
  const m = /^(\d+)\s*(s|m|min|h|d)?$/i.exec(text.trim());
  if (m === null) throw new UsageError(`${what} is a duration: 300, 5m, 1h or 1d`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "s").toLowerCase();
  const mult = unit === "d" ? 86_400 : unit === "h" ? 3_600 : unit === "m" || unit === "min" ? 60 : 1;
  const s = n * mult;
  if (!Number.isSafeInteger(s)) throw new UsageError(`${what} is too long`);
  return s;
}

function idArg(text: string | undefined, what: string): bigint {
  if (text === undefined || !/^\d+$/.test(text) || BigInt(text) === 0n) throw new UsageError(`${what} must be a positive whole number`);
  return BigInt(text);
}

function addressFlag(text: string | undefined, flag: string, fallback: Address): Address {
  if (text === undefined) return fallback;
  if (!isAddress(text)) throw new UsageError(`${flag} is not an address`);
  return getAddress(text);
}

async function pairTokens(ctx: ChainContext, pool: PoolRecord): Promise<[ResolvedToken, ResolvedToken]> {
  return Promise.all([resolveToken(ctx, pool.key.currency0, "currency0"), resolveToken(ctx, pool.key.currency1, "currency1")]);
}

/** Which side of the pool the user sells: `true` = currency0. */
async function sellSide(ctx: ChainContext, text: string, t0: ResolvedToken, t1: ResolvedToken): Promise<boolean> {
  const t = await resolveToken(ctx, text, "--sell");
  if (t.address.toLowerCase() === t0.address.toLowerCase()) return true;
  if (t.address.toLowerCase() === t1.address.toLowerCase()) return false;
  throw new UsageError(`--sell ${t.symbol} is not in this pool`, `this pool trades ${t0.symbol} and ${t1.symbol}`);
}

/** The SDK's typed refusal as a usage error that names the input. */
function orderInput<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof OrdersInputError) throw new UserError(err.message, `input: ${err.field}`, EXIT.REFUSED);
    throw err;
  }
}

/** An exact ERC-20 approval to `spender` when the allowance is short; a native currency needs none. */
async function approvalStep(ctx: ChainContext, signer: Signer, token: ResolvedToken, spender: Address, amount: bigint, label: string): Promise<FlowTx | null> {
  if (token.native || amount === 0n) return null;
  if ((await readErc20Allowance(ctx.client, token.address, signer.address, spender)) >= amount) return null;
  return { label: `approve ${token.symbol} to ${label} (exact amount)`, tx: { chainId: ctx.chainId, from: signer.address, ...buildErc20Approve({ token: token.address, spender, amount }) } };
}

const REVERT_WORDS: Readonly<Record<string, string>> = {
  LaunchPoolNotSupported: "limit orders are not available on launch pools",
  OrderInRange: "the price is already at that level; a limit order rests beyond the price",
  NotMaker: "only the address that placed the order can do that",
  NotOwner: "only the plan's owner can do that",
  AlreadyFilled: "the order has filled: withdraw it instead",
  NotFilled: "the order has not filled yet: cancel it instead, or wait",
  WrongPoolManager: "that pool is not on Gully Core's pool managers",
  WrongValue: "the native amount sent does not match the order",
};

function explainRefusal(out: Output, r: FlowResult): string | null {
  if (r.ok) return null;
  const error = [...r.simulations].reverse().find((s) => s.ok === false)?.error ?? "";
  const name = Object.keys(REVERT_WORDS).find((n) => error.includes(n));
  if (name === undefined) return null;
  const words = REVERT_WORDS[name] as string;
  out.line(`In plain words: ${words}.`);
  return words;
}

async function protocolFee(ctx: ChainContext, address: Address, abi: Abi): Promise<number | null> {
  try {
    return Number(await ctx.client.readContract({ address, abi, functionName: "protocolFeeBps" }));
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------- limit orders --- */

export async function runOrdersPlace(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, ORDERS_PLACE_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(ORDERS_PLACE_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const address = contractOf(ctx, "rangeOrders");
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  const priceFlag = cmd.str("price");
  const tickFlag = cmd.str("tick");
  if ((priceFlag === undefined) === (tickFlag === undefined)) throw new UsageError("name the level: exactly one of --price <p> or --tick <t>");
  await assertLiveChain(ctx);
  const pool = await findPool(ctx, apiBase(cmd.str("api")), assertPoolId(cmd.args.positionals[0] ?? ""));
  if (pool.kind !== "CL") throw new UserError("limit orders rest in CL pools only; that is a Bin pool", undefined, EXIT.REFUSED);
  const [t0, t1] = await pairTokens(ctx, pool);
  const zeroForOne = await sellSide(ctx, requireFlag(cmd, "sell"), t0, t1);
  const sold = zeroForOne ? t0 : t1;
  const bought = zeroForOne ? t1 : t0;
  const amountIn = parseUnitsExact(requireFlag(cmd, "amount"), sold.decimals, "--amount");
  if (amountIn === 0n) throw new UsageError("--amount must be above zero");
  const tip = parseUnitsExact(cmd.str("tip") ?? "0", sold.decimals, "--tip");
  const state = await readPoolState(ctx, pool);
  if (state.kind !== "CL") throw new UserError("limit orders rest in CL pools only");
  let target: number;
  if (tickFlag !== undefined) {
    if (!/^-?\d+$/.test(tickFlag)) throw new UsageError("--tick is a whole number");
    target = Number(tickFlag);
  } else {
    const p = Number(priceFlag);
    if (!Number.isFinite(p) || p <= 0) throw new UsageError("--price is a positive number: one currency0 in currency1");
    target = orderInput(() => {
      try {
        return priceToTick(p, t0.decimals, t1.decimals);
      } catch (e) {
        throw new OrdersInputError("price", e instanceof Error ? e.message : String(e));
      }
    });
  }
  const snap = snapLimitLevel({ targetTick: target, tickSpacing: state.tickSpacing, currentTick: state.tick, sellCurrency0: zeroForOne });
  if ("error" in snap) {
    throw new UserError(snap.error, zeroForOne ? `selling ${t0.symbol} rests ABOVE the price: give a higher price` : `selling ${t1.symbol} rests BELOW the price: give a lower price`, EXIT.REFUSED);
  }
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const d = requireDeployment(ctx);
  const call = orderInput(() =>
    buildPlaceLimitOrder({
      address,
      key: pool.key,
      tickLower: snap.tickLower,
      zeroForOne,
      amountIn,
      tip,
      currentTick: state.tick,
      clPoolManager: d.clPoolManager,
      launchGuards: [d.launchGuardHook, d.launchpadV2?.clLaunchGuardHook].filter((a): a is Address => typeof a === "string"),
    }),
  );
  const feeBps = await protocolFee(ctx, address, RANGE_ORDERS_ABI as unknown as Abi);
  const levelLow = tickToPrice(snap.tickLower, t0.decimals, t1.decimals);
  const levelHigh = tickToPrice(snap.tickUpper, t0.decimals, t1.decimals);
  const spot = tickToPrice(state.tick, t0.decimals, t1.decimals);
  const txs: FlowTx[] = [];
  const approve = await approvalStep(ctx, signer, sold, address, amountIn + tip, "the limit-order contract");
  if (approve !== null) txs.push(approve);
  txs.push({ label: "place the order", tx: { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value }, afterPrevious: txs.length > 0 });
  out.line(ui.bold("Review"));
  out.rows([
    ["Pool", `${pool.poolId} (${t0.symbol}/${t1.symbol})`],
    ["Sell", `${formatUnitsTrim(amountIn, sold.decimals)} ${sold.symbol} for ${bought.symbol}`],
    ["Price now", `1 ${t0.symbol} = ${spot.toPrecision(6)} ${t1.symbol} (tick ${state.tick})`],
    ["Fills between", `1 ${t0.symbol} = ${levelLow.toPrecision(6)} and ${levelHigh.toPrecision(6)} ${t1.symbol} (ticks ${snap.tickLower} to ${snap.tickUpper})`],
    ["Tip", tip === 0n ? "none: you may need to execute the fill yourself" : `${formatUnitsTrim(tip, sold.decimals)} ${sold.symbol} to whoever executes the fill`],
    ["Fee", feeBps === null ? "read from the contract at the fill" : `${bpsPercent(feeBps)} of the proceeds, fixed into the order now`],
    ["Missed fills", "if the price crosses and comes back before anyone executes, the order converts back and keeps waiting"],
  ]);
  out.line(ORDERS_NOT_AUDITED);
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This places a limit order selling ${sold.symbol}.`, expected: "place" };
  const r = await runFlow(out, ctx, signer, txs, confirm, ORDER_ABIS);
  const reason = explainRefusal(out, r);
  out.result("orders place", {
    chainId: ctx.chainId,
    txs: txs.map((t) => t.tx),
    result: { ...r, contract: address, poolId: pool.poolId, zeroForOne, sell: sold.symbol, amountIn, tip, tickLower: snap.tickLower, tickUpper: snap.tickUpper, currentTick: state.tick, feeBps, notice: ORDERS_NOT_AUDITED, reason },
  });
  return flowExit(r);
}

const STATUS_WORDS: Readonly<Record<string, string>> = {
  resting: "waiting for the price (a missed fill waits again here)",
  filled: "filled: ready to withdraw",
  closed: "cancelled or withdrawn",
};

export async function runOrdersList(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, ORDERS_LIST_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(ORDERS_LIST_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const address = contractOf(ctx, "rangeOrders");
  const makerText = requireFlag(cmd, "maker", "the address that placed the orders");
  if (!isAddress(makerText)) throw new UsageError("--maker is not an address");
  const maker = getAddress(makerText);
  await assertLiveChain(ctx);
  const range = await scanRange(ctx, cmd.str("from-block"));
  const orders: MakerOrder[] = await scanned(ctx, () => readMakerOrders(ctx.client, { address, maker, fromBlock: range.fromBlock, toBlock: range.toBlock, maxBlockRange: range.window }));
  if (orders.length === 0) out.line(`${maker} has placed no limit orders on ${ctx.name}.`);
  for (const o of orders) {
    out.line(`${ui.accent(`#${o.orderId}`)}  ${STATUS_WORDS[o.status] ?? o.status}  ${ui.muted(`level ${o.epoch?.tickLower ?? "?"} to ${o.epoch?.tickUpper ?? "?"}, sold raw ${o.placed.amountIn}, tip ${o.placed.tip}, fee ${bpsPercent(o.placed.feeBps)}`)}`);
  }
  out.line(rangeNote(range));
  out.result("orders list", { chainId: ctx.chainId, result: { contract: address, maker, orders, scannedFrom: range.fromBlock, scannedTo: range.toBlock, partial: range.partial } });
  return 0;
}

async function runOrderExit(argv: readonly string[], spec: CommandSpec, fn: "cancel" | "withdraw"): Promise<number> {
  const cmd = parseCommand(argv, spec);
  const out = cmd.out;
  if (cmd.help) return showHelp(spec, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const address = contractOf(ctx, "rangeOrders");
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  const orderId = idArg(cmd.args.positionals[0], "<orderId>");
  await assertLiveChain(ctx);
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const order = await readOrder(ctx.client, { address, orderId });
  if (order === null) throw new UserError(`order #${orderId} does not exist on ${ctx.name}, or was already ${fn === "cancel" ? "cancelled" : "withdrawn"}`, "gullycore orders list --maker <address> shows an address's orders");
  if (order.maker.toLowerCase() !== signer.address.toLowerCase()) throw new UserError(`order #${orderId} was placed by ${order.maker}, not ${signer.address}`, "only the maker can do this", EXIT.REFUSED);
  const to = addressFlag(cmd.str("to"), "--to", signer.address);
  const call = orderInput(() => (fn === "cancel" ? buildCancelLimitOrder({ address, orderId, to }) : buildWithdrawLimitOrder({ address, orderId, to })));
  out.line(ui.bold("Review"));
  out.rows([
    ["Order", `#${orderId}`],
    [fn === "cancel" ? "Cancel" : "Withdraw", fn === "cancel" ? "everything the order holds goes back" : "the proceeds, net of the fee fixed in the order"],
    ["To", to],
  ]);
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This ${fn === "cancel" ? "cancels" : "withdraws"} order #${orderId}.`, expected: fn };
  const r = await runFlow(out, ctx, signer, [{ label: `${fn} order #${orderId}`, tx: { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value } }], confirm, ORDER_ABIS);
  const reason = explainRefusal(out, r);
  out.result(`orders ${fn}`, { chainId: ctx.chainId, result: { ...r, contract: address, orderId, to, reason } });
  return flowExit(r);
}

export const runOrdersCancel = (argv: readonly string[]): Promise<number> => runOrderExit(argv, ORDERS_CANCEL_SPEC, "cancel");
export const runOrdersWithdraw = (argv: readonly string[]): Promise<number> => runOrderExit(argv, ORDERS_WITHDRAW_SPEC, "withdraw");

/* -------------------------------------------------------------------- DCA --- */

export async function runDcaCreate(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, DCA_CREATE_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(DCA_CREATE_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const address = contractOf(ctx, "dca");
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  const slices = parseIntStrict(requireFlag(cmd, "slices"), "--slices", 1, DCA_MAX_SLICES);
  const interval = parseDuration(requireFlag(cmd, "every"), "--every");
  if (interval < DCA_MIN_INTERVAL) throw new UsageError(`--every is at least ${DCA_MIN_INTERVAL} seconds`);
  const startIn = cmd.str("start-in") === undefined ? 0 : parseDuration(cmd.str("start-in") as string, "--start-in");
  const minOutFlag = cmd.str("min-out-per-slice");
  const dropFlag = cmd.str("max-price-drop");
  if (minOutFlag !== undefined && dropFlag !== undefined) throw new UsageError("--min-out-per-slice and --max-price-drop are exclusive");
  await assertLiveChain(ctx);
  const pool = await findPool(ctx, apiBase(cmd.str("api")), assertPoolId(cmd.args.positionals[0] ?? ""));
  const [t0, t1] = await pairTokens(ctx, pool);
  const zeroForOne = await sellSide(ctx, requireFlag(cmd, "sell"), t0, t1);
  const sold = zeroForOne ? t0 : t1;
  const bought = zeroForOne ? t1 : t0;
  const amountPerSlice = parseUnitsExact(requireFlag(cmd, "amount-per-slice"), sold.decimals, "--amount-per-slice");
  if (amountPerSlice === 0n) throw new UsageError("--amount-per-slice must be above zero");
  const tipPerSlice = parseUnitsExact(cmd.str("tip") ?? "0", sold.decimals, "--tip");
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const recipient = addressFlag(cmd.str("recipient"), "--recipient", signer.address);
  const state = await readPoolState(ctx, pool);
  let minPriceX96: bigint;
  let dropBps: number | null = null;
  if (minOutFlag !== undefined) {
    const minOut = parseUnitsExact(minOutFlag, bought.decimals, "--min-out-per-slice");
    if (minOut === 0n) throw new UsageError("--min-out-per-slice must be above zero");
    minPriceX96 = orderInput(() => minPriceX96FromBound({ amountPerSlice, minOutPerSlice: minOut }));
  } else {
    if (state.kind !== "CL") throw new UsageError("on a Bin pool, name the bound with --min-out-per-slice");
    dropBps = dropFlag === undefined ? 500 : parsePercentBps(dropFlag, "--max-price-drop", 9_999);
    const bps = dropBps;
    minPriceX96 = orderInput(() => minPriceX96FromSpot({ sqrtPriceX96: state.sqrtPriceX96, zeroForOne, toleranceBps: bps }));
  }
  const now = (await ctx.client.getBlock()).timestamp;
  const startAt = startIn === 0 ? 0n : now + BigInt(startIn);
  const first = startIn === 0 ? now : startAt;
  /* An hour of slack after the last slice, so a slice that waits for its price is not cut off at once. */
  const deadline = first + BigInt(interval) * BigInt(slices - 1) + 3_600n;
  const d = requireDeployment(ctx);
  const call = orderInput(() =>
    buildCreateDca({
      address,
      key: pool.key,
      zeroForOne,
      amountPerSlice,
      tipPerSlice,
      slices,
      interval,
      startAt,
      deadline,
      minPriceX96,
      recipient,
      now,
      poolManagers: [d.clPoolManager, d.binPoolManager].filter((a): a is Address => typeof a === "string"),
    }),
  );
  const escrow = dcaEscrow({ slices, amountPerSlice, tipPerSlice });
  const feeBps = await protocolFee(ctx, address, DCA_ABI as unknown as Abi);
  const txs: FlowTx[] = [];
  const approve = await approvalStep(ctx, signer, sold, address, escrow, "the DCA contract");
  if (approve !== null) txs.push(approve);
  txs.push({ label: "create the plan", tx: { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value }, afterPrevious: txs.length > 0 });
  out.line(ui.bold("Review"));
  out.rows([
    ["Pool", `${pool.poolId} (${t0.symbol}/${t1.symbol}, ${pool.kind})`],
    ["Each slice", `sells ${formatUnitsTrim(amountPerSlice, sold.decimals)} ${sold.symbol} for ${bought.symbol}`],
    ["Schedule", `${slices} slices, one every ${humanSeconds(interval)}, ${startIn === 0 ? "the first at once" : `the first in ${humanSeconds(startIn)}`}`],
    ["Price bound", `each slice buys at least ${formatUnitsTrim(minOutFromPriceX96(amountPerSlice, minPriceX96), bought.decimals)} ${bought.symbol}${dropBps === null ? "" : ` (${bpsPercent(dropBps)} under the price now)`}; under it the slice waits`],
    ["Escrow now", `${formatUnitsTrim(escrow, sold.decimals)} ${sold.symbol} (slices x (amount + tip)); cancel returns what is left`],
    ["Tip", tipPerSlice === 0n ? "none: you may need to execute slices yourself" : `${formatUnitsTrim(tipPerSlice, sold.decimals)} ${sold.symbol} per slice to whoever executes it`],
    ["Fee", feeBps === null ? "read from the contract" : `${bpsPercent(feeBps)} of each slice's output, fixed into the plan now`],
    ["Recipient", recipient],
  ]);
  out.line(ORDERS_NOT_AUDITED);
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This creates a DCA plan selling ${sold.symbol}.`, expected: "create" };
  const r = await runFlow(out, ctx, signer, txs, confirm, DCA_ABIS);
  const reason = explainRefusal(out, r);
  out.result("dca create", {
    chainId: ctx.chainId,
    txs: txs.map((t) => t.tx),
    result: { ...r, contract: address, poolId: pool.poolId, zeroForOne, sell: sold.symbol, amountPerSlice, tipPerSlice, slices, interval, startAt, deadline, minPriceX96, escrow, recipient, feeBps, notice: ORDERS_NOT_AUDITED, reason },
  });
  return flowExit(r);
}

export async function runDcaList(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, DCA_LIST_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(DCA_LIST_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const address = contractOf(ctx, "dca");
  const ownerText = requireFlag(cmd, "owner", "the address that created the plans");
  if (!isAddress(ownerText)) throw new UsageError("--owner is not an address");
  const owner = getAddress(ownerText);
  await assertLiveChain(ctx);
  const range = await scanRange(ctx, cmd.str("from-block"));
  const plans: DcaPlanState[] = await scanned(ctx, () => readOwnerPlans(ctx.client, { address, owner, fromBlock: range.fromBlock, toBlock: range.toBlock, maxBlockRange: range.window }));
  const now = (await ctx.client.getBlock()).timestamp;
  if (plans.length === 0) out.line(`${owner} has no live DCA plans on ${ctx.name}.`);
  for (const p of plans) {
    const due = p.nextAt <= now ? "due now" : `next in ${humanSeconds(Number(p.nextAt - now))}`;
    out.line(`${ui.accent(`#${p.planId}`)}  ${p.slicesLeft} slices left, ${due}  ${ui.muted(`raw ${p.amountPerSlice} per slice every ${humanSeconds(p.interval)}, at least raw ${p.minOutPerSlice} out`)}`);
  }
  out.line(rangeNote(range));
  out.result("dca list", { chainId: ctx.chainId, result: { contract: address, owner, plans, scannedFrom: range.fromBlock, scannedTo: range.toBlock, partial: range.partial } });
  return 0;
}

export async function runDcaCancel(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, DCA_CANCEL_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(DCA_CANCEL_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const address = contractOf(ctx, "dca");
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  const planId = idArg(cmd.args.positionals[0], "<planId>");
  await assertLiveChain(ctx);
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const plan = await readPlan(ctx.client, { address, planId });
  if (plan === null) throw new UserError(`plan #${planId} is not live on ${ctx.name}: it never existed, was cancelled, or ran its last slice`);
  if (plan.owner.toLowerCase() !== signer.address.toLowerCase()) throw new UserError(`plan #${planId} belongs to ${plan.owner}, not ${signer.address}`, "only the owner can cancel", EXIT.REFUSED);
  const to = addressFlag(cmd.str("to"), "--to", signer.address);
  const call = orderInput(() => buildCancelDca({ address, planId, to }));
  out.line(ui.bold("Review"));
  out.rows([
    ["Plan", `#${planId}, ${plan.slicesLeft} slices left`],
    ["Cancel", "the rest of the escrow (amounts and tips of the slices left) goes back"],
    ["To", to],
  ]);
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This cancels DCA plan #${planId}.`, expected: "cancel" };
  const r = await runFlow(out, ctx, signer, [{ label: `cancel plan #${planId}`, tx: { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value } }], confirm, DCA_ABIS);
  const reason = explainRefusal(out, r);
  out.result("dca cancel", { chainId: ctx.chainId, result: { ...r, contract: address, planId, to, reason } });
  return flowExit(r);
}

/* ------------------------------------------------------------- dispatchers --- */

async function group(argv: readonly string[], name: string, specs: readonly CommandSpec[], subs: Readonly<Record<string, (a: readonly string[]) => Promise<number>>>): Promise<number> {
  const [sub, ...rest] = argv;
  const run = sub === undefined ? undefined : subs[sub];
  if (run !== undefined) return run(rest);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    const cmd = parseCommand([], { name, summary: "", usage: "", flags: {} });
    cmd.out.line(specs.map(helpText).join("\n\n"));
    return sub === undefined ? EXIT.USAGE : 0;
  }
  throw new UsageError(`unknown ${name} command "${sub}"`, `gullycore ${name} ${Object.keys(subs).join(" | ")}`);
}

export function runOrders(argv: readonly string[]): Promise<number> {
  return group(argv, "orders", ORDERS_SPECS, { place: runOrdersPlace, list: runOrdersList, cancel: runOrdersCancel, withdraw: runOrdersWithdraw });
}

export function runDca(argv: readonly string[]): Promise<number> {
  return group(argv, "dca", DCA_SPECS, { create: runDcaCreate, list: runDcaList, cancel: runDcaCancel });
}
