// SPDX-License-Identifier: MIT
/**
 * `gullycore solana <what>`: Gully Core on Solana, READ ONLY (devnet only today).
 *
 *   gullycore solana info           the programs, the Squads and the fees, read from the fee settings account
 *   gullycore solana launch-types   the launch types (one list for EVM and Solana)
 *   gullycore solana launches       launches with their type and launchpad
 *   gullycore solana launchpads     hosted launchpads and the caps the Squads set for them
 *   gullycore solana locks          token and LP locks        [--mint <mint>]
 *   gullycore solana airdrops       Merkle airdrops           [--mint <mint>]
 *   gullycore solana splits         fixed-share splits
 *
 * Nothing here signs or sends: the Solana side of this CLI has no wallet. Gully's Solana programs are not audited.
 */

import {
  SOLANA_LAUNCH_LIMITS, SOLANA_LAUNCH_TYPES, createSolanaRpc, explorerAddressUrl, isSolanaAddress, listDistributors, listLaunches, listLaunchpads, listLocks, listSplits,
  readChainFeeTerms, readKitSettings, requireDeployment, solanaLaunchTypeName, type GullyCoreSolanaDeployment, type SolanaRpc,
} from "@gullylabs/core-sdk/solana";

import { ui } from "../lib/brand.js";
import { helpText, parseCommand, type CommandSpec } from "../lib/command.js";
import { UsageError, UserError, EXIT } from "../util/log.js";

export const SOLANA_SUBCOMMANDS = ["info", "launch-types", "launches", "launchpads", "locks", "airdrops", "splits"] as const;
type Sub = (typeof SOLANA_SUBCOMMANDS)[number];

export const SOLANA_NOTE = "Solana devnet only: devnet SOL has no value. Gully's Solana programs are not audited.";

export const SOLANA_SPEC: CommandSpec = {
  name: "solana",
  summary: "Gully Core on Solana devnet, read only: programs, launch types, launchpads, locks, airdrops, splits",
  usage: `gullycore solana <${SOLANA_SUBCOMMANDS.join("|")}> [--mint <mint>] [--rpc <url>] [--limit <n>]`,
  flags: {
    cluster: { kind: "string", describe: "the Solana cluster", placeholder: "<cluster>", defaultLabel: "devnet" },
    rpc: { kind: "string", describe: "a Solana RPC URL (the public devnet RPC is rate limited)", placeholder: "<url>" },
    mint: { kind: "string", describe: "keep one token's locks or airdrops", placeholder: "<mint>" },
    limit: { kind: "string", describe: "rows to print", placeholder: "<n>", defaultLabel: "20" },
    json: { kind: "boolean", describe: "print one JSON document" },
  },
  /* The EVM line names PancakeSwap Infinity; the Solana programs are a different code base. */
  brandLine: "Gully Core by Gully Labs · Solana devnet, read only · the Solana programs are not audited",
  examples: ["gullycore solana info", "gullycore solana launch-types --json", "gullycore solana locks --mint <mint>"],
};

const sol = (lamports: bigint): string => `${(Number(lamports) / 1e9).toString()} SOL`;
const pct = (bps: number): string => `${(bps / 100).toString()}%`;
const day = (unix: number): string => (unix > 0 ? new Date(unix * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "none");

/** Network failures as exit code 5, with no URL in the message (an RPC URL can carry a key). */
async function reading<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw new UserError(`could not read ${what} from the Solana RPC`, `${e instanceof Error ? e.message.replace(/https?:\/\/\S+/g, "<rpc>") : "unknown error"}. Check --rpc, or try again.`, EXIT.NETWORK);
  }
}

