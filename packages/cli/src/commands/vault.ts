// SPDX-License-Identifier: MIT
/**
 * `gullycore vault list|info|pools|create|deposit|withdraw|harvest|rebalance`.
 *
 * A managed vault holds one CL position pair (a base range and a limit range) for its depositors and rebalances
 * from a TWAP. This command reads the vaults a chain's factory made and the pools that can carry one, makes a
 * new one, deposits, withdraws pro rata, and sends the two permissionless upkeep calls. Approvals are exact and
 * go to the vault itself (it pulls the tokens; Permit2 is not involved).
 *
 * The vault contracts are not audited; `create` and `deposit` say so once. A vault's settings are frozen at
 * creation: `create` prints them and says they cannot be changed afterwards.
 *
 * `create` pays the factory's creation fee and makes the sender the curator; the vault address is fixed by the
 * sender and the salt, so the same command run twice with the same `--salt` cannot make two vaults.
 */

import { poolKeyToId, readCLPoolKeyParameters } from "@gullylabs/core-sdk";
import { buildErc20Approve, readErc20Allowance } from "@gullylabs/core-sdk/lock";
import { formatUsdAmount, resolveNativeUsd } from "@gullylabs/core-sdk";
import {
  MANAGED_VAULT_ABI,
  VAULT_FACTORY_ABI,
  VAULT_MAX_COOLDOWN,
  VAULT_MAX_CURATOR_FEE_BPS,
  VAULT_MAX_DEVIATION,
  VAULT_MAX_TWAP_WINDOW,
  VAULT_MAX_WIDTH,
  VaultInputError,
  buildCreateVault,
  buildDeposit,
  buildDepositInitial,
  buildVaultCall,
  buildWithdraw,
  decodeVaultCreated,
  defaultVaultConfig,
  predictVaultAddress,
  readFactoryFees,
  readOracleHook,
  readVault,
  readVaultAddresses,
  readVaultCreateContext,
  readVaultTwap,
  sharesForAmounts,
  validateVaultConfig,
  vaultCreateSafeValue,
  vaultKeyProblem,
  vaultPoolChoices,
  withSlippage,
  type VaultConfig,
  type VaultState,
} from "@gullylabs/core-sdk/vaults";
import { randomBytes } from "node:crypto";
import { erc20Abi, getAddress, isAddress, type Abi, type Address, type Hex } from "viem";

import { API_FLAGS, apiBase } from "../lib/api.js";
import { bpsPercent, formatUnitsTrim, humanSeconds, parseIntStrict, parseUnitsExact } from "../lib/amounts.js";
import { ui } from "../lib/brand.js";
import { CHAIN_FLAGS, assertLiveChain, requireDeployment, resolveChain, type ChainContext } from "../lib/chain.js";
import { helpText, parseCommand, requireFlag, type CommandSpec } from "../lib/command.js";
import { loadConfig } from "../lib/config.js";
import { assertMayWrite, flowExit, runFlow, type FlowResult, type FlowTx } from "../lib/flow.js";
import type { Output } from "../lib/output.js";
import { apiPools, assertPoolId, findPool, readPoolState, scanPools, type PoolRecord } from "../lib/pools.js";
import { canPrompt } from "../lib/prompt.js";
import { SLIPPAGE_FLAGS, slippageBps } from "../lib/slippage.js";
import { resolveToken, type ResolvedToken } from "../lib/tokens.js";
import { SIGNER_FLAGS, resolveSigner, signModeOf } from "../lib/tx.js";
import { EXIT, UsageError, UserError } from "../util/log.js";

function showHelp(spec: CommandSpec, out: { line(t: string): void }): number {
  out.line(helpText(spec));
  return 0;
}

function factoryOf(ctx: ChainContext): Address {
  const d = requireDeployment(ctx) as { readonly vaultFactory?: Address | null };
  if (d.vaultFactory === undefined || d.vaultFactory === null) {
    throw new UserError(`No vault factory on this chain yet (${ctx.name})`, "gullycore chain list shows where Gully Core runs; vaults are on the chains whose record names a vault factory", EXIT.NO_DEPLOYMENT);
  }
  return d.vaultFactory;
}

function vaultAddress(text: string | undefined, flag: string): Address {
  if (text === undefined || !isAddress(text)) throw new UsageError(`${flag} must be a vault address`);
  return getAddress(text);
}

/** Said once on `create` and `deposit`, and carried in their JSON as `notice`. */
export const VAULT_NOT_AUDITED = "Vault contracts are not audited.";
const FROZEN_LINE = "These settings are fixed when the vault is made and cannot be changed afterwards.";

export const VAULT_LIST_SPEC: CommandSpec = {
  name: "vault list",
  summary: "the vaults the chain's factory has made",
  usage: "gullycore vault list --chain <chain> [--limit <n>]",
  flags: { ...CHAIN_FLAGS, limit: { kind: "string", describe: "how many, newest first", placeholder: "<n>", defaultLabel: "25" } },
  examples: ["gullycore vault list --chain gully-testnet"],
};

export const VAULT_INFO_SPEC: CommandSpec = {
  name: "vault info",
  summary: "one vault: pool, curator, totals, ranges, fixed settings, whether it can rebalance",
  usage: "gullycore vault info <vault> --chain <chain> [--account <address>]",
  flags: { ...CHAIN_FLAGS, account: { kind: "string", describe: "also show this address's shares and what they are worth", placeholder: "<address>" } },
  examples: ["gullycore vault info 0x… --chain gully-testnet"],
};

