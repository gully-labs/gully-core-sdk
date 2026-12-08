// SPDX-License-Identifier: MIT
/**
 * `gullycore launchpad register|settings|show|earnings|claim`: a hosted Launchpad, end to end.
 *
 *   register   makes the Launchpad (a `GullyCorePad`): the same command as `gullycore site create --kind launchpad`.
 *   settings   changes its terms and brand: the same command as `gullycore site edit`.
 *   show       reads it: the same command as `gullycore site show`.
 *   earnings   what an address (the Launchpad's fee wallet, or a creator) can withdraw now from the launch kit,
 *              its lockers and its guards, and what settling the open pots would add. Read only.
 *   claim      withdraws all of it: every balance above zero and every pot with a share, one call each,
 *              simulated first. The sender is the address that earned it.
 *
 * `register`, `settings` and `show` are not a second implementation: they hand over to site.ts, so every check
 * there (terms bounds, the brand checker, ownership) is the one check. Only the earnings and the claim are new.
 * Outside builders pay Gully the flat 0.30% and nothing else; what a Launchpad keeps is set in its own terms.
 */

import {
  KIT_V2_LAUNCH_CREATED_EVENT,
  KIT_V2_LAUNCH_LEG_CREATED_EVENT,
  planKitV2Earnings,
  readKitV2Earnings,
  readKitV2Launches,
  type EarningsPlanV2,
  type KitV2LaunchCreatedLog,
  type KitV2LaunchLegCreatedLog,
} from "@gullylabs/core-sdk/launchpad";
import { getAddress, isAddress, zeroAddress, type Abi, type Address } from "viem";

import { formatUnitsTrim } from "../lib/amounts.js";
import { ui } from "../lib/brand.js";
import { CHAIN_FLAGS, assertLiveChain, requireDeployment, requireFeature, resolveChain, type ChainContext } from "../lib/chain.js";
import { helpText, parseCommand, type CommandSpec } from "../lib/command.js";
import { assertMayWrite, flowExit, runFlow, type FlowTx } from "../lib/flow.js";
import { canPrompt } from "../lib/prompt.js";
import { SIGNER_FLAGS, resolveSigner, signModeOf } from "../lib/tx.js";
import { rangeNote, scanRange, scanned, windowed, type ScanRange } from "../lib/scan.js";
import { EXIT, UsageError } from "../util/log.js";
import { SITE_SPEC, runSite } from "./site.js";

const SCAN_FLAGS = {
  launchpad: { kind: "string", describe: "the launches made through this Launchpad (its fee wallet's earnings); without it, the launches the account created", placeholder: "<address>" },
  "from-block": { kind: "string", describe: "scan launches from this block; default: the last 400 log windows (about 2,000,000 blocks), never before Gully Core's deployment", placeholder: "<n>" },
} as const;

export const LAUNCHPAD_REGISTER_SPEC: CommandSpec = {
  ...SITE_SPEC,
  name: "launchpad register",
  summary: "make a hosted Launchpad: its name, terms and fee wallet (the same as `gullycore site create`)",
  usage: "gullycore launchpad register --name <text> --chain <chain> [--fee-wallet <address>] [--lp-share <pct>] [options] [signing]",
};

export const LAUNCHPAD_SETTINGS_SPEC: CommandSpec = {
  ...SITE_SPEC,
  name: "launchpad settings",
  summary: "change a Launchpad's terms or brand, as its owner (the same as `gullycore site edit`)",
  usage: "gullycore launchpad settings <address> --chain <chain> [options] [signing]",
};

export const LAUNCHPAD_SHOW_SPEC: CommandSpec = {
  ...SITE_SPEC,
  name: "launchpad show",
  summary: "a Launchpad's terms, brand and owner, read from the chain (the same as `gullycore site show`)",
  usage: "gullycore launchpad show <address> --chain <chain>",
};

export const LAUNCHPAD_EARNINGS_SPEC: CommandSpec = {
  name: "launchpad earnings",
  summary: "what an address can withdraw now from launches: launch fees, LP fees, trading fees and creator tax",
  usage: "gullycore launchpad earnings --account <address> --chain <chain> [--launchpad <address>] [--from-block <n>]",
  flags: { ...CHAIN_FLAGS, account: { kind: "string", describe: "the address that earned: a Launchpad's fee wallet or a creator", placeholder: "<address>" }, ...SCAN_FLAGS },
  examples: ["gullycore launchpad earnings --account 0x… --launchpad 0x… --chain gully-testnet --json"],
};

