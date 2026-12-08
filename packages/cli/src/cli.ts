// SPDX-License-Identifier: MIT
/**
 * `gullycore <command>`: the command table, the dispatcher, and the one place `--json` is enforced.
 *
 * A NEW COMMAND goes here: its import, its COMMANDS row, its `case` in `dispatch`. `bin/gullycore.ts` only
 * calls `runCli`, so tests drive the same dispatcher a terminal does.
 *
 * THE --json RULE. With `--json` anywhere on the command line, stdout carries exactly one JSON document in
 * the `gullycore.cli/1` envelope, for every command and every outcome: a result, a help screen
 * (`result.help`), a version (`result.version`), a usage mistake or a thrown error
 * (`ok: false`, `error: { message, hint, exitCode }`, with `exitCode` equal to the process exit code).
 * `runCli` holds stdout while the command runs. A command that already printed its own envelope passes
 * through untouched; anything else (a help screen, a completion script, devnet's addresses, a scaffolder's
 * text) is wrapped, so no path can print two documents or none.
 */

import { runAirdrop } from "./commands/airdrop.js";
import { runBitmap } from "./commands/bitmap.js";
import { commandTree, runCompletion } from "./commands/completion.js";
import { runConfig } from "./commands/config.js";
import { runDevnet } from "./commands/devnet.js";
import { runDoctor } from "./commands/doctor.js";
import { runChain, runFees, runTokens } from "./commands/info.js";
import { runInit } from "./commands/init.js";
import { runLaunch } from "./commands/launch.js";
import { runLaunchpad } from "./commands/launchpad.js";
import { runLiquidity } from "./commands/liquidity.js";
import { runNew } from "./commands/new.js";
import { runOracle } from "./commands/oracle.js";
import { runDca, runOrders } from "./commands/orders.js";
import { runPool } from "./commands/pool.js";
import { runRouter } from "./commands/router.js";
import { runSite } from "./commands/site.js";
import { runSolana } from "./commands/solana.js";
import { runStocks } from "./commands/stocks.js";
import { runSwap } from "./commands/swap.js";
import { runLock, runMultisend, runSplit } from "./commands/utilities.js";
import { runVault } from "./commands/vault.js";
import { BRAND_LINE, ui } from "./lib/brand.js";
import { printLogo } from "./lib/logo.js";
import { currentCommand, normalizeError, resetCurrentCommand } from "./lib/command.js";
import { JSON_SCHEMA, failureEnvelope, setJsonStdout, successEnvelope } from "./lib/output.js";
import { Aborted, installKitPalette } from "./lib/prompt.js";
import { EXIT, UsageError, UserError, info, reportFatal } from "./util/log.js";
import { CLI_VERSION } from "./version.js";

const COMMANDS = [
  ["swap", "quote and swap: fee and minimum out shown, simulated, then signed"],
  ["router", "the router: the venues it fills through and the fee on each, a routed quote, a routed swap"],
  ["stocks", "tokenised stocks: list, quote in dollars against a fair price, venues; trading on the test network only"],
  ["oracle", "prices from the chain: Cairn feeds (beta), and a pool's average price from its oracle hook"],
  ["pool", "list pools, read one, open a new one"],
  ["liquidity", "add to or remove from a CL or Bin pool"],
  ["launch", "launch a token on a locked pool with the launch kit, priced by its opening market cap"],
  ["orders", "limit orders: place a sell at a price level, list, cancel, withdraw a fill"],
  ["dca", "DCA plans: buy or sell in equal slices on a schedule, list, cancel"],
  ["launchpad", "a hosted Launchpad: register, settings, show, what it earned, claim the fees"],
  ["vault", "managed vaults: list, read, pools that can host one, create, deposit, withdraw, harvest, rebalance"],
  ["lock", "lock tokens or a CL position, vest, check, claim"],
  ["fees", "what Gully charges, read from the chain: the flat 0.30% for outside builders"],
  ["tokens", "the tokens on a chain, one token, a balance"],
  ["chain", "where Gully Core runs, and one chain's live status"],
  ["solana", "Gully Core on Solana devnet, read only: programs, launch types, launchpads, locks, airdrops, splits"],
  ["config", "settings: default network, slippage, keystore path, RPCs"],
  ["doctor", "check RPC health, the contract clock, the address book and your wallet"],
  ["site", "create or edit a hosted Launchpad or DEX site"],
  ["airdrop", "build, create, verify and claim Merkle airdrops"],
  ["multisend", "send to many addresses from a CSV"],
  ["split", "create a Team split"],
  ["init", "scaffold a Gully Core app: DEX, Launchpad or both (@gullylabs/create-core-app)"],
  ["new", "scaffold a hook project"],
  ["devnet", "run a local node with the whole protocol deployed"],
  ["bitmap", "encode, decode and explain hook permission bitmaps"],
  ["completion", "print a shell completion script: bash, zsh, fish, powershell"],
] as const;

