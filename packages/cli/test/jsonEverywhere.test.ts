// SPDX-License-Identifier: MIT
/**
 * `--json` on every command: stdout is exactly one JSON document in the `gullycore.cli/1` envelope, whatever
 * the command and whatever the outcome, and a failure carries the process exit code.
 *
 * The list of commands is the completion tree, so a command added to the CLI is held to the rule without
 * anyone remembering to add it here. Everything runs through `runCli`, the dispatcher the bin calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { COMMAND_NAMES, runCli } from "../src/cli.js";
import { commandTree } from "../src/commands/completion.js";
import { JSON_SCHEMA } from "../src/lib/output.js";
import { EXIT } from "../src/util/log.js";
import { CLI_VERSION } from "../src/version.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

/* The two commands that start other programs get a stand-in for that part only. */
vi.mock("../src/commands/init.js", async (original) => {
  const real = await original<typeof import("../src/commands/init.js")>();
  const { UserError } = await import("../src/util/log.js");
  return {
    ...real,
    runInit: async (argv: readonly string[]): Promise<number> => {
      if (argv.includes("--json")) throw new Error("--json reached the scaffolder");
      if (argv.includes("boom")) throw new UserError("the scaffolder could not write there", "pick an empty folder");
      process.stdout.write("gullycore init: scaffolds a Gully Core app\n");
      return argv.includes("fail") ? 1 : 0;
    },
  };
});
vi.mock("../src/commands/devnet.js", async (original) => {
  const real = await original<typeof import("../src/commands/devnet.js")>();
  return {
    ...real,
    runDevnet: async (argv: readonly string[]): Promise<number> => {
      if (!argv.includes("--port")) return real.runDevnet(argv);
      /* What the real command prints once anvil is up and the protocol is deployed. */
      process.stdout.write(`${JSON.stringify({ rpcUrl: "http://127.0.0.1:8545", deployerKeyIsAnvilDefault: true, chainId: 31337, clPoolManager: "0x1000000000000000000000000000000000000001" }, null, 2)}\n`);
      return 0;
    },
  };
});

interface Doc {
  schema: string;
  command: string;
  ok: boolean;
  result?: any;
  error?: { message: string; hint: string | null; exitCode: number };
  [k: string]: unknown;
}

/** Runs one command line and holds its stdout to the rule. */
async function run(argv: string[]): Promise<{ code: number; doc: Doc; stderr: string }> {
  const r = await capture(() => runCli(argv));
  let doc: Doc;
  try {
    doc = JSON.parse(r.stdout) as Doc;
  } catch {
    throw new Error(`gullycore ${argv.join(" ")}: stdout is not one JSON document:\n${r.stdout.slice(0, 400)}`);
  }
  const where = `gullycore ${argv.join(" ")}`;
  expect(doc.schema, where).toBe(JSON_SCHEMA);
  expect(typeof doc.command, where).toBe("string");
  expect(doc.command.length, where).toBeGreaterThan(0);
  expect(typeof doc.ok, where).toBe("boolean");
  /* One document, pretty printed, one trailing newline, nothing before or after. */
  expect(r.stdout, where).toBe(`${JSON.stringify(doc, null, 2)}\n`);
  if (r.code === 0) expect(doc.ok, where).toBe(true);
  if (!doc.ok) {
    expect(doc.error, where).toBeDefined();
    expect(typeof doc.error?.message, where).toBe("string");
    expect(doc.error?.message.length, where).toBeGreaterThan(0);
    expect(doc.error?.hint === null || typeof doc.error?.hint === "string", where).toBe(true);
    expect(doc.error?.exitCode, where).toBe(r.code);
    expect(r.code, where).not.toBe(0);
  }
  return { code: r.code, doc, stderr: r.stderr };
}

let rpc: Rpc;
beforeEach(async () => {
  rpc = await startMock();
});
afterEach(async () => {
  await rpc.stop();
});

const tree = commandTree();
const names = Object.keys(tree);
const groups = names.filter((n) => Object.keys(tree[n]?.subs ?? {}).length > 0);
/** The name a command's document carries: `quote` is `swap quote`. */
const family = (name: string): string => (name === "quote" ? "swap" : name);