export const LAUNCHPAD_CLAIM_SPEC: CommandSpec = {
  name: "launchpad claim",
  summary: "withdraw everything the sender earned from launches, one call per balance, each simulated first",
  usage: "gullycore launchpad claim --chain <chain> [--launchpad <address>] [--from-block <n>] [signing]",
  flags: { ...CHAIN_FLAGS, ...SCAN_FLAGS, ...SIGNER_FLAGS },
  examples: ["gullycore launchpad claim --launchpad 0x… --chain gully-testnet --dry-run --from 0x…"],
};

export const LAUNCHPAD_SPECS = [LAUNCHPAD_REGISTER_SPEC, LAUNCHPAD_SETTINGS_SPEC, LAUNCHPAD_SHOW_SPEC, LAUNCHPAD_EARNINGS_SPEC, LAUNCHPAD_CLAIM_SPEC];

const HOLDS_WORDS: Readonly<Record<string, string>> = {
  "launch-fees": "launch fees",
  "lp-fees": "LP fees",
  "creator-tax": "creator tax",
  "trading-fees-and-tax": "trading fees and creator tax",
  unknown: "balance",
};

function addressArg(text: string | undefined, flag: string): Address {
  if (text === undefined || !isAddress(text)) throw new UsageError(`${flag} must be an address`);
  return getAddress(text);
}

async function readPlan(ctx: ChainContext, account: Address, launchpad: string | undefined, fromBlockFlag: string | undefined): Promise<{ plan: EarningsPlanV2; range: ScanRange }> {
  const kit = requireFeature(ctx, "Launches", requireDeployment(ctx).launchpadV2?.launchpadKitV2);
  const tenant = launchpad === undefined ? undefined : addressArg(launchpad, "--launchpad");
  const range = await scanRange(ctx, fromBlockFlag);
  /* The kit's two creation events, read in windows the RPC serves, then handed to the SDK so it makes no getLogs of its own. */
  const logs = await scanned(ctx, async () => ({
    created: (await windowed(range, (fromBlock, toBlock) =>
      ctx.client.getLogs({ address: kit, event: KIT_V2_LAUNCH_CREATED_EVENT, args: tenant === undefined ? { creator: account } : { tenant }, fromBlock, toBlock }),
    )) as unknown as KitV2LaunchCreatedLog[],
    legs: (await windowed(range, (fromBlock, toBlock) => ctx.client.getLogs({ address: kit, event: KIT_V2_LAUNCH_LEG_CREATED_EVENT, fromBlock, toBlock }))) as unknown as KitV2LaunchLegCreatedLog[],
  }));
  const plan = await scanned(ctx, async () => {
    const scan = await readKitV2Launches(ctx.client, kit, { fromBlock: range.fromBlock, chainId: ctx.chainId, logs, ...(tenant === undefined ? { creator: account } : { tenant }) });
    return planKitV2Earnings(await readKitV2Earnings(ctx.client, scan, account), scan.env);
  });
  return { plan, range };
}

function amountText(ctx: ChainContext, currency: Address, meta: { symbol: string; decimals: number } | null, amount: bigint): string {
  if (currency.toLowerCase() === zeroAddress) return `${formatUnitsTrim(amount, ctx.chain.nativeCurrency.decimals)} ${ctx.chain.nativeCurrency.symbol}`;
  if (meta === null) return `${amount} (raw units of ${currency})`;
  return `${formatUnitsTrim(amount, meta.decimals)} ${meta.symbol}`;
}