const USAGE = `${ui.bold("gullycore")} ${ui.muted(`v${CLI_VERSION}`)}
${ui.muted(BRAND_LINE)}

${ui.bold("USAGE")}
  gullycore <command> [options]

${ui.bold("COMMANDS")}
${COMMANDS.map(([name, describe]) => `  ${ui.accent(name.padEnd(12))}${describe}`).join("\n")}

${ui.bold("SIGNING")}
  Default is --print: the unsigned transaction, nothing signed. Every transaction is simulated first.
  --dry-run simulates and shows the review; it never unlocks a key.
  --keystore <file> signs with an encrypted keystore (cast wallet new / import); GULLYCORE_KEYSTORE or
  the keystore setting name it for scripts. --hardware ledger|trezor signs on a device through cast.
  --safe-batch <file> writes a Safe Transaction Builder file for a Safe's owners to load and sign in the
  Safe app: the sender is the Safe (--safe <address>, else the chain's governance Safe), nothing is sent.
  gullycore never accepts a raw private key or mnemonic.

${ui.bold("SAFETY")}
  A chain with no deployment refuses writes. A mainnet write asks you to type a confirmation; --yes
  skips it only with --network named on the command line. Slippage above 5% needs --accept-high-slippage.

${ui.bold("EXIT CODES")}
  0 done · 1 failed · 2 usage · 3 no deployment · 4 would revert or did · 5 network · 6 refused · 130 cancelled

${ui.bold("EXAMPLES")}
  gullycore chain list
  gullycore doctor --chain gully-testnet
  gullycore swap quote --in ETH --out 0x3De9Cbf8E013897c4CAc6C0dc523abf965372358 --amount 0.001 --chain gully-testnet
  gullycore pool list --chain gully-testnet --json
  gullycore launch --chain gully-testnet --name Mochi --symbol MOCHI --market-cap 2 --from 0x… --json

Run \`gullycore <command> --help\` for a command's options. Every prompt has a flag; --yes and --json
make any command scriptable. Every command takes --json and then prints exactly one document on stdout
(schema ${JSON_SCHEMA}); a failure is { ok: false, error: { message, hint, exitCode } }.
`;

/** `new`, `init` and `bitmap` parse their own flags and do not know --json: `runCli` wraps what they print. */
const withoutJson = (argv: readonly string[]): string[] => argv.filter((a) => a !== "--json");

/** The command table. Returns an exit code, or throws a `UserError` the caller reports. */
export async function dispatch(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    printLogo();
    info(USAGE);
    return command === undefined ? EXIT.USAGE : 0;
  }
  if (command === "--version" || command === "-v") {
    info(CLI_VERSION);
    return 0;
  }
  installKitPalette();
  switch (command) {
    case "swap":
      return runSwap(rest);
    case "quote":
      return runSwap(["quote", ...rest]);
    case "router":
      return runRouter(rest);
    case "stocks":
      return runStocks(rest);
    case "oracle":
      return runOracle(rest);
    case "pool":
      return runPool(rest);
    case "liquidity":
      return runLiquidity(rest);
    case "launch":
      return runLaunch(rest);
    case "vault":
    case "vaults":
      return runVault(rest);
    case "lock":
      return runLock(rest);
    case "fees":
      return runFees(rest);
    case "tokens":
      return runTokens(rest);
    case "chain":
    case "chains":
      return runChain(rest);
    case "solana":
      return runSolana(rest);
    case "config":
      return runConfig(rest);
    case "doctor":
      return runDoctor(rest);
    case "launchpad":
      return runLaunchpad(rest);
    case "orders":
      return runOrders(rest);
    case "dca":
      return runDca(rest);
    case "site":
      return runSite(rest);
    case "airdrop":
      return runAirdrop(rest);
    case "multisend":
      return runMultisend(rest);
    case "split":
      return runSplit(rest);
    case "init":
      return runInit(withoutJson(rest));
    case "new":
    case "create":
      return runNew(withoutJson(rest), "gullycore new", CLI_VERSION);
    case "devnet":
      return runDevnet(rest);
    case "bitmap":
    case "permissions":
      return runBitmap(withoutJson(rest));
    case "completion":
      return runCompletion(rest);
    default:
      throw new UsageError(`unknown command "${command}"`, `available commands: ${COMMANDS.map(([name]) => name).join(", ")}`);
  }
}

/** Other names a command answers to, so the JSON document names the command, not the alias. */
const ALIASES: Readonly<Record<string, string>> = { create: "new", permissions: "bitmap", chains: "chain", vaults: "vault", help: "gullycore" };

function fatal(raw: unknown): { code: number; message: string; hint: string | null } {
  const err = normalizeError(raw);
  if (err instanceof Aborted) {
    process.stderr.write(`${err.message}\n`);
    return { code: EXIT.CANCELLED, message: err.message, hint: null };
  }
  const code = reportFatal(err);
  return { code, message: err instanceof Error ? err.message : String(err), hint: err instanceof UserError ? (err.hint ?? null) : null };
}

