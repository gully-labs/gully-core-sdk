// SPDX-License-Identifier: MIT
/**
 * `gullycore router venues|quote|swap`: the Gully Core Router API, named for what it is.
 *
 *   venues   the venues the Router API fills trades through on a chain, whether each is switched on, and the
 *            fee rule: no Gully fee on Gully Core pools, the fill router's fee on a fill at any other venue.
 *   quote    the same command as `gullycore swap quote` (routed, not `--pool`).
 *   swap     the same command as `gullycore swap exec` (routed, not `--pool`).
 *
 * `quote` and `swap` are not a second implementation: they hand over to swap.ts, so every guard there
 * (slippage, price impact, the address-book check of the target, the decoded bytes, the simulation) is the
 * one guard. This file only adds the venue list and a plain refusal on a chain the router does not serve.
 */

import { GULLYCORE_ROUTER_CHAINS, GullyCoreRouterError, routerChainMode } from "@gullylabs/core-sdk/router";

import { API_FLAGS, apiBase, routerClient, routerFailure } from "../lib/api.js";
import { bpsPercent } from "../lib/amounts.js";
import { ui } from "../lib/brand.js";
import { CHAIN_FLAGS, chainName, requireDeployment, resolveChain, type ChainContext } from "../lib/chain.js";
import { helpText, parseCommand, type CommandSpec } from "../lib/command.js";
import { loadConfig } from "../lib/config.js";
import { Output } from "../lib/output.js";
import { getString, parseArgs } from "../util/args.js";
import { EXIT, UsageError, UserError } from "../util/log.js";
import { SWAP_EXEC_SPEC, SWAP_QUOTE_SPEC, runSwapExec, runSwapQuote } from "./swap.js";

/** The rule, for when the fill router's own number cannot be read. 15 basis points is what it was deployed with. */
export const ROUTER_FEE_RULE = "0% Gully fee on Gully Core pools, 0.15% on other venues";
const RULE_FALLBACK_BPS = 15;

export const ROUTER_VENUES_SPEC: CommandSpec = {
  name: "router venues",
  summary: "the venues the router fills trades through on a chain, and the fee on each",
  usage: "gullycore router venues --chain <chain>",
  flags: { ...CHAIN_FLAGS, ...API_FLAGS },
  examples: ["gullycore router venues --chain base", "gullycore router venues --chain 4663 --json"],
};

export const ROUTER_QUOTE_SPEC: CommandSpec = {
  ...SWAP_QUOTE_SPEC,
  name: "router quote",
  summary: "price a routed swap: expected out, minimum out, the routed fee, price impact",
  usage: "gullycore router quote --in <token> --out <token> --amount <n> --chain <chain>",
  examples: ["gullycore router quote --in ETH --out USDC --amount 0.01 --chain base"],
};

export const ROUTER_SWAP_SPEC: CommandSpec = {
  ...SWAP_EXEC_SPEC,
  name: "router swap",
  summary: "a routed swap: shows the fee and the minimum out, simulates, then prints or signs",
  usage: "gullycore router swap --in <token> --out <token> --amount <n> --chain <chain> [signing]",
  examples: ["gullycore router swap --in ETH --out USDC --amount 0.01 --chain base --dry-run --from 0x…"],
};

export const ROUTER_SPECS = [ROUTER_VENUES_SPEC, ROUTER_QUOTE_SPEC, ROUTER_SWAP_SPEC];

/** "Base (8453), BNB Chain (56), …": the chains the Router API serves, from the SDK's list. */
export function servedChainsText(): string {
  return Object.keys(GULLYCORE_ROUTER_CHAINS)
    .map(Number)
    .map((id) => `${chainName(id)} (${id})`)
    .join(", ");
}

function notServed(ctx: Pick<ChainContext, "name">): UserError {
  return new UserError(`The router does not serve this chain yet (${ctx.name})`, `it serves: ${servedChainsText()}`, EXIT.NO_DEPLOYMENT);
}