export async function runLaunchpadEarnings(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, LAUNCHPAD_EARNINGS_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(LAUNCHPAD_EARNINGS_SPEC));
    return 0;
  }
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  const account = addressArg(cmd.str("account"), "--account");
  await assertLiveChain(ctx);
  const { plan, range } = await readPlan(ctx, account, cmd.str("launchpad"), cmd.str("from-block"));
  const credits = plan.credits.filter((c) => c.amount > 0n);
  const pots = plan.pots.filter((p) => p.share > 0n);
  if (credits.length === 0 && pots.length === 0) out.line(`${account} has nothing to withdraw from launches on ${ctx.name} right now.`);
  for (const c of credits) out.line(`${ui.accent("ready")}    ${amountText(ctx, c.currency, c.meta, c.amount)}  ${ui.muted(`${HOLDS_WORDS[c.holds] ?? c.holds} from the ${c.from}`)}`);
  for (const p of pots) out.line(`${ui.accent("settle")}   ${amountText(ctx, p.currency, p.meta, p.share)}  ${ui.muted(`your share of pool ${p.poolId.slice(0, 10)}… once settled (claim does both)`)}`);
  out.line(rangeNote(range));
  out.result("launchpad earnings", { chainId: ctx.chainId, result: { account, credits: plan.credits, pots: plan.pots, locks: plan.locks, scannedFrom: range.fromBlock, scannedTo: range.toBlock, partial: range.partial } });
  return 0;
}

export async function runLaunchpadClaim(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, LAUNCHPAD_CLAIM_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(LAUNCHPAD_CLAIM_SPEC));
    return 0;
  }
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  requireDeployment(ctx);
  const yes = cmd.bool("yes");
  assertMayWrite(ctx, yes);
  await assertLiveChain(ctx);
  const signer = await resolveSigner(signModeOf(cmd.args), cmd.str("from"), (a) => isAddress(a));
  const { plan, range } = await readPlan(ctx, signer.address, cmd.str("launchpad"), cmd.str("from-block"));
  out.line(rangeNote(range));
  const txs: FlowTx[] = [];
  for (const c of plan.credits) {
    if (c.amount === 0n) continue;
    txs.push({ label: `withdraw ${amountText(ctx, c.currency, c.meta, c.amount)} ${HOLDS_WORDS[c.holds] ?? ""} from the ${c.from}`.replace(/\s+/g, " "), tx: { chainId: ctx.chainId, from: signer.address, to: c.claim.to, data: c.claim.data, value: 0n } });
  }
  for (const p of plan.pots) {
    if (p.share === 0n) continue;
    txs.push({ label: `settle and withdraw ${amountText(ctx, p.currency, p.meta, p.share)} from pool ${p.poolId.slice(0, 10)}…`, tx: { chainId: ctx.chainId, from: signer.address, to: p.settleAndClaim.to, data: p.settleAndClaim.data, value: 0n } });
  }
  if (txs.length === 0) {
    out.line(`${signer.address} has nothing to withdraw from launches on ${ctx.name} right now. Nothing was sent.`);
    out.result("launchpad claim", { chainId: ctx.chainId, result: { ok: true, account: signer.address, simulations: [], sent: [], nothing: true } });
    return EXIT.OK;
  }
  out.line(ui.bold("Review"));
  out.rows(txs.map((t, i) => [`${i + 1}`, t.label] as const));
  const confirm = { prompting: !yes && !out.json && canPrompt(), yes, what: `This withdraws what ${signer.address} earned from launches (${txs.length} call${txs.length === 1 ? "" : "s"}).`, expected: "claim" };
  const r = await runFlow(out, ctx, signer, txs, confirm, [] as readonly Abi[]);
  out.result("launchpad claim", { chainId: ctx.chainId, txs: txs.map((t) => t.tx), result: { ...r, account: signer.address } });
  return flowExit(r);
}

export async function runLaunchpad(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const names = { create: "launchpad register", edit: "launchpad settings", show: "launchpad show" };
  if (sub === "register") return runSite(["create", ...(rest.includes("--kind") ? [] : ["--kind", "launchpad"]), ...rest], names);
  if (sub === "settings") return runSite(["edit", ...rest], names);
  if (sub === "show") return runSite(["show", ...rest], names);
  if (sub === "earnings") return runLaunchpadEarnings(rest);
  if (sub === "claim") return runLaunchpadClaim(rest);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    const cmd = parseCommand([], { name: "launchpad", summary: "", usage: "", flags: {} });
    cmd.out.line(LAUNCHPAD_SPECS.map(helpText).join("\n\n"));
    return sub === undefined ? EXIT.USAGE : 0;
  }
  throw new UsageError(`unknown launchpad command "${sub}"`, "gullycore launchpad register | settings | show | earnings | claim");
}