export async function runSolana(argv: readonly string[], deps: { rpc?: SolanaRpc } = {}): Promise<number> {
  const cmd = parseCommand(argv, SOLANA_SPEC);
  const out = cmd.out;
  const sub = cmd.args.positionals[0] as Sub | undefined;
  if (cmd.help || sub === undefined) {
    out.line(helpText(SOLANA_SPEC));
    return sub === undefined && !cmd.help ? EXIT.USAGE : 0;
  }
  if (!(SOLANA_SUBCOMMANDS as readonly string[]).includes(sub)) throw new UsageError(`unknown: gullycore solana ${sub}. One of: ${SOLANA_SUBCOMMANDS.join(", ")}`);
  const cluster = cmd.str("cluster") ?? "devnet";
  let d: GullyCoreSolanaDeployment;
  try {
    d = requireDeployment(cluster);
  } catch {
    throw new UserError(`Gully Core is not on Solana ${cluster}`, "Devnet only today: leave --cluster out.", EXIT.NO_DEPLOYMENT);
  }
  const mint = cmd.str("mint");
  if (mint !== undefined && !isSolanaAddress(mint)) throw new UsageError(`--mint is not a Solana address: ${mint}`);
  const limit = Number(cmd.str("limit") ?? "20");
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit is a whole number from 1");
  const rpc = deps.rpc ?? createSolanaRpc({ url: cmd.str("rpc") ?? d.rpc });
  const link = (a: string): string => explorerAddressUrl(d.cluster, a);
  const head = (t: string): void => {
    out.line(ui.bold(t));
    out.line(ui.muted(SOLANA_NOTE));
  };

  if (sub === "launch-types") {
    head("Gully Core launch types (one list for EVM and Solana)");
    out.rows(SOLANA_LAUNCH_TYPES.map((t) => [`${t.id} ${t.name}`, `opens at ${t.startRatePct === null ? "a rate set by the caller or the pool" : `${t.startRatePct}%`}, window ${t.windowSeconds === null ? "set by the caller or the pool" : `${t.windowSeconds} s`}, cap per swap ${t.maxBuyPerTx}${t.evm === null ? " (Solana only)" : ""}`] as const));
    out.result("solana launch-types", { cluster: d.cluster, result: { types: SOLANA_LAUNCH_TYPES, limits: SOLANA_LAUNCH_LIMITS } });
    return 0;
  }

  if (sub === "info") {
    const [terms, kit] = await reading("the fee settings", async () => [await readChainFeeTerms(rpc, d), await readKitSettings(rpc, d)] as const);
    head(`Gully Core on ${d.name}`);
    out.rows([
      ["CP-Swap", d.programs.cpSwap],
      ["Launch", d.programs.launch],
      ["Lock", d.programs.lock],
      ["Airdrop", d.programs.airdrop],
      ["Split", d.programs.split],
      ["Squads", `${d.governance.multisig} (${d.governance.threshold} of ${d.governance.members})`],
      ["Upgrade authority", d.governance.upgradeAuthority],
      ["Treasury", d.governance.vaults.treasury],
      ["Builder fee", `${(terms.builderFeePips / 10_000).toString()}% to Gully, nothing else`],
      ["Gully surfaces", `${(terms.gullyTradeFeePips / 10_000).toString()}% trade fee, ${(terms.gullyCreatorFeePips / 10_000).toString()}% of the trade to the creator`],
      ["Launch fee", sol(terms.launchFeeLamports)],
      ["Hosted launchpad caps", kit === null ? "kit settings not set yet" : `fee share ${pct(kit.maxTenantFeeShareBps)}, tax share ${pct(kit.maxTenantTaxShareBps)}, launch fee ${sol(kit.maxTenantLaunchFeeLamports)}`],
      ["Explorer", link(d.programs.cpSwap)],
    ]);
    out.result("solana info", { cluster: d.cluster, result: { deployment: d, fees: terms, kitSettings: kit, audited: false } });
    return 0;
  }

  if (sub === "launches") {
    const rows = (await reading("launches", () => listLaunches(rpc, d))).slice(0, limit);
    head(`Launches on ${d.name} (${rows.length})`);
    out.rows(rows.map((l) => [l.mint, `${solanaLaunchTypeName(l.launchType)}, ${l.status}, tax ${pct(l.taxBps)}, ${l.launchpad === null ? "Gully terms" : `launchpad ${l.launchpad}`}, ${day(l.createdAt)}`] as const));
    out.result("solana launches", { cluster: d.cluster, result: rows.map((l) => ({ ...l, launchTypeName: solanaLaunchTypeName(l.launchType) })) });
    return 0;
  }

  if (sub === "launchpads") {
    const [kit, pads] = await reading("launchpads", async () => [await readKitSettings(rpc, d), await listLaunchpads(rpc, d)] as const);
    const rows = pads.slice(0, limit);
    head(`Hosted launchpads on ${d.name} (${rows.length})`);
    out.line("On a hosted launchpad Gully takes 0.30% of every trade and nothing else.");
    out.rows(rows.map((p) => [p.address, `${p.active ? "active" : "paused"}, fee share ${pct(p.feeShareBps)}, tax share ${pct(p.taxShareBps)}, launch fee ${sol(p.launchFeeLamports)}, types ${p.allowedTypes.map(solanaLaunchTypeName).join(" ")}, ${p.launches.toString()} launches`] as const));
    out.result("solana launchpads", { cluster: d.cluster, result: { kitSettings: kit, launchpads: rows } });
    return 0;
  }

  if (sub === "locks") {
    const now = Math.floor(Date.now() / 1000);
    const rows = (await reading("locks", () => listLocks(rpc, d, mint === undefined ? {} : { mint }))).slice(0, limit);
    head(`Locks on ${d.name} (${rows.length})`);
    out.rows(rows.map((l) => [l.address, `${l.kind} ${l.amount.toString()} of ${l.mint}, ${l.withdrawn ? "withdrawn" : now >= l.unlockAt ? "unlocked" : `locked until ${day(l.unlockAt)}`}`] as const));
    out.result("solana locks", { cluster: d.cluster, result: rows });
    return 0;
  }

  if (sub === "airdrops") {
    const rows = (await reading("airdrops", () => listDistributors(rpc, d, mint === undefined ? {} : { mint }))).slice(0, limit);
    head(`Airdrops on ${d.name} (${rows.length})`);
    out.rows(rows.map((a) => [a.address, `${a.totalClaimed.toString()} of ${a.maxTotalClaim.toString()} claimed by ${a.numClaimed} of ${a.maxNumNodes}, ${a.mint}, ends ${day(a.expiresAt)}`] as const));
    out.result("solana airdrops", { cluster: d.cluster, result: rows });
    return 0;
  }

  const rows = (await reading("splits", () => listSplits(rpc, d))).slice(0, limit);
  head(`Splits on ${d.name} (${rows.length})`);
  out.rows(rows.map((s) => [s.address, `${s.recipients.map((r) => `${pct(r.shareBps)} ${r.recipient}`).join(", ")}; paid ${sol(s.solPaidTotal)}`] as const));
  out.result("solana splits", { cluster: d.cluster, result: rows });
  return 0;
}