/** A document a command printed itself: the envelope, whole and alone on stdout. */
function ownEnvelope(text: string): boolean {
  try {
    const doc = JSON.parse(text) as { schema?: unknown; command?: unknown; ok?: unknown } | null;
    return typeof doc === "object" && doc !== null && doc.schema === JSON_SCHEMA && typeof doc.command === "string" && typeof doc.ok === "boolean";
  } catch {
    return false;
  }
}

function plainObject(text: string): Record<string, unknown> | null {
  try {
    const doc: unknown = JSON.parse(text);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Runs one command line and returns the exit code. Never throws: an error is reported on stderr and, with
 * `--json`, as the failure document on stdout.
 */
export async function runCli(input: readonly string[]): Promise<number> {
  const json = input.includes("--json");
  /* `gullycore --json <command>` reads the same as `gullycore <command> --json`. */
  const moved = json && input[0] === "--json" ? [...input.slice(1), "--json"] : [...input];
  const argv = moved.length === 1 && moved[0] === "--json" ? [] : moved;
  resetCurrentCommand();
  if (!json) {
    try {
      return await dispatch(argv);
    } catch (raw) {
      return fatal(raw).code;
    }
  }

  const bare = argv.filter((a) => a !== "--json");
  const groupAlone = bare.length === 1 && bare[0] !== "config" && bare[0] !== "lock" && Object.keys(commandTree()[bare[0] as string]?.subs ?? {}).length > 0;
  const write = process.stdout.write.bind(process.stdout);
  let captured = "";
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  setJsonStdout(true);
  let code: number;
  let failure: { message: string; hint: string | null } | null = null;
  try {
    /* A group named alone (`gullycore vault --json`) is a usage failure that carries the group's help, as on a terminal. */
    code = groupAlone ? await dispatch([argv[0] as string, "--help", "--json"]) : await dispatch(argv);
    if (groupAlone && code === 0) code = EXIT.USAGE;
  } catch (raw) {
    const f = fatal(raw);
    code = f.code;
    failure = { message: f.message, hint: f.hint };
  } finally {
    process.stdout.write = write;
    setJsonStdout(false);
  }

  const words = argv.filter((a) => !a.startsWith("-"));
  const first = argv[0] !== undefined && !argv[0].startsWith("-") ? argv[0] : undefined;
  const cur = currentCommand();
  const known = first !== undefined && (COMMANDS.some(([c]) => c === first) || first in ALIASES || first === "quote");
  const name = cur?.command ?? (first !== undefined && known ? (ALIASES[first] ?? first) : "gullycore");
  const emit = (doc: unknown): void => {
    write(`${JSON.stringify(doc, null, 2)}\n`);
  };

  if (failure !== null) {
    emit(failureEnvelope(name, failure.message, failure.hint, code));
    return code;
  }
  const text = captured.trim();
  if (ownEnvelope(text)) {
    write(captured);
    return code;
  }
  /* Nothing on stdout: the command wrote its screen through its Output, which --json sends to stderr. */
  const screen = text !== "" ? captured : (cur?.out.transcript() ?? "");
  const askedHelp = groupAlone || argv.includes("--help") || argv.includes("-h") || first === undefined || first === "help";
  const body: Record<string, unknown> = {};
  const object = plainObject(text);
  if (object !== null) {
    /* `devnet --json` prints its addresses as one object: kept at the top level as before, and under `result`. */
    Object.assign(body, object, { result: object });
  } else if (argv[0] === "--version" || argv[0] === "-v") {
    body["result"] = { version: CLI_VERSION };
  } else if (first === "completion" && code === 0 && !askedHelp) {
    body["result"] = { shell: words[1] ?? null, script: captured };
  } else {
    /* `exitCode` and `output` at the top level are what `new`, `init` and `bitmap` have always printed. */
    body["exitCode"] = code;
    body["output"] = screen;
    body["result"] = askedHelp || code === EXIT.USAGE ? { help: screen, output: screen } : { output: screen };
  }
  if (code === 0) {
    emit(successEnvelope(name, body));
    return code;
  }
  const message = code === EXIT.USAGE ? "the command line is incomplete: a subcommand or an argument is missing" : "the command failed";
  const hint = code === EXIT.USAGE ? `gullycore ${name === "gullycore" ? "" : `${name} `}--help lists what it takes` : "the reason is on stderr, and under output";
  emit({ ...successEnvelope(name, body), ...failureEnvelope(name, message, hint, code) });
  return code;
}

/** Every command the dispatcher answers to, for tests that hold other lists to this one. */
export const COMMAND_NAMES: readonly string[] = COMMANDS.map(([name]) => name);