/** Refuses a chain the Router API does not serve. A `--deployment` override (a devnet, a fork) is the user's own API. */
function assertServed(ctx: ChainContext): void {
  if (routerChainMode(ctx.chainId) === null && ctx.overrideSource === null) throw notServed(ctx);
}

const KIND_WORDS: Readonly<Record<string, string>> = {
  "gullycore-cl": "Gully Core pools (price range)",
  "gullycore-bin": "Gully Core pools (bins)",
  v2: "constant-product pools",
  v3: "price-range pools",
  slipstream: "price-range pools",
  algebra: "price-range pools",
};

interface Source {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly execution: string;
  readonly target: string;
  readonly enabled: boolean;
  readonly reason?: string;
}

/** A venue is a Gully Core pool source when the trade goes through the universal router, never the fill router. */
export const isGullyCoreSource = (s: Pick<Source, "kind" | "execution">): boolean => s.execution === "gullycore-universal-router" || s.kind.startsWith("gullycore");

export async function runRouterVenues(argv: readonly string[]): Promise<number> {
  const cmd = parseCommand(argv, ROUTER_VENUES_SPEC);
  const out = cmd.out;
  if (cmd.help) {
    out.line(helpText(ROUTER_VENUES_SPEC));
    return 0;
  }
  const ctx = resolveChain({ chain: cmd.str("chain"), rpc: cmd.str("rpc"), deployment: cmd.str("deployment") });
  assertServed(ctx);
  requireDeployment(ctx);
  const client = routerClient(apiBase(cmd.str("api")), ctx);

  let listed: Awaited<ReturnType<typeof client.sources>>;
  try {
    listed = await client.sources(ctx.chainId);
  } catch (err) {
    if (err instanceof GullyCoreRouterError && (err.code === "NOT_FOUND" || err.code === "UNSUPPORTED_CHAIN")) throw notServed(ctx);
    throw routerFailure(err);
  }
  const sources = (Array.isArray(listed.sources) ? listed.sources : []) as readonly Source[];

  /* The fee on a fill at another venue, as the API read it from the fill router. Not answered = the rule's text. */
  let feeBps: number | null = null;
  let feeReadFrom: string | null = null;
  let fillRouterConfigured: boolean | null = null;
  try {
    const cfg = await client.feeConfig(ctx.chainId);
    fillRouterConfigured = cfg["configured"] === true;
    if (fillRouterConfigured && typeof cfg["feeBps"] === "number" && Number.isInteger(cfg["feeBps"])) {
      feeBps = cfg["feeBps"];
      feeReadFrom = typeof cfg["readFrom"] === "string" ? cfg["readFrom"] : null;
    }
  } catch {
    /* the venue list still stands; the fee falls back to the rule below */
  }
  const otherFee = feeBps !== null ? `${bpsPercent(feeBps)} Gully fee (read from the fill router)` : `${bpsPercent(RULE_FALLBACK_BPS)} Gully fee (the rule; the fill router's number could not be read just now)`;
  const feeOf = (s: Source): string => (isGullyCoreSource(s) ? "0% Gully fee" : otherFee);
  const mode = routerChainMode(ctx.chainId);

  out.line(ui.bold(`${sources.length} venue${sources.length === 1 ? "" : "s"} on ${ctx.name}`));
  if (sources.length === 0) out.line("  The router lists no venue here yet.");
  for (const s of sources) {
    const state = s.enabled ? ui.success("on") : `off${s.reason !== undefined && s.reason !== "" ? `: ${s.reason}` : ""}`;
    out.line(`  ${s.name}  ${ui.muted(KIND_WORDS[s.kind] ?? s.kind)}  ${state}  ${feeOf(s)}`);
  }
  out.line("");
  out.line(feeBps !== null ? `Fee rule: 0% Gully fee on Gully Core pools, ${bpsPercent(feeBps)} on other venues (read from the fill router).` : `Fee rule: ${ROUTER_FEE_RULE}.`);
  if (mode === "gully-core-pools-only" || fillRouterConfigured === false) out.line(ui.muted("Only Gully Core pools are routed on this chain, so no routed fee applies here."));
  out.line(ui.muted("Each pool's own trading fee is inside the quoted output."));

  out.result("router venues", {
    chainId: ctx.chainId,
    result: {
      mode,
      routers: listed.routers,
      venues: sources.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        enabled: s.enabled,
        reason: s.reason ?? null,
        gullyCore: isGullyCoreSource(s),
        feeBps: isGullyCoreSource(s) ? 0 : (feeBps ?? RULE_FALLBACK_BPS),
        target: s.target,
      })),
      fee: {
        gullyCorePoolsBps: 0,
        otherVenuesBps: feeBps ?? RULE_FALLBACK_BPS,
        source: feeBps !== null ? "fill-router" : "rule",
        readFrom: feeReadFrom,
        rule: ROUTER_FEE_RULE,
      },
    },
  });
  return 0;
}