describe("--json on every command", () => {
  it("the completion tree and the dispatcher list the same commands", () => {
    expect([...names].sort()).toEqual([...COMMAND_NAMES, "quote"].sort());
  });

  it("every command and subcommand: --help --json is one document with the help under result.help", async () => {
    const lines: string[][] = [];
    for (const name of names) {
      if (name === "completion") continue;
      lines.push([name, "--help", "--json"]);
      for (const sub of Object.keys(tree[name]?.subs ?? {})) lines.push([name, sub, "--help", "--json"]);
    }
    expect(lines.length).toBeGreaterThan(50);
    for (const argv of lines) {
      const { code, doc } = await run(argv);
      const where = `gullycore ${argv.join(" ")}`;
      expect(code, where).toBe(0);
      expect(doc.ok, where).toBe(true);
      expect(doc.command.split(" ")[0], where).toBe(family(argv[0] as string));
      expect(typeof doc.result?.help, where).toBe("string");
      expect(doc.result.help.length, where).toBeGreaterThan(20);
      expect(doc.result.help, where).toMatch(/gullycore/i);
    }
  }, 120_000);

  it("--json before the command reads the same as after it", async () => {
    const a = await run(["--json", "swap", "quote", "--help"]);
    const b = await run(["swap", "quote", "--help", "--json"]);
    expect(a.doc).toEqual(b.doc);
  });

  it("a group named alone is one document: its help, as a result or as a usage failure", async () => {
    for (const name of groups) {
      if (name === "config" || name === "lock") continue; // these two do something when named alone
      const { code, doc } = await run([name, "--json"]);
      const where = `gullycore ${name} --json`;
      expect([0, EXIT.USAGE], where).toContain(code);
      expect(doc.ok, where).toBe(code === 0);
      expect(typeof doc.result?.help, where).toBe("string");
      expect(doc.result.help.length, where).toBeGreaterThan(20);
    }
  });

  it("an unknown subcommand is a failure document", async () => {
    for (const name of groups) {
      if (name === "lock") continue; // a bare word after `lock` is not a subcommand
      const { code, doc } = await run([name, "no-such-thing", "--json"]);
      const where = `gullycore ${name} no-such-thing --json`;
      expect(doc.ok, where).toBe(false);
      expect(code, where).not.toBe(0);
      expect(doc.command.split(" ")[0], where).toBe(name);
    }
    for (const name of ["swap", "pool", "liquidity", "vault", "tokens", "chain", "config", "completion", "solana"]) {
      expect((await run([name, "no-such-thing", "--json"])).code, name).toBe(EXIT.USAGE);
    }
  });

  it("the top level: help, version, no command, an unknown command", async () => {
    const help = await run(["--help", "--json"]);
    expect(help.code).toBe(0);
    expect(help.doc.command).toBe("gullycore");
    expect(help.doc.result.help).toContain("COMMANDS");
    expect(help.doc.result.help).toContain("EXIT CODES");

    const version = await run(["--version", "--json"]);
    expect(version.code).toBe(0);
    expect(version.doc).toMatchObject({ command: "gullycore", ok: true, result: { version: CLI_VERSION } });

    const none = await run(["--json"]);
    expect(none.code).toBe(EXIT.USAGE);
    expect(none.doc).toMatchObject({ command: "gullycore", ok: false, error: { exitCode: EXIT.USAGE } });
    expect(none.doc.result.help).toContain("COMMANDS");

    const unknown = await run(["frobnicate", "--json"]);
    expect(unknown.code).toBe(EXIT.USAGE);
    expect(unknown.doc).toMatchObject({ command: "gullycore", ok: false, error: { message: 'unknown command "frobnicate"', exitCode: EXIT.USAGE } });
    expect(unknown.doc.error?.hint).toContain("available commands");
  });

  it("completion: the script under result.script, an unknown shell a usage failure", async () => {
    for (const shell of Object.keys(tree["completion"]?.subs ?? {})) {
      const { code, doc } = await run(["completion", shell, "--json"]);
      expect(code).toBe(0);
      expect(doc).toMatchObject({ command: "completion", ok: true, result: { shell } });
      expect(doc.result.script).toContain("gullycore");
      expect((await run(["completion", "--json", shell])).doc.result.script).toBe(doc.result.script);
    }
    const bad = await run(["completion", "tcsh", "--json"]);
    expect(bad.code).toBe(EXIT.USAGE);
    expect(bad.doc).toMatchObject({ command: "completion", ok: false, error: { exitCode: EXIT.USAGE } });
    const bare = await run(["completion", "--json"]);
    expect(bare.code).toBe(EXIT.USAGE);
    expect(bare.doc.ok).toBe(false);
    expect(bare.doc.result.help).toContain("gullycore completion");
  });

  it("devnet: the addresses in the envelope, under result and at the top level as before", async () => {
    const { code, doc } = await run(["devnet", "--json", "--port", "8545"]);
    expect(code).toBe(0);
    expect(doc).toMatchObject({ command: "devnet", ok: true, rpcUrl: "http://127.0.0.1:8545", chainId: 31337, deployerKeyIsAnvilDefault: true });
    expect(doc.result).toEqual({ rpcUrl: "http://127.0.0.1:8545", deployerKeyIsAnvilDefault: true, chainId: 31337, clPoolManager: "0x1000000000000000000000000000000000000001" });
    const bad = await run(["devnet", "--json", "--no-such-flag"]);
    expect(bad.code).toBe(EXIT.USAGE);
    expect(bad.doc).toMatchObject({ command: "devnet", ok: false });
  });

  it("init, new and bitmap: their text under output, a non-zero exit and a thrown error as failure documents", async () => {
    const ok = await run(["init", "my-app", "--json"]);
    expect(ok.doc).toMatchObject({ command: "init", ok: true, exitCode: 0, output: "gullycore init: scaffolds a Gully Core app\n" });
    expect(ok.doc.result.output).toBe(ok.doc.output);

    const failed = await run(["init", "fail", "--json"]);
    expect(failed.code).toBe(1);
    expect(failed.doc).toMatchObject({ command: "init", ok: false, exitCode: 1, error: { exitCode: 1 } });
    expect(failed.doc.output).toContain("scaffolds");

    const thrown = await run(["init", "boom", "--json"]);
    expect(thrown.code).toBe(1);
    expect(thrown.doc).toMatchObject({ command: "init", ok: false, error: { message: "the scaffolder could not write there", hint: "pick an empty folder", exitCode: 1 } });
    expect(thrown.stderr).toContain("the scaffolder could not write there");

    const bitmap = await run(["bitmap", "--list", "--json"]);
    expect(bitmap.doc).toMatchObject({ command: "bitmap", ok: true, exitCode: 0 });
    expect(bitmap.doc.output).toContain("beforeSwap");
    expect((await run(["permissions", "--list", "--json"])).doc.command).toBe("bitmap");

    const badFlag = await run(["bitmap", "--no-such-flag", "--json"]);
    expect(badFlag.code).toBe(EXIT.USAGE);
    expect(badFlag.doc).toMatchObject({ command: "bitmap", ok: false, error: { exitCode: EXIT.USAGE } });

    const badNew = await run(["new", "--no-such-flag", "--json"]);
    expect(badNew.code).toBe(EXIT.USAGE);
    expect(badNew.doc).toMatchObject({ command: "new", ok: false });
    expect((await run(["create", "--no-such-flag", "--json"])).doc.command).toBe("new");
  });

  it("config: the action is named in the result", async () => {
    const path = await run(["config", "path", "--json"]);
    expect(path.doc).toMatchObject({ command: "config", ok: true, result: { action: "path" } });
    expect(typeof path.doc.result.path).toBe("string");
    expect((await run(["config", "--json"])).doc.result.action).toBe("list");
    expect((await run(["config", "get", "network", "--json"])).doc.result).toMatchObject({ action: "get", key: "network" });
    const bad = await run(["config", "get", "--json"]);
    expect(bad.code).toBe(EXIT.USAGE);
    expect(bad.doc.ok).toBe(false);
  });

  it("commands against a node: a result, and each kind of failure with its exit code", async () => {
    const list = await run(["chain", "list", "--json"]);
    expect(list.code).toBe(0);
    expect(list.doc.command).toBe("chain list");
    expect(Array.isArray(list.doc.result.chains)).toBe(true);

    const noDeployment = await run(["tokens", "list", "--chain", "hyperevm", "--rpc", rpc.url, "--json"]);
    expect(noDeployment.code).toBe(EXIT.NO_DEPLOYMENT);
    expect(noDeployment.doc).toMatchObject({ command: "tokens list", ok: false, error: { exitCode: EXIT.NO_DEPLOYMENT } });

    const badFlag = await run(["pool", "list", "--no-such-flag", "--json"]);
    expect(badFlag.code).toBe(EXIT.USAGE);
    expect(badFlag.doc).toMatchObject({ command: "pool list", ok: false, error: { message: 'unknown flag "--no-such-flag"', exitCode: EXIT.USAGE } });

    const rawKey = await run(["split", "--private-key", "x", "--json"]);
    expect(rawKey.doc.ok).toBe(false);
    expect(rawKey.doc.error?.message).toContain("never accepts a raw private key");

    const noSafe = await run(["split", "--name", "Team", "--payees", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8:100", "--chain", "485590", "--rpc", rpc.url, "--safe", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "--json"]);
    expect(noSafe.code).toBe(EXIT.USAGE);
    expect(noSafe.doc.error?.message).toBe("--safe needs --safe-batch <file>");
    expect(rpc.sent).toHaveLength(0);
  });

  it("without --json nothing is wrapped: the screen goes to stdout as it always did", async () => {
    const r = await capture(() => runCli(["--version"]));
    expect(r.stdout).toBe(`${CLI_VERSION}\n`);
    const bad = await capture(() => runCli(["frobnicate"]));
    expect(bad.code).toBe(EXIT.USAGE);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain('unknown command "frobnicate"');
  });
});