export const VAULT_POOLS_SPEC: CommandSpec = {
  name: "vault pools",
  summary: "the pools that can host a vault: CL pools with a price oracle hook",
  usage: "gullycore vault pools --chain <chain> [--from-chain]",
  flags: { ...CHAIN_FLAGS, ...API_FLAGS, "from-chain": { kind: "boolean", describe: "read the pool list from the chain's logs instead of the API" } },
  examples: ["gullycore vault pools --chain gully-testnet"],
};

const STRATEGY_FLAGS = {
  "base-width": { kind: "string", describe: `half-width of the main range, in ticks: a multiple of the pool's tick spacing, at most ${VAULT_MAX_WIDTH}`, placeholder: "<ticks>", defaultLabel: "about 10% each side" },
  "limit-width": { kind: "string", describe: "width of the one-sided range that holds the remainder, in ticks", placeholder: "<ticks>", defaultLabel: "the base width" },
  "max-deviation": { kind: "string", describe: `how far the live price may be from its average for a rebalance, in ticks (at most half the base width and ${VAULT_MAX_DEVIATION})`, placeholder: "<ticks>", defaultLabel: "100, about 1%" },
  "rebalance-threshold": { kind: "string", describe: "how far the price must drift from the range's centre before a rebalance, in ticks", placeholder: "<ticks>", defaultLabel: "half the base width" },
  "twap-window": { kind: "string", describe: `the averaging window, seconds (the oracle's minimum to ${VAULT_MAX_TWAP_WINDOW})`, placeholder: "<seconds>", defaultLabel: "1800" },
  cooldown: { kind: "string", describe: `the shortest time between two rebalances, seconds (600 to ${VAULT_MAX_COOLDOWN})`, placeholder: "<seconds>", defaultLabel: "3600" },
  "curator-fee": { kind: "string", describe: `the curator's share of what the vault earns, basis points (0 to ${VAULT_MAX_CURATOR_FEE_BPS})`, placeholder: "<bps>", defaultLabel: "0" },
  "curator-fee-bps": { kind: "string", describe: "the same as --curator-fee", placeholder: "<bps>" },
} as const;

export const VAULT_CREATE_SPEC: CommandSpec = {
  name: "vault create",
  summary: "make a managed vault on a CL pool with a price oracle; you become its curator",
  usage: "gullycore vault create --pool <id> [--oracle-pool <id>] [strategy] [--curator-fee <bps>] [--salt <bytes32>] --chain <chain> [signing]",
  bytes32Flags: ["pool", "oracle-pool", "salt"],
  flags: {
    ...CHAIN_FLAGS,
    ...SIGNER_FLAGS,
    ...API_FLAGS,
    pool: { kind: "string", describe: "the CL pool the vault holds (gullycore vault pools lists them)", placeholder: "<poolId>" },
    "oracle-pool": { kind: "string", describe: "the pool whose oracle hook supplies the average price (default: --pool)", placeholder: "<poolId>" },
    ...STRATEGY_FLAGS,
    salt: { kind: "string", describe: "32 bytes that fix the vault address with your wallet (default: random)", placeholder: "<bytes32>" },
  },
  examples: [
    "gullycore vault create --pool 0x… --chain gully-testnet --dry-run --from 0x…",
    "gullycore vault create --pool 0x… --base-width 2000 --cooldown 7200 --curator-fee 500 --chain gully-testnet --keystore me.json",
  ],
};

export const VAULT_DEPOSIT_SPEC: CommandSpec = {
  name: "vault deposit",
  summary: "deposit into a vault; the first deposit places its range",
  usage: "gullycore vault deposit <vault> --amount0 <n> --amount1 <n> --chain <chain> [signing]",
  flags: {
    ...CHAIN_FLAGS,
    ...SIGNER_FLAGS,
    ...SLIPPAGE_FLAGS,
    amount0: { kind: "string", describe: "currency0 to deposit, whole tokens", placeholder: "<n>" },
    amount1: { kind: "string", describe: "currency1 to deposit, whole tokens", placeholder: "<n>" },
  },
  examples: ["gullycore vault deposit 0x… --amount0 1 --amount1 3500 --chain gully-testnet --dry-run --from 0x…"],
};

export const VAULT_WITHDRAW_SPEC: CommandSpec = {
  name: "vault withdraw",
  summary: "take your share of a vault out, pro rata in both currencies",
  usage: "gullycore vault withdraw <vault> (--all | --percent <n> | --shares <n>) --chain <chain> [signing]",
  flags: {
    ...CHAIN_FLAGS,
    ...SIGNER_FLAGS,
    ...SLIPPAGE_FLAGS,
    all: { kind: "boolean", describe: "every share the sender holds" },
    percent: { kind: "string", describe: "this part of the sender's shares, 1 to 100", placeholder: "<n>" },
    shares: { kind: "string", describe: "this many shares, in the vault's smallest unit", placeholder: "<n>" },
    recipient: { kind: "string", describe: "who receives the tokens (default: the sender)", placeholder: "<address>" },
  },
  examples: ["gullycore vault withdraw 0x… --all --chain gully-testnet --dry-run --from 0x…"],
};

export const VAULT_HARVEST_SPEC: CommandSpec = {
  name: "vault harvest",
  summary: "collect a vault's trading fees and add them back to its position (anyone may)",
  usage: "gullycore vault harvest <vault> --chain <chain> [signing]",
  flags: { ...CHAIN_FLAGS, ...SIGNER_FLAGS },
  examples: ["gullycore vault harvest 0x… --chain gully-testnet --dry-run --from 0x…"],
};