const wantsHelp = (argv: readonly string[]): boolean => argv.includes("--help") || argv.includes("-h");

/** Hands a routed quote or swap to swap.ts after the two checks that belong to `router`. */
async function routed(argv: readonly string[], spec: CommandSpec, run: (argv: readonly string[]) => Promise<number>): Promise<number> {
  const json = argv.includes("--json");
  if (wantsHelp(argv)) {
    const cmd = parseCommand(json ? ["--json"] : [], spec);
    cmd.out.line(helpText(spec));
    cmd.out.line("");
    cmd.out.line(`Fee rule: ${ROUTER_FEE_RULE}. The review shows the fee this trade pays as "Routed fee".`);
    return 0;
  }
  if (argv.some((a) => a === "--pool" || a.startsWith("--pool="))) {
    throw new UsageError("--pool trades on one pool without the router", `use gullycore swap ${spec === ROUTER_QUOTE_SPEC ? "quote" : "exec"} --pool <id> for that`);
  }
  /* Read here only to refuse an unserved chain in plain words. Anything wrong with the command line itself is
     left for swap.ts to report, which parses it again with its own checks (raw keys, unknown flags). */
  let ctx: ChainContext | null = null;
  try {
    const args = parseArgs(argv, { ...spec.flags, help: { kind: "boolean", short: "h", describe: "" } });
    const named = getString(args, "chain") ?? getString(args, "network") ?? loadConfig().network;
    if (named !== undefined) ctx = resolveChain({ chain: named, rpc: getString(args, "rpc"), deployment: getString(args, "deployment") });
  } catch {
    ctx = null;
  }
  if (ctx !== null) assertServed(ctx);
  const code = await run(argv);
  new Output(json).line(ui.muted(`Fee rule: ${ROUTER_FEE_RULE}.`));
  return code;
}

export const runRouterQuote = (argv: readonly string[]): Promise<number> => routed(argv, ROUTER_QUOTE_SPEC, runSwapQuote);
export const runRouterSwap = (argv: readonly string[]): Promise<number> => routed(argv, ROUTER_SWAP_SPEC, runSwapExec);

const ROUTER_SUBCOMMANDS = "gullycore router venues | quote | swap";

export async function runRouter(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "venues" || sub === "sources") return runRouterVenues(rest);
  if (sub === "quote") return runRouterQuote(rest);
  if (sub === "swap" || sub === "exec") return runRouterSwap(rest);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    const cmd = parseCommand([], { name: "router", summary: "", usage: "", flags: {} });
    cmd.out.line(ROUTER_SPECS.map(helpText).join("\n\n"));
    return sub === undefined ? EXIT.USAGE : 0;
  }
  throw new UsageError(`unknown router command "${sub}"`, ROUTER_SUBCOMMANDS);
}
