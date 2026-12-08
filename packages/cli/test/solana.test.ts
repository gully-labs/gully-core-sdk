// SPDX-License-Identifier: MIT
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { requireDeployment, type SolanaRpc } from "@gullylabs/core-sdk/solana";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { commandTree } from "../src/commands/completion.js";
import { SOLANA_SUBCOMMANDS, runSolana } from "../src/commands/solana.js";
import { EXIT } from "../src/util/log.js";
import { capture } from "./helpers/mockChain.js";

const FX = fileURLToPath(new URL("../../sdk/test/fixtures/solana/", import.meta.url));
const fx = (f: string): string => readFileSync(join(FX, f), "utf8").trim();
const d = requireDeployment("devnet");
const FEE_SNAP = "KQ2FM6No/Ej8AW21HASnJ7YrTZDUPulzbJ0U3MdmOsDrDDmA4xkGY1acVqa5XaTSKgXL4Hz3bXjq9WB0f+DE1PIRFZdeEIVNlTe4CwAAAAAAABAnAAAAAAAAiBMAAAAAAACghgEAAAAAAECS0gAAAAAAIKEHAAAAAAA8AAAAAAAAAP8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

/** A Solana RPC that answers from the real devnet accounts kept as SDK fixtures. Records every call. */
function stubRpc(calls: string[] = []): SolanaRpc {
  const acct = (data: string, owner: string) => ({ data: [data, "base64"], owner, executable: false, lamports: 1 });
  const rows = (pubkey: string, file: string, owner: string) => [{ pubkey, account: acct(fx(file), owner) }];
  return {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      const target = params[0] as string;
      calls.push(`${method} ${target}`);
      if (method === "getAccountInfo") {
        if (target === d.feeSettings) return { value: acct(FEE_SNAP, d.programs.cpSwap) } as T;
        if (target === d.kitSettings) return { value: acct(fx("kit-5bi3FtvtNaptU27UWqM1sXyZKZt3QtKUCnY7GAzU4xWv.b64"), d.programs.launch) } as T;
        return { value: null } as T;
      }
      const size = (params[1] as { filters: Array<{ dataSize: number }> }).filters[0]!.dataSize;
      if (target === d.programs.launch) {
        return (size === 169
          ? rows("DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy", "launchpad-DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy.b64", d.programs.launch)
          : rows("9bGJW9TPQ9VBzWiBp1Ls3P1WALYewAt2WpxosfcxNzhR", "launch-9bGJW9TPQ9VBzWiBp1Ls3P1WALYewAt2WpxosfcxNzhR.b64", d.programs.launch)) as T;
      }
      if (target === d.programs.lock) return rows("2Qwe7GhJAKcBPpgennCKAJBG3eq731SwpT6UfFkn9FsK", "lock-2Qwe7GhJAKcBPpgennCKAJBG3eq731SwpT6UfFkn9FsK.b64", d.programs.lock) as T;
      if (target === d.programs.airdrop) return rows("6Boe3e7VDyQSXchjU8Gep8akvownc6FQ2AvzFWqaxNes", "distributor-6Boe3e7VDyQSXchjU8Gep8akvownc6FQ2AvzFWqaxNes.b64", d.programs.airdrop) as T;
      if (target === d.programs.split) return rows("8bACb9sDZPPCnYM1i5J1GqTNHE4bChw6nrCFZ3yRfTKB", "split-8bACb9sDZPPCnYM1i5J1GqTNHE4bChw6nrCFZ3yRfTKB.b64", d.programs.split) as T;
      return [] as T;
    },
  };
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gullycore-sol-"));
  process.env["GULLYCORE_CONFIG"] = join(dir, "config.json");
});
afterAll(() => {
  delete process.env["GULLYCORE_CONFIG"];
  rmSync(dir, { recursive: true, force: true });
});

const parse = (s: string): any => JSON.parse(s);

describe("gullycore solana (read only, devnet)", () => {
  it("is in the completion tree with every subcommand", () => {
    const tree = commandTree();
    expect(Object.keys(tree["solana"]!.subs)).toEqual([...SOLANA_SUBCOMMANDS]);
    expect(tree["solana"]!.subs["locks"]).toContain("--mint");
  });
  it("launch-types needs no network and lists the six types", async () => {
    const calls: string[] = [];
    const r = await capture(() => runSolana(["launch-types", "--json"], { rpc: stubRpc(calls) }));
    expect(r.code).toBe(0);
    const j = parse(r.stdout);
    expect(j.command).toBe("solana launch-types");
    expect(j.result.types.map((t: { name: string }) => t.name)).toEqual(["Custom", "FairLaunch", "AntiSniperAggressive", "Stealth", "NoTax", "Standard"]);
    expect(calls).toEqual([]);
  });
  it("info reads the fee settings and the kit settings and says devnet, with no audit wording", async () => {
    const r = await capture(() => runSolana(["info", "--json"], { rpc: stubRpc() }));
    const j = parse(r.stdout).result;
    expect(Object.keys(j.deployment.programs).sort()).toEqual(["airdrop", "cpSwap", "launch", "lock", "split"]);
    expect(j.fees.builderFeePips).toBe(3000);
    expect(j.kitSettings.admin).toBe(d.governance.vaults.admin);
    expect(j.audited).toBe(false);
    const human = await capture(() => runSolana(["info"], { rpc: stubRpc() }));
    expect(human.stdout).toContain("devnet SOL has no value");
    expect(human.stdout).not.toMatch(/audit/i);
    expect(human.stdout).toContain("0.3% to Gully, nothing else");
  });
  it("launches, launchpads, locks, airdrops and splits decode real devnet accounts", async () => {
    const run = async (sub: string, ...more: string[]) => parse((await capture(() => runSolana([sub, "--json", ...more], { rpc: stubRpc() }))).stdout).result;
    const launches = await run("launches");
    expect(launches[0]).toMatchObject({ launchType: 1, launchTypeName: "FairLaunch", launchpad: "DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy" });
    const pads = await run("launchpads");
    expect(pads.launchpads[0]).toMatchObject({ feeShareBps: 2000, taxShareBps: 1500, allowedTypes: [1, 5], launchFeeLamports: "1000000" });
    expect((await run("locks"))[0]).toMatchObject({ kind: "token", withdrawn: true, amount: "1000000" });
    expect(await run("locks", "--mint", d.wsol)).toEqual([]);
    expect((await run("airdrops"))[0]).toMatchObject({ maxNumNodes: 500, numClaimed: 1, totalClaimed: "400000" });
    expect((await run("splits"))[0].recipients.map((x: { shareBps: number }) => x.shareBps)).toEqual([7000, 3000]);
  });
  it("refuses another cluster, an unknown subcommand and a bad mint", async () => {
    await expect(runSolana(["info", "--cluster", "mainnet-beta"], { rpc: stubRpc() })).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
    await expect(runSolana(["pools"], { rpc: stubRpc() })).rejects.toThrow(/unknown: gullycore solana pools/);
    await expect(runSolana(["locks", "--mint", "0xabc"], { rpc: stubRpc() })).rejects.toThrow(/not a Solana address/);
  });
  it("an RPC failure is a network error with no URL in it", async () => {
    const bad: SolanaRpc = { call: async () => { throw new Error("getProgramAccounts: HTTP 429 at https://rpc.example/key-123"); } };
    await expect(runSolana(["splits"], { rpc: bad })).rejects.toMatchObject({ exitCode: EXIT.NETWORK });
    await expect(runSolana(["splits"], { rpc: bad })).rejects.not.toThrow(/rpc\.example/);
  });
});