export const VAULT_REBALANCE_SPEC: CommandSpec = {
  name: "vault rebalance",
  summary: "re-centre a vault's range on the average price, when its rules allow (anyone may)",
  usage: "gullycore vault rebalance <vault> --chain <chain> [signing]",
  flags: { ...CHAIN_FLAGS, ...SIGNER_FLAGS },
  examples: ["gullycore vault rebalance 0x… --chain gully-testnet --dry-run --from 0x…"],
};

export const VAULT_SPECS = [VAULT_LIST_SPEC, VAULT_INFO_SPEC, VAULT_POOLS_SPEC, VAULT_CREATE_SPEC, VAULT_DEPOSIT_SPEC, VAULT_WITHDRAW_SPEC, VAULT_HARVEST_SPEC, VAULT_REBALANCE_SPEC];

const rangeText = (r: { lower: number; upper: number }): string => `ticks ${r.lower} to ${r.upper}`;
/** A width in ticks with what it means in price: one tick is 0.01%. */
const ticksText = (t: number): string => `${t} ticks (about ${(Math.expm1(t * Math.log(1.0001)) * 100).toFixed(t < 100 ? 2 : 1)}%)`;

/** Why a rebalance cannot run now, in plain words, by the SDK's short reason. */
const REBALANCE_WORDS: Readonly<Record<string, string>> = {
  empty: "the vault holds nothing yet",
  cooldown: "the waiting time since the last rebalance has not passed",
  "oracle unreadable": "the pool's price oracle cannot be read yet (it needs more price history)",
  "spot too far from TWAP": "the live price is too far from its average right now",
  "no drift": "the price has not moved far enough from the centre of the vault's range",
};
export const rebalanceWords = (reason: string): string => REBALANCE_WORDS[reason] ?? reason;

/** A vault refusal by the contract's error name, in plain words. */
const REVERT_WORDS: Readonly<Record<string, string>> = {
  DeviationTooHigh: "the live price is too far from its average right now, so the vault will not place liquidity. Try again when the price has settled",
  OracleUnreadable: "the pool's price oracle cannot be read yet (it needs more price history)",
  CooldownActive: "the waiting time since the last rebalance has not passed",
  NoDrift: "the price has not moved far enough from the centre of the vault's range",
  NothingToHarvest: "there are no trading fees to collect yet",
  NothingToManage: "the vault holds nothing yet",
  BelowMinimum: "you would receive less than your minimum; the pool's price moved. Try again, or raise --slippage",
  AboveMaximum: "it would cost more than your maximum; the pool's price moved. Try again, or raise --slippage",
  InsufficientFee: "the creation fee sent is below the factory's fee",
  Expired: "the transaction's deadline passed before it was mined",
  FeeOnTransferUnsupported: "one of the tokens takes a fee on transfer, which vaults do not support",
};

/** After a flow that would revert: the reason in plain words, when the contract's error is a known one. */
function explainRefusal(out: Output, r: FlowResult): string | null {
  if (r.ok) return null;
  const error = [...r.simulations].reverse().find((s) => s.ok === false)?.error ?? "";
  const name = Object.keys(REVERT_WORDS).find((n) => error.includes(n));
  if (name === undefined) return null;
  const words = REVERT_WORDS[name] as string;
  out.line(`In plain words: ${words}.`);
  return words;
}

function settingsRows(c: VaultConfig): Array<readonly [string, string]> {
  return [
    ["Main range", `${ticksText(c.baseHalfWidth)} each side of the average price`],
    ["Remainder range", ticksText(c.limitWidth)],
    ["Rebalance guard", `live price within ${ticksText(c.maxDeviation)} of the average`],
    ["Rebalance trigger", c.rebalanceThreshold === 0 ? "any drift" : `drift of ${ticksText(c.rebalanceThreshold)}`],
    ["Average price over", humanSeconds(c.twapWindow)],
    ["Between rebalances", `at least ${humanSeconds(c.cooldown)}`],
    ["Curator fee", `${bpsPercent(c.curatorFeeBps)} of what the vault earns`],
  ];
}

function stateJson(v: VaultState): Record<string, unknown> {
  return {
    address: v.address,
    poolId: poolKeyToId(v.key),
    oraclePoolId: poolKeyToId(v.oracleKey),
    curator: v.curator,
    performanceFeeBps: v.performanceFeeBps,
    totalSupply: v.totalSupply,
    total0: v.total0,
    total1: v.total1,
    base: v.base,
    limit: v.limit,
    lastRebalanceAt: v.lastRebalanceAt,
    canRebalance: v.canRebalance,
    config: v.config,
  };
}

/** A native amount, dollars first when the chain has a live native/USD price (never on a testnet). */
async function nativeText(ctx: ChainContext, wei: bigint): Promise<{ text: string; usd: string | null }> {
  const plain = `${formatUnitsTrim(wei, 18)} ${ctx.chain.nativeCurrency.symbol}`;
  if (wei === 0n) return { text: plain, usd: null };
  try {
    const p = await resolveNativeUsd({ client: ctx.client, chainId: ctx.chainId });
    if (!p.ok) return { text: plain, usd: null };
    const cents = (wei * p.answer * 100n) / 10n ** BigInt(p.nativeDecimals + p.answerDecimals);
    const usd = formatUsdAmount({ amount: cents, decimals: 2 });
    return { text: `$${usd} (${plain})`, usd };
  } catch {
    return { text: plain, usd: null };
  }
}

async function readVaultOrExplain(ctx: ChainContext, vault: Address): Promise<VaultState> {
  try {
    return await readVault(ctx.client, vault);
  } catch {
    throw new UserError(`${vault} does not answer as a Gully Core vault on ${ctx.name}`, "check the address and the chain: gullycore vault list shows the vaults on this chain");
  }
}

const pairOf = async (ctx: ChainContext, v: Pick<VaultState, "key">): Promise<[ResolvedToken, ResolvedToken]> =>
  Promise.all([resolveToken(ctx, v.key.currency0, "currency0"), resolveToken(ctx, v.key.currency1, "currency1")]);

export async function runVaultList(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, VAULT_LIST_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(VAULT_LIST_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const factory = factoryOf(ctx);
  await assertLiveChain(ctx);
  const limit = parseIntStrict(cmd.str("limit") ?? "25", "--limit", 1, 500);
  const all = await readVaultAddresses(ctx.client, factory);
  const shown = [...all].reverse().slice(0, limit);
  const states = await Promise.all(shown.map((a) => readVault(ctx.client, a)));
  out.line(ui.bold(`${all.length} vault${all.length === 1 ? "" : "s"} on ${ctx.name} (factory ${factory})`));
  if (all.length === 0) out.line("  None yet. gullycore vault pools shows where one can be made.");
  for (const s of states) out.line(`  ${s.address}  pool ${poolKeyToId(s.key).slice(0, 12)}…  shares ${s.totalSupply}  curator ${s.curator}`);
  out.result("vault list", { chainId: ctx.chainId, result: { factory, total: all.length, vaults: states.map(stateJson) } });
  return 0;
}

export async function runVaultInfo(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, VAULT_INFO_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(VAULT_INFO_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  requireDeployment(ctx);
  await assertLiveChain(ctx);
  const vault = vaultAddress(cmd.args.positionals[0], "<vault>");
  const accountFlag = cmd.str("account");
  if (accountFlag !== undefined && !isAddress(accountFlag)) throw new UsageError("--account must be an address");
  const v = await readVaultOrExplain(ctx, vault);
  const [t0, t1] = await pairOf(ctx, v);
  out.line(ui.bold(`${t0.symbol}/${t1.symbol} vault`));
  out.rows([
    ["Vault", v.address],
    ["Pool id", poolKeyToId(v.key)],
    ["Curator", v.curator],
    ["Protocol fee", `${bpsPercent(v.performanceFeeBps)} of what the vault earns`],
    ["Shares", v.totalSupply.toString()],
    [`Holds ${t0.symbol}`, formatUnitsTrim(v.total0, t0.decimals)],
    [`Holds ${t1.symbol}`, formatUnitsTrim(v.total1, t1.decimals)],
    ["Base range", rangeText(v.base)],
    ["Limit range", rangeText(v.limit)],
    ["Can rebalance", v.canRebalance.ok ? "yes" : `no: ${rebalanceWords(v.canRebalance.reason)}`],
  ]);
  out.line(ui.bold("Settings (fixed)"));
  out.rows(settingsRows(v.config));
  let account: Record<string, unknown> | null = null;
  if (accountFlag !== undefined) {
    const holder = getAddress(accountFlag);
    const shares = (await ctx.client.readContract({ address: vault, abi: MANAGED_VAULT_ABI, functionName: "balanceOf", args: [holder] })) as bigint;
    const a0 = v.totalSupply === 0n ? 0n : (shares * v.total0) / v.totalSupply;
    const a1 = v.totalSupply === 0n ? 0n : (shares * v.total1) / v.totalSupply;
    out.line(ui.bold(`Held by ${holder}`));
    out.rows([
      ["Shares", shares.toString()],
      ["Worth", `${formatUnitsTrim(a0, t0.decimals)} ${t0.symbol} and ${formatUnitsTrim(a1, t1.decimals)} ${t1.symbol}`],
    ]);
    account = { address: holder, shares, amount0: a0, amount1: a1 };
  }
  out.result("vault info", { chainId: ctx.chainId, result: { ...stateJson(v), tokens: [t0, t1], account } });
  return 0;
}

/** The chain's pools, from the API or (when it cannot answer, or on request) from the chain's logs. */
async function poolDirectory(ctx: ChainContext, api: string, fromChain: boolean): Promise<readonly PoolRecord[]> {
  const viaApi = fromChain ? null : await apiPools(api, ctx.chainId, 500);
  return viaApi ?? (await scanPools(ctx));
}

export async function runVaultPools(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, VAULT_POOLS_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(VAULT_POOLS_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const factory = factoryOf(ctx);
  const d = requireDeployment(ctx);
  await assertLiveChain(ctx);
  const book = (d as { readonly oracleHook?: Address | null }).oracleHook;
  const create = await readVaultCreateContext(ctx.client, factory, book === undefined || book === null ? [] : [book]);
  const pools = await poolDirectory(ctx, apiBase(cmd.str("api")), cmd.bool("from-chain"));
  const choices = vaultPoolChoices(pools, create.oracleHooks, d.clPoolManager);
  const symbols = new Map<string, readonly [string, string] | undefined>(pools.map((p) => [p.poolId.toLowerCase(), p.symbols]));
  for (const c of choices) {
    if (symbols.get(c.poolId.toLowerCase()) !== undefined) continue;
    try {
      const [a, b] = await pairOf(ctx, { key: c.key });
      symbols.set(c.poolId.toLowerCase(), [a.symbol, b.symbol]);
    } catch {
      /* the pool is listed without its pair's names */
    }
  }
  const fee = await nativeText(ctx, create.fees.feeWei);
  out.line(ui.bold(`${choices.length} pool${choices.length === 1 ? "" : "s"} on ${ctx.name} can host a vault`));
  if (choices.length === 0) {
    out.line(create.oracleHooks.length === 0 ? "  This chain's record names no price oracle hook, so no pool can host one yet." : "  No CL pool with the price oracle hook yet. A pool gets one when it is created on the oracle hook.");
  }
  for (const c of choices) {
    const s = symbols.get(c.poolId.toLowerCase());
    const own = c.oracles.some((o) => o.self);
    out.line(`  ${c.poolId}  ${s !== undefined ? `${s[0]}/${s[1]}` : "pair not named"}  tick spacing ${c.tickSpacing}  ${own ? "has its own price oracle" : `reads the oracle of ${c.oracles[0]?.poolId.slice(0, 12)}…`}`);
  }
  out.line(`Creation fee now: ${fee.text}. Protocol fee: ${bpsPercent(create.fees.performanceFeeBps)} of what a vault earns.`);
  out.result("vault pools", {
    chainId: ctx.chainId,
    result: {
      factory,
      oracleHooks: create.oracleHooks,
      creationFeeWei: create.fees.feeWei,
      creationFeeUsd: fee.usd,
      performanceFeeBps: create.fees.performanceFeeBps,
      pools: choices.map((c) => ({ poolId: c.poolId, tickSpacing: c.tickSpacing, symbols: symbols.get(c.poolId.toLowerCase()) ?? null, oracles: c.oracles.map((o) => ({ poolId: o.poolId, self: o.self, minWindow: o.minWindow })) })),
    },
  });
  return 0;
}

const FIELD_FLAG: Readonly<Record<string, string>> = {
  baseHalfWidth: "--base-width",
  limitWidth: "--limit-width",
  maxDeviation: "--max-deviation",
  rebalanceThreshold: "--rebalance-threshold",
  twapWindow: "--twap-window",
  cooldown: "--cooldown",
  curatorFeeBps: "--curator-fee",
};

/**
 * The strategy from the flags over the SDK's defaults for the pool's tick spacing, checked against the
 * contract's bounds. A base width given alone moves the values that default from it (limit, guard, trigger).
 */
export function strategyFromFlags(str: (name: string) => string | undefined, tickSpacing: number, oracleMinWindow: number): VaultConfig {
  const int = (name: string, max: number): number | undefined => {
    const t = str(name);
    return t === undefined ? undefined : parseIntStrict(t, `--${name}`, 0, max);
  };
  const feeA = int("curator-fee", 10_000);
  const feeB = int("curator-fee-bps", 10_000);
  if (feeA !== undefined && feeB !== undefined && feeA !== feeB) throw new UsageError("--curator-fee and --curator-fee-bps disagree");
  const d = defaultVaultConfig(tickSpacing, feeA ?? feeB ?? 0);
  const base = int("base-width", 10_000_000) ?? d.baseHalfWidth;
  const config: VaultConfig = {
    baseHalfWidth: base,
    limitWidth: int("limit-width", 10_000_000) ?? base,
    maxDeviation: int("max-deviation", 10_000_000) ?? Math.max(1, Math.min(100, Math.floor(base / 2))),
    rebalanceThreshold: int("rebalance-threshold", 10_000_000) ?? Math.floor(base / 2),
    twapWindow: int("twap-window", 100_000_000) ?? Math.max(d.twapWindow, oracleMinWindow),
    cooldown: int("cooldown", 100_000_000) ?? d.cooldown,
    curatorFeeBps: d.curatorFeeBps,
  };
  try {
    return validateVaultConfig(config, tickSpacing, oracleMinWindow);
  } catch (e) {
    if (e instanceof VaultInputError) throw new UsageError(`${FIELD_FLAG[e.field] ?? e.field}: ${e.message}`, "the contract refuses a vault outside these bounds; gullycore vault create --help lists them");
    throw e;
  }
}

const CREATE_ABIS = [VAULT_FACTORY_ABI as unknown as Abi, MANAGED_VAULT_ABI as unknown as Abi];

export async function runVaultCreate(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, VAULT_CREATE_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(VAULT_CREATE_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const factory = factoryOf(ctx);
  const d = requireDeployment(ctx);
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  await assertLiveChain(ctx);
  const api = apiBase(cmd.str("api"));
  const pool = await findPool(ctx, api, assertPoolId(requireFlag(cmd, "pool", "gullycore vault pools lists the pools that can host a vault")));
  if (pool.kind !== "CL") throw new UsageError("a vault holds a CL pool; --pool is a Bin pool");
  const oracleFlag = cmd.str("oracle-pool");
  const oracle = oracleFlag === undefined ? pool : await findPool(ctx, api, assertPoolId(oracleFlag));
  const problem = vaultKeyProblem(pool.key, oracle.key, d.clPoolManager);
  if (problem !== null) throw new UserError(`this pool cannot host a vault: ${problem}`, "gullycore vault pools lists the pools that can");
  const hook = await readOracleHook(ctx.client, oracle.key.hooks);
  if (hook === null) {
    throw new UserError(
      `this pool cannot host a vault: ${oracleFlag === undefined ? "its hook" : "the --oracle-pool's hook"} is not Gully Core's price oracle`,
      "a vault places its range from the oracle's average price, never the live price. gullycore vault pools lists the pools that can; --oracle-pool names a pool of the same pair that has the oracle",
    );
  }
  const book = (d as { readonly oracleHook?: Address | null }).oracleHook;
  if (book === undefined || book === null || book.toLowerCase() !== hook.hook.toLowerCase()) {
    out.warn(`the oracle hook ${hook.hook} answers as a price oracle but is not the one in Gully Core's record for ${ctx.name}. The vault's range will follow its price.`);
  }
  const spacing = readCLPoolKeyParameters(pool.key).tickSpacing;
  const config = strategyFromFlags((n) => cmd.str(n), spacing, hook.minWindow);
  const saltFlag = cmd.str("salt");
  if (saltFlag !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(saltFlag)) throw new UsageError("--salt must be 32 bytes of 0x-prefixed hex");
  const salt: Hex = saltFlag !== undefined ? (saltFlag as Hex) : (`0x${randomBytes(32).toString("hex")}` as Hex);
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const fees = await readFactoryFees(ctx.client, factory);
  const value = vaultCreateSafeValue(fees);
  const built = buildCreateVault({ factory, key: pool.key, oracleKey: oracle.key, config, salt, feeWei: value, oracleMinWindow: hook.minWindow, clPoolManager: d.clPoolManager });
  const [t0, t1] = await pairOf(ctx, { key: pool.key });
  const fee = await nativeText(ctx, fees.feeWei);
  let predicted: Address | null = null;
  try {
    predicted = await predictVaultAddress(ctx.client, factory, signer.address, salt);
  } catch {
    /* the review simply leaves the address out */
  }
  out.line(ui.bold("Review"));
  out.rows([
    ["Vault on", `${t0.symbol}/${t1.symbol} CL pool ${pool.poolId.slice(0, 12)}…`],
    ["Price oracle", oracle.poolId === pool.poolId ? "this pool's own" : `pool ${oracle.poolId.slice(0, 12)}…`],
    ["Curator", `${signer.address} (you)`],
    ...(predicted !== null ? ([["Vault address", predicted]] as const) : []),
    ["Creation fee", `${fee.text}${value > fees.feeWei ? `; ${formatUnitsTrim(value, 18)} is sent because an increase is announced, the rest comes back` : " (anything sent above it comes back)"}`],
    ["Protocol fee", `${bpsPercent(fees.performanceFeeBps)} of what the vault earns`],
  ]);
  out.line(ui.bold("Settings"));
  out.rows(settingsRows(config));
  out.line(FROZEN_LINE);
  out.line(VAULT_NOT_AUDITED);
  const tx = { chainId: ctx.chainId, from: signer.address, to: built.to, data: built.data, value: built.value };
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: "This makes the vault and pays the creation fee. Its settings cannot be changed afterwards.", expected: "create" };
  const r = await runFlow(out, ctx, signer, [{ label: "createVault", tx }], confirm, CREATE_ABIS);
  const reason = explainRefusal(out, r);
  let created: Address | null = null;
  if (r.ok && r.sent.length > 0) {
    const first = r.sent[0] as { hash: Hex };
    const receipt = await ctx.client.getTransactionReceipt({ hash: first.hash });
    created = decodeVaultCreated(receipt.logs, factory);
    if (created === null) throw new UserError("the transaction succeeded but the factory logged no VaultCreated", `look at ${first.hash} before retrying: the vault may exist`, EXIT.SIMULATION);
    out.line(`${ui.success("✓")} Vault ${created}`);
    out.line(`Next: gullycore vault deposit ${created} --amount0 <n> --amount1 <n> --chain ${ctx.chainId}`);
  }
  out.result("vault create", {
    chainId: ctx.chainId,
    tx,
    result: { ...r, vault: created, predictedVault: predicted, poolId: pool.poolId, oraclePoolId: oracle.poolId, salt, config, creationFeeWei: fees.feeWei, creationFeeUsd: fee.usd, performanceFeeBps: fees.performanceFeeBps, frozen: true, notice: VAULT_NOT_AUDITED, reason },
  });
  return flowExit(r);
}

/**
 * Before a first deposit asks for an approval: the vault places its range from the average price and refuses
 * while the live price is further from it than the vault's guard. Checked here so an approval is not sent for
 * a deposit that cannot land. A read this check cannot make leaves the decision to the simulation.
 */
async function assertCanPlace(ctx: ChainContext, v: VaultState): Promise<void> {
  let twap: Awaited<ReturnType<typeof readVaultTwap>>;
  let spot: number;
  try {
    twap = await readVaultTwap(ctx.client, v.oracleKey, v.config.twapWindow);
    const state = await readPoolState(ctx, { poolId: poolKeyToId(v.key), kind: "CL", key: v.key });
    if (state.kind !== "CL") return;
    spot = state.tick;
  } catch {
    return;
  }
  if (!twap.ok) {
    throw new UserError(`the first deposit cannot be placed yet: ${REVERT_WORDS["OracleUnreadable"]}`, "nothing was sent. The oracle needs trades spread over the vault's averaging window", EXIT.SIMULATION);
  }
  const off = Math.abs(spot - twap.tick);
  if (off > v.config.maxDeviation) {
    throw new UserError(
      `the first deposit cannot be placed now: the live price is ${ticksText(off)} from its average, and this vault's guard is ${ticksText(v.config.maxDeviation)}`,
      `nothing was sent. Try again when the price has settled; the average is taken over ${humanSeconds(v.config.twapWindow)}`,
      EXIT.SIMULATION,
    );
  }
}

const DEPOSIT_ABIS = [erc20Abi as unknown as Abi, MANAGED_VAULT_ABI as unknown as Abi];
const VAULT_ABIS = [MANAGED_VAULT_ABI as unknown as Abi];

export async function runVaultDeposit(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, VAULT_DEPOSIT_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(VAULT_DEPOSIT_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  requireDeployment(ctx);
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  await assertLiveChain(ctx);
  const bps = slippageBps(cmd.str("slippage"), loadConfig().slippage, cmd.bool("accept-high-slippage"));
  const vault = vaultAddress(cmd.args.positionals[0], "<vault>");
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const v = await readVaultOrExplain(ctx, vault);
  const [t0, t1] = await pairOf(ctx, v);
  const want0 = parseUnitsExact(cmd.str("amount0") ?? "0", t0.decimals, "--amount0");
  const want1 = parseUnitsExact(cmd.str("amount1") ?? "0", t1.decimals, "--amount1");
  if (want0 === 0n && want1 === 0n) throw new UsageError("say how much: --amount0 and/or --amount1");
  const now = (await ctx.client.getBlock()).timestamp;
  const deadline = now + 1_200n;
  const max0 = want0 === 0n ? 0n : withSlippage(want0, bps, "max");
  const max1 = want1 === 0n ? 0n : withSlippage(want1, bps, "max");
  const initial = v.totalSupply === 0n;
  let shares = 0n;
  let call;
  if (initial) {
    call = buildDepositInitial({ vault, key: v.key, max0: want0, max1: want1, to: signer.address, deadline });
  } else {
    shares = sharesForAmounts({ total0: v.total0, total1: v.total1, supply: v.totalSupply, amount0: want0, amount1: want1 });
    if (shares === 0n) throw new UserError("those amounts buy no shares", "the vault holds both currencies in a ratio: add the amounts in that ratio");
    call = buildDeposit({ vault, key: v.key, shares, max0, max1, to: signer.address, deadline });
  }
  if (initial) await assertCanPlace(ctx, v);
  const txs: FlowTx[] = [];
  for (const [t, amount] of [[t0, initial ? want0 : max0], [t1, initial ? want1 : max1]] as const) {
    if (t.native || amount === 0n) continue;
    if ((await readErc20Allowance(ctx.client, t.address, signer.address, vault)) >= amount) continue;
    txs.push({
      label: `approve ${t.symbol} to the vault (exact amount)`,
      tx: { chainId: ctx.chainId, from: signer.address, ...buildErc20Approve({ token: t.address, spender: vault, amount }) },
      afterPrevious: txs.length > 0,
    });
  }
  txs.push({ label: initial ? "first deposit" : "deposit", tx: { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value }, afterPrevious: txs.length > 0 });
  out.line(ui.bold("Review"));
  out.rows([
    ["Vault", vault],
    [`Deposit ${t0.symbol}`, initial ? `at most ${formatUnitsTrim(want0, t0.decimals)}` : `${formatUnitsTrim(want0, t0.decimals)}, at most ${formatUnitsTrim(max0, t0.decimals)}`],
    [`Deposit ${t1.symbol}`, initial ? `at most ${formatUnitsTrim(want1, t1.decimals)}` : `${formatUnitsTrim(want1, t1.decimals)}, at most ${formatUnitsTrim(max1, t1.decimals)}`],
    ["Shares", initial ? "the first deposit sets the share price and places the range" : shares.toString()],
  ]);
  out.line(VAULT_NOT_AUDITED);
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This deposits into the ${t0.symbol}/${t1.symbol} vault.`, expected: "deposit" };
  const r = await runFlow(out, ctx, signer, txs, confirm, DEPOSIT_ABIS);
  const reason = explainRefusal(out, r);
  out.result("vault deposit", { chainId: ctx.chainId, txs: txs.map((t) => t.tx), result: { ...r, vault, initial, shares, amount0: want0, amount1: want1, max0: initial ? want0 : max0, max1: initial ? want1 : max1, notice: VAULT_NOT_AUDITED, reason } });
  return flowExit(r);
}

export async function runVaultWithdraw(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, VAULT_WITHDRAW_SPEC);
  const out = cmd.out;
  if (cmd.help) return showHelp(VAULT_WITHDRAW_SPEC, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  requireDeployment(ctx);
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  await assertLiveChain(ctx);
  const bps = slippageBps(cmd.str("slippage"), loadConfig().slippage, cmd.bool("accept-high-slippage"));
  const vault = vaultAddress(cmd.args.positionals[0], "<vault>");
  const all = cmd.bool("all");
  const percentFlag = cmd.str("percent");
  const sharesFlag = cmd.str("shares");
  if ([all, percentFlag !== undefined, sharesFlag !== undefined].filter(Boolean).length !== 1) throw new UsageError("say how much: exactly one of --all, --percent <n>, --shares <n>");
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const recipientFlag = cmd.str("recipient");
  if (recipientFlag !== undefined && !isAddress(recipientFlag)) throw new UsageError("--recipient is not an address");
  const recipient = recipientFlag !== undefined ? getAddress(recipientFlag) : signer.address;
  const v = await readVaultOrExplain(ctx, vault);
  const [t0, t1] = await pairOf(ctx, v);
  const held = (await ctx.client.readContract({ address: vault, abi: MANAGED_VAULT_ABI, functionName: "balanceOf", args: [signer.address] })) as bigint;
  if (held === 0n) throw new UserError(`${signer.address} holds no shares of this vault`, "gullycore vault info <vault> --account <address> shows what an address holds");
  let shares: bigint;
  if (all) shares = held;
  else if (percentFlag !== undefined) shares = (held * BigInt(parseIntStrict(percentFlag.replace(/%$/, ""), "--percent", 1, 100))) / 100n;
  else {
    if (!/^\d+$/.test(sharesFlag as string)) throw new UsageError("--shares is a whole number of the vault's smallest unit");
    shares = BigInt(sharesFlag as string);
  }
  if (shares === 0n) throw new UsageError("that is zero shares");
  if (shares > held) throw new UserError(`that is more than the ${held} shares ${signer.address} holds`);
  const expect0 = (shares * v.total0) / v.totalSupply;
  const expect1 = (shares * v.total1) / v.totalSupply;
  const min0 = withSlippage(expect0, bps, "min");
  const min1 = withSlippage(expect1, bps, "min");
  const deadline = (await ctx.client.getBlock()).timestamp + 1_200n;
  const call = buildWithdraw({ vault, shares, min0, min1, to: recipient, deadline });
  out.line(ui.bold("Review"));
  out.rows([
    ["Vault", vault],
    ["Shares", `${shares} of the ${held} you hold`],
    [`Receive ${t0.symbol}`, `about ${formatUnitsTrim(expect0, t0.decimals)}, at least ${formatUnitsTrim(min0, t0.decimals)}`],
    [`Receive ${t1.symbol}`, `about ${formatUnitsTrim(expect1, t1.decimals)}, at least ${formatUnitsTrim(min1, t1.decimals)}`],
    ["Sent to", recipient === signer.address ? `${recipient} (you)` : recipient],
  ]);
  const tx = { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value };
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This takes your share out of the ${t0.symbol}/${t1.symbol} vault.`, expected: "withdraw" };
  const r = await runFlow(out, ctx, signer, [{ label: "withdraw", tx }], confirm, VAULT_ABIS);
  const reason = explainRefusal(out, r);
  out.result("vault withdraw", { chainId: ctx.chainId, tx, result: { ...r, vault, shares, held, expected0: expect0, expected1: expect1, min0, min1, recipient, reason } });
  return flowExit(r);
}

async function runUpkeep(argv: readonly string[], spec: CommandSpec, fn: "harvest" | "rebalance"): Promise<number> {
  const cmd = parseCommand(argv, spec);
  const out: Output = cmd.out;
  if (cmd.help) return showHelp(spec, out);
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  requireDeployment(ctx);
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  await assertLiveChain(ctx);
  const vault = vaultAddress(cmd.args.positionals[0], "<vault>");
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const v = await readVaultOrExplain(ctx, vault);
  const [t0, t1] = await pairOf(ctx, v);
  const name = `vault ${fn}`;
  if (fn === "rebalance" && !v.canRebalance.ok) {
    const why = rebalanceWords(v.canRebalance.reason);
    out.line(`${ui.bold("✕")} This vault cannot rebalance now: ${why}. Nothing was sent.`);
    out.result(name, { chainId: ctx.chainId, result: { ok: false, vault, canRebalance: v.canRebalance, reason: why, simulations: [], sent: [] } });
    return EXIT.SIMULATION;
  }
  const call = buildVaultCall(vault, fn);
  out.line(ui.bold("Review"));
  out.rows([
    ["Vault", `${vault} (${t0.symbol}/${t1.symbol})`],
    fn === "harvest"
      ? ["Harvest", `collects the trading fees, takes the protocol's ${bpsPercent(v.performanceFeeBps)} and the curator's ${bpsPercent(v.config.curatorFeeBps)}, adds the rest back`]
      : ["Rebalance", `moves the main range (now ${rangeText(v.base)}) to centre on the average price; the vault never swaps`],
    ["You pay", "gas only; anyone may send this"],
  ]);
  const tx = { chainId: ctx.chainId, from: signer.address, to: call.to, data: call.data, value: call.value };
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: fn === "harvest" ? "This harvests the vault's fees." : "This rebalances the vault.", expected: fn };
  const r = await runFlow(out, ctx, signer, [{ label: fn, tx }], confirm, VAULT_ABIS);
  const reason = explainRefusal(out, r);
  out.result(name, { chainId: ctx.chainId, tx, result: { ...r, vault, reason } });
  return flowExit(r);
}

export const runVaultHarvest = (argv: readonly string[]): Promise<number> => runUpkeep(argv, VAULT_HARVEST_SPEC, "harvest");
export const runVaultRebalance = (argv: readonly string[]): Promise<number> => runUpkeep(argv, VAULT_REBALANCE_SPEC, "rebalance");

const VAULT_SUBCOMMANDS = "gullycore vault list | info | pools | create | deposit | withdraw | harvest | rebalance";

export async function runVault(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "list") return runVaultList(rest);
  if (sub === "info") return runVaultInfo(rest);
  if (sub === "pools") return runVaultPools(rest);
  if (sub === "create") return runVaultCreate(rest);
  if (sub === "deposit") return runVaultDeposit(rest);
  if (sub === "withdraw") return runVaultWithdraw(rest);
  if (sub === "harvest") return runVaultHarvest(rest);
  if (sub === "rebalance") return runVaultRebalance(rest);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    const cmd = parseCommand([], { name: "vault", summary: "", usage: "", flags: {} });
    cmd.out.line(VAULT_SPECS.map(helpText).join("\n\n"));
    return sub === undefined ? EXIT.USAGE : 0;
  }
  throw new UsageError(`unknown vault command "${sub}"`, VAULT_SUBCOMMANDS);
}
