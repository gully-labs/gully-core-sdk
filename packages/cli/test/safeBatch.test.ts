// SPDX-License-Identifier: MIT
/**
 * `--safe-batch <file>`: the file is the Safe Transaction Builder's own format, it holds exactly the calls
 * the command simulated from the Safe, in order, and nothing is signed or sent while it is written.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeCLPoolParameters, poolKeyToId, type PoolKey } from "@gullylabs/core-sdk";
import { GULLYCORE_LP_LOCKER_ABI, GULLYCORE_PAD_ABI, GULLYCORE_PAD_FACTORY_ABI, LAUNCHPAD_KIT_V2_ABI, LAUNCH_GUARD_HOOK_ABI, LAUNCH_TOKEN_FACTORY_ABI } from "@gullylabs/core-sdk/launchpad";
import { parseTransactionBuilderBatch } from "@gullylabs/core-sdk/safe";
import { GULLYCORE_SPLIT_FACTORY_ABI } from "@gullylabs/core-sdk/split";
import { MANAGED_VAULT_ABI, ORACLE_HOOK_ABI, ORACLE_KIND, VAULT_FACTORY_ABI, defaultVaultConfig } from "@gullylabs/core-sdk/vaults";
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, isAddress, parseAbi, type Abi, type AbiParameter, type Address, type Hex } from "viem";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { runSite } from "../src/commands/site.js";
import { runSplit } from "../src/commands/utilities.js";
import { runVaultCreate, runVaultDeposit } from "../src/commands/vault.js";
import { assertSafeBatchAllowed } from "../src/lib/flow.js";
import { JSON_SCHEMA } from "../src/lib/output.js";
import { TX_BUILDER_VERSION, buildSafeBatch, txBuilderChecksum, writeSafeBatch } from "../src/lib/safeBatch.js";
import { signModeOf } from "../src/lib/tx.js";
import { parseArgs } from "../src/util/args.js";
import { SIGNER_FLAGS } from "../src/lib/tx.js";
import { EXIT } from "../src/util/log.js";
import { BOOK, KEY, SENDER, TOKEN_A, TOKEN_B, apiPool, stockChain, throwawayKeystore } from "./helpers/fixture.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

const SAFE = getAddress(BOOK.governanceSafe);
const OTHER_SAFE: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const FACTORY = BOOK.vaultFactory as Address;
const ORACLE_HOOK = BOOK.oracleHook as Address;
const VAULT: Address = "0x3000000000000000000000000000000000000003";
const PAD: Address = "0x6000000000000000000000000000000000000006";
const ORACLE_KEY: PoolKey = { ...KEY, hooks: ORACLE_HOOK, parameters: encodeCLPoolParameters(0, 60) };
const ORACLE_POOL_ID: Hex = poolKeyToId(ORACLE_KEY);
const ETH = 10n ** 18n;

const dir = mkdtempSync(join(tmpdir(), "gullycore-safebatch-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => join(dir, `batch-${++n}.json`);

let rpc: Rpc;
const chain = (): string[] => ["--chain", "485590", "--rpc", rpc.url];
const chainApi = (): string[] => [...chain(), "--api", rpc.url];
const read = (file: string): any => JSON.parse(readFileSync(file, "utf8"));

/** The Transaction Builder's own shape (safe-react-apps `BatchFile`), checked field by field. */
function expectTxBuilderShape(doc: any, chainId: number, safe: Address, count: number): void {
  expect(Object.keys(doc).sort()).toEqual(["chainId", "createdAt", "meta", "transactions", "version"]);
  expect(doc.version).toBe("1.0");
  expect(doc.chainId).toBe(String(chainId));
  expect(typeof doc.chainId).toBe("string");
  expect(typeof doc.createdAt).toBe("number");
  expect(Number.isInteger(doc.createdAt)).toBe(true);
  expect(Object.keys(doc.meta).sort()).toEqual(["checksum", "createdFromOwnerAddress", "createdFromSafeAddress", "description", "name", "txBuilderVersion"]);
  expect(doc.meta.txBuilderVersion).toBe(TX_BUILDER_VERSION);
  expect(doc.meta.createdFromSafeAddress).toBe(getAddress(safe));
  expect(doc.meta.createdFromOwnerAddress).toBe("");
  expect(typeof doc.meta.name).toBe("string");
  expect(doc.meta.checksum).toBe(txBuilderChecksum(doc));
  expect(doc.transactions).toHaveLength(count);
  for (const t of doc.transactions) {
    expect(Object.keys(t).sort()).toEqual(["contractInputsValues", "contractMethod", "data", "to", "value"]);
    expect(isAddress(t.to, { strict: true })).toBe(true);
    expect(t.to).toBe(getAddress(t.to));
    /* The Builder refuses a batch whose numbers are not strings. */
    expect(typeof t.value).toBe("string");
    expect(t.value).toMatch(/^(0|[1-9][0-9]*)$/);
    expect(t.data).toMatch(/^0x([0-9a-f]{2})*$/i);
    expect(t.contractMethod).toBeNull();
    expect(t.contractInputsValues).toBeNull();
  }
}

/** The file read back the way a signing tool reads it: same calls, same chain, same Safe. */
function expectRoundTrip(file: string, chainId: number, safe: Address, txs: ReadonlyArray<{ to: string; value: string; data: string }>): void {
  const parsed = parseTransactionBuilderBatch(readFileSync(file, "utf8"));
  expect(parsed.chainId).toBe(chainId);
  expect(parsed.createdFromSafeAddress).toBe(getAddress(safe));
  expect(parsed.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data }))).toEqual(txs.map((t) => ({ to: getAddress(t.to), value: t.value, data: t.data })));
}

/** The launch kit's limits are some thirty reads: every view of the kit and its parts answers a zero value. */
const PART: Address = "0x7000000000000000000000000000000000000007";
function zeroOf(p: AbiParameter): unknown {
  const t = p.type;
  if (t.endsWith("]")) return [];
  if (t === "tuple") return Object.fromEntries(((p as { components?: AbiParameter[] }).components ?? []).map((c) => [c.name ?? "", zeroOf(c)]));
  if (/^u?int/.test(t)) return 0n;
  if (t === "address") return PART;
  if (t === "bool") return false;
  if (t === "string") return "";
  if (t === "bytes") return "0x";
  return `0x${"00".repeat(Number(t.slice(5)))}`;
}
function stockZeros(address: Address, abi: Abi | readonly unknown[]): void {
  const seen = new Set<string>();
  for (const f of abi as Abi) {
    if (f.type !== "function" || (f.stateMutability !== "view" && f.stateMutability !== "pure") || seen.has(f.name)) continue;
    seen.add(f.name);
    const outs = f.outputs.map((o) => zeroOf(o));
    rpc.on(address, [f], f.name, outs.length === 1 ? outs[0] : outs);
  }
}

function stockVaults(opts: { supply?: bigint } = {}): void {
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "vaultCount", 1n);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "vaults", [VAULT]);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "feeWei", 10n ** 15n);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "performanceFeeBps", 1000);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "pendingFee", [0n, 0n]);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "pendingPerformanceFee", [0, 0n]);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "maxPerformanceFeeBps", 2000);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "predictVault", VAULT);
  rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "kind", ORACLE_KIND);
  rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "ORACLE_MIN_WINDOW_SECONDS", 600);
  rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "consult", [0, 60]);
  rpc.api(`/v1/chains/485590/pools/${ORACLE_POOL_ID}`, { ...apiPool(ORACLE_KEY, ORACLE_POOL_ID), hook: { address: ORACLE_HOOK.toLowerCase() } });
  rpc.on(VAULT, MANAGED_VAULT_ABI, "poolKey", ORACLE_KEY);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "oraclePoolKey", ORACLE_KEY);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "config", defaultVaultConfig(60, 500));
  rpc.on(VAULT, MANAGED_VAULT_ABI, "curator", SENDER);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "performanceFeeBps", 1000);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "totalSupply", opts.supply ?? 100n * ETH);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "totalAmounts", opts.supply === 0n ? [0n, 0n] : [50n * ETH, 200n * ETH]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "base", [-960, 1020]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "limit", [1020, 2040]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "positionLiquidity", [10n ** 20n, 10n ** 19n]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "lastRebalanceAt", 1_731_000_000n);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "balanceOf", 10n * ETH);
}

beforeEach(async () => {
  rpc = await startMock();
  stockChain(rpc);
});
afterEach(async () => {
  delete process.env["GULLYCORE_KEYSTORE_PASSWORD"];
  delete process.env["GULLYCORE_KEYSTORE"];
  await rpc.stop();
});

describe("the Safe Transaction Builder file", () => {
  const txs = [
    { to: TOKEN_A.toLowerCase(), value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [VAULT, 5n] }) },
    { to: VAULT, value: 10n ** 15n, data: "0x" as Hex },
  ];

  it("buildSafeBatch: the Builder's fields, checksummed addresses, decimal strings, raw calldata", () => {
    const b = buildSafeBatch({ chainId: 99901, safe: OTHER_SAFE.toLowerCase(), name: "gullycore test", description: "two steps", txs, createdAt: 1_765_000_000_000 });
    expectTxBuilderShape(b, 99901, OTHER_SAFE, 2);
    expect(b.createdAt).toBe(1_765_000_000_000);
    expect(b.meta.name).toBe("gullycore test");
    expect(b.transactions[0]).toEqual({ to: getAddress(TOKEN_A), value: "0", data: txs[0]?.data, contractMethod: null, contractInputsValues: null });
    expect(b.transactions[1]?.value).toBe("1000000000000000");
    /* Pure: the same input gives the same file. */
    expect(buildSafeBatch({ chainId: 99901, safe: OTHER_SAFE, name: "gullycore test", description: "two steps", txs, createdAt: 1_765_000_000_000 })).toEqual(b);
  });

  it("refuses an empty batch, a bad address and bad calldata", () => {
    const base = { chainId: 1, safe: OTHER_SAFE, name: "n", description: "d", createdAt: 1 };
    expect(() => buildSafeBatch({ ...base, txs: [] })).toThrow(/at least one transaction/);
    expect(() => buildSafeBatch({ ...base, txs: [{ to: "0x12", value: 0n, data: "0x" }] })).toThrow();
    expect(() => buildSafeBatch({ ...base, txs: [{ to: VAULT, value: 0n, data: "0x123" as Hex }] })).toThrow(/hex calldata/);
    expect(() => buildSafeBatch({ ...base, chainId: 0, txs })).toThrow(/chain id/);
  });

  it("the checksum is the Transaction Builder's own: its test vector, and independent of key order", () => {
    /* safe-react-apps apps/tx-builder/src/lib/checksum.test.ts, file and expected value copied as they are. */
    const vector = {
      version: "1.0",
      chainId: "4",
      createdAt: 1646321521061,
      meta: { name: "test batch file", txBuilderVersion: "1.4.0", checksum: "", createdFromSafeAddress: "0xDF8a1Ce35c9a6ACE153B4e0767942f1E2291a1Aa", createdFromOwnerAddress: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6" },
      transactions: [
        { to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6", value: "0", contractMethod: { inputs: [{ internalType: "address", name: "paramAddress", type: "address" }], name: "testAddress", payable: false }, contractInputsValues: { paramAddress: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6" } },
        { to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6", value: "0", contractMethod: { inputs: [{ internalType: "bool", name: "paramBool", type: "bool" }], name: "testBool", payable: false }, contractInputsValues: { paramAddress: "", paramBool: "false" } },
        { to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6", value: "2000000000000000000", data: "0x42f4579000000000000000000000000049d4450977e2c95362c13d3a31a09311e0ea26a6" },
      ],
    };
    const expected = "0x86c81826dbf7e8a37612153294cc85fdf5c81998dd0a44b86d945502a7eace7c";
    expect(txBuilderChecksum(vector)).toBe(expected);
    const reversed = { transactions: vector.transactions, meta: Object.fromEntries(Object.entries(vector.meta).reverse()), createdAt: vector.createdAt, chainId: vector.chainId, version: vector.version };
    expect(txBuilderChecksum(reversed)).toBe(expected);
    /* The name is not part of it; a transaction is. */
    expect(txBuilderChecksum({ ...vector, meta: { ...vector.meta, name: "renamed" } })).toBe(expected);
    expect(txBuilderChecksum({ ...vector, transactions: [...vector.transactions].reverse() })).not.toBe(expected);
  });

  it("an edited file no longer matches its checksum", () => {
    const b = buildSafeBatch({ chainId: 485590, safe: SAFE, name: "n", description: "d", txs, createdAt: 5 });
    const edited = { ...b, transactions: [{ ...b.transactions[0], to: getAddress(TOKEN_B) }, b.transactions[1]] };
    expect(txBuilderChecksum(edited)).not.toBe(b.meta.checksum);
  });

  it("writeSafeBatch: whole file or none, never over an existing file without force, no temporary file left", () => {
    const b = buildSafeBatch({ chainId: 485590, safe: SAFE, name: "n", description: "d", txs, createdAt: 5 });
    const file = fresh();
    expect(writeSafeBatch(file, b, false)).toBe(file);
    expect(read(file)).toEqual(JSON.parse(JSON.stringify(b)));
    expectRoundTrip(file, 485590, SAFE, b.transactions);
    expect(() => writeSafeBatch(file, { ...b, createdAt: 6 }, false)).toThrow(/already exists/);
    expect(read(file).createdAt).toBe(5);
    writeSafeBatch(file, { ...b, createdAt: 6 }, true);
    expect(read(file).createdAt).toBe(6);
    expect(() => writeSafeBatch(join(dir, "no-such-folder", "b.json"), b, false)).toThrow(/does not exist/);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("--safe-batch: flags", () => {
  const mode = (...argv: string[]) => signModeOf(parseArgs(argv, SIGNER_FLAGS), {});

  it("is its own signing mode, exclusive with a keystore, a device and --print", () => {
    expect(mode("--safe-batch", "b.json")).toEqual({ kind: "safe-batch", file: "b.json", safe: null, force: false });
    expect(mode("--safe-batch", "b.json", "--safe", OTHER_SAFE, "--force")).toEqual({ kind: "safe-batch", file: "b.json", safe: OTHER_SAFE, force: true });
    expect(mode("--safe-batch", "b.json", "--dry-run")).toMatchObject({ kind: "safe-batch", dryRun: true });
    expect(() => mode("--safe-batch", "b.json", "--keystore", "k.json")).toThrow(/--safe-batch and --keystore are exclusive/);
    expect(() => mode("--safe-batch", "b.json", "--hardware", "ledger")).toThrow(/--safe-batch and --hardware are exclusive/);
    expect(() => mode("--safe-batch", "b.json", "--print")).toThrow(/--safe-batch and --print are exclusive/);
    expect(() => mode("--safe-batch", "b.json", "--password-file", "p")).toThrow(/no key is unlocked/);
    expect(() => mode("--safe", OTHER_SAFE)).toThrow(/--safe needs --safe-batch/);
    expect(() => mode("--force")).toThrow(/--force needs --safe-batch/);
  });

  it("a keystore named by the environment is never used in this mode", () => {
    expect(signModeOf(parseArgs(["--safe-batch", "b.json"], SIGNER_FLAGS), { GULLYCORE_KEYSTORE: "/nowhere/key.json" })).toMatchObject({ kind: "safe-batch" });
  });
});

describe("--safe-batch: commands write the file instead of sending", () => {
  it("vault create: one call from the chain's governance Safe, the creation fee as value, nothing sent, no key asked for", async () => {
    stockVaults();
    const ks = throwawayKeystore();
    /* A keystore in the environment must not be opened: there is no password, so opening it would fail. */
    process.env["GULLYCORE_KEYSTORE"] = ks.file;
    try {
      const file = fresh();
      const r = await capture(() => runVaultCreate(["--pool", ORACLE_POOL_ID, ...chainApi(), "--safe-batch", file, "--json"]));
      expect(r.code).toBe(0);
      const doc = JSON.parse(r.stdout);
      expect(doc.schema).toBe(JSON_SCHEMA);
      expect(doc.tx.from).toBe(SAFE);
      expect(doc.result.sent).toEqual([]);
      expect(doc.result.safeBatch).toEqual({ file, chainId: 485590, safe: SAFE, transactions: 1 });
      const batch = read(file);
      expectTxBuilderShape(batch, 485590, SAFE, 1);
      expect(batch.meta.name).toBe("gullycore vault create");
      expect(batch.transactions[0]).toMatchObject({ to: FACTORY, value: (10n ** 15n).toString(), data: doc.tx.data });
      expect(decodeFunctionData({ abi: VAULT_FACTORY_ABI, data: batch.transactions[0].data }).functionName).toBe("createVault");
      expectRoundTrip(file, 485590, SAFE, batch.transactions);
      /* Simulated from the Safe before the file was written. */
      expect(rpc.calls.some((c) => c.to === FACTORY.toLowerCase() && c.data === doc.tx.data)).toBe(true);
      expect(r.stderr).toContain("Safe batch written");
      expect(r.stderr).toContain("Transaction Builder");
      expect(r.stderr).toContain("Nothing was signed and nothing was sent.");
      expect(r.stderr).not.toMatch(/password/i);
      expect(rpc.sent).toHaveLength(0);
    } finally {
      rmSync(ks.dir, { recursive: true, force: true });
    }
  });

  it("vault deposit: approvals then the deposit, in order, in one file, from the Safe named with --safe", async () => {
    stockVaults({ supply: 0n });
    stockChain(rpc, { allowance: 0n });
    const file = fresh();
    const r = await capture(() => runVaultDeposit([VAULT, "--amount0", "1", "--amount1", "4", ...chain(), "--safe-batch", file, "--safe", OTHER_SAFE.toLowerCase()]));
    expect(r.code).toBe(0);
    const batch = read(file);
    expectTxBuilderShape(batch, 485590, OTHER_SAFE, 3);
    expect(batch.transactions.map((t: { to: string }) => t.to)).toEqual([getAddress(TOKEN_A), getAddress(TOKEN_B), VAULT]);
    expect(decodeFunctionData({ abi: erc20Abi, data: batch.transactions[0].data })).toMatchObject({ functionName: "approve", args: [VAULT, ETH] });
    expect(decodeFunctionData({ abi: erc20Abi, data: batch.transactions[1].data })).toMatchObject({ functionName: "approve", args: [VAULT, 4n * ETH] });
    expect(decodeFunctionData({ abi: MANAGED_VAULT_ABI, data: batch.transactions[2].data }).functionName).toBe("depositInitial");
    expectRoundTrip(file, 485590, OTHER_SAFE, batch.transactions);
    expect(r.stdout).toContain("the batch runs it right after that step, in the same Safe transaction");
    expect(r.stdout).toContain("The batch runs these steps in order in one Safe transaction");
    expect(r.stdout).toMatch(/Safe\s+0x5afE3855358E112B5647B952709E6165e1c1eEEe/);
    expect(r.stdout).toContain("open the Safe app > Apps > Transaction Builder, load this file, check every line, then sign.");
    expect(r.stdout).not.toContain("cast send");
    expect(rpc.sent).toHaveLength(0);
  });

  it("split: the createSplit call for the Safe", async () => {
    const factory = BOOK.splitFactory as Address;
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "splitFeeWei", 10n ** 15n);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "pendingSplitFee", [0n, 0n]);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "maxSplitFeeWei", 10n ** 17n);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "protocolShareBps", 100);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "pendingProtocolShare", [0, 0n]);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "maxProtocolShareBps", 500);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "noticeSeconds", 604_800n);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "protocolFeeRecipient", SAFE);
    rpc.on(factory, GULLYCORE_SPLIT_FACTORY_ABI, "protocolFeesOwed", 0n);
    const file = fresh();
    const r = await capture(() => runSplit(["--name", "Team", "--payees", `${SENDER}:60,${OTHER_SAFE}:40`, ...chain(), "--safe-batch", file, "--json"]));
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.result.safeBatch).toMatchObject({ file, safe: SAFE, transactions: 1 });
    expect(doc.result.sent).toEqual([]);
    const batch = read(file);
    expectTxBuilderShape(batch, 485590, SAFE, 1);
    expect(batch.transactions[0].to).toBe(factory);
    expect(decodeFunctionData({ abi: GULLYCORE_SPLIT_FACTORY_ABI, data: batch.transactions[0].data }).functionName).toBe("createSplit");
    expectRoundTrip(file, 485590, SAFE, batch.transactions);
    expect(rpc.sent).toHaveLength(0);
  });

  describe("site edit (owner only)", () => {
    const padFactory = BOOK.launchpadV2.padFactory as Address;
    const kit = BOOK.launchpadV2.launchpadKitV2 as Address;
    const tenant = { integrator: SAFE, integratorBps: 0, integratorLaunchFeeWei: 0n, allowedPresets: 31, allowedBinShapes: 7, restrictQuotes: false, active: true, maxTaxBps: 0, taxIntegratorBps: 0, gullyTerms: false };
    const stockPad = (owner: Address): void => {
      stockZeros(kit, LAUNCHPAD_KIT_V2_ABI);
      rpc.on(kit, LAUNCHPAD_KIT_V2_ABI, "CLOCK_MODE", "mode=timestamp");
      for (const abi of [LAUNCH_GUARD_HOOK_ABI, GULLYCORE_LP_LOCKER_ABI, LAUNCH_TOKEN_FACTORY_ABI]) stockZeros(PART, abi);
      rpc.on(padFactory, GULLYCORE_PAD_FACTORY_ABI, "KIT", kit);
      rpc.on(PAD, GULLYCORE_PAD_ABI, "owner", owner);
      rpc.on(PAD, GULLYCORE_PAD_ABI, "pendingOwner", "0x0000000000000000000000000000000000000000");
      rpc.on(PAD, GULLYCORE_PAD_ABI, "name", "Old name");
      rpc.on(PAD, GULLYCORE_PAD_ABI, "metadataURI", "");
      rpc.on(PAD, GULLYCORE_PAD_ABI, "tenantConfig", tenant);
    };

    it("the Safe that owns the site gets its setMetadata call as a batch", async () => {
      stockPad(SAFE);
      const file = fresh();
      const r = await capture(() => runSite(["edit", PAD, "--name", "New name", ...chain(), "--safe-batch", file, "--json"]));
      expect(r.code).toBe(0);
      const doc = JSON.parse(r.stdout);
      expect(doc.mode).toBe("safe-batch");
      expect(doc.result.sent).toEqual([]);
      expect(doc.result.safeBatch).toMatchObject({ file, chainId: 485590, safe: SAFE });
      const batch = read(file);
      expectTxBuilderShape(batch, 485590, SAFE, doc.txs.length);
      expect(batch.meta.name).toBe("gullycore site edit");
      const calls = batch.transactions.map((t: { to: string; data: Hex }) => ({ to: t.to, fn: decodeFunctionData({ abi: GULLYCORE_PAD_ABI, data: t.data }).functionName }));
      expect(calls.every((c: { to: string }) => c.to === PAD)).toBe(true);
      expect(calls.map((c: { fn: string }) => c.fn)).toContain("setMetadata");
      expectRoundTrip(file, 485590, SAFE, batch.transactions);
      expect(rpc.sent).toHaveLength(0);
    });

    it("a Safe that does not own the site is refused, and no file is written", async () => {
      stockPad(SENDER);
      const file = fresh();
      await expect(capture(() => runSite(["edit", PAD, "--name", "New name", ...chain(), "--safe-batch", file]))).rejects.toThrow(/only the site owner/);
      expect(existsSync(file)).toBe(false);
    });
  });
});

describe("--safe-batch: refusals", () => {
  const create = (file: string, ...more: string[]): string[] => ["--pool", ORACLE_POOL_ID, ...chainApi(), "--safe-batch", file, ...more];

  it("an existing file is kept unless --force", async () => {
    stockVaults();
    const file = fresh();
    writeFileSync(file, "mine");
    await expect(capture(() => runVaultCreate(create(file)))).rejects.toMatchObject({ exitCode: EXIT.REFUSED, message: expect.stringMatching(/already exists/), hint: expect.stringMatching(/--force/) });
    expect(readFileSync(file, "utf8")).toBe("mine");
    const r = await capture(() => runVaultCreate(create(file, "--force")));
    expect(r.code).toBe(0);
    expectTxBuilderShape(read(file), 485590, SAFE, 1);
  });

  it("--safe-batch with --keystore, or with a --from that is not the Safe, is a usage error", async () => {
    stockVaults();
    const file = fresh();
    await expect(capture(() => runVaultCreate(create(file, "--keystore", "k.json")))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    await expect(capture(() => runVaultCreate(create(file, "--from", SENDER)))).rejects.toMatchObject({ exitCode: EXIT.USAGE, message: expect.stringMatching(/is not the Safe/) });
    await expect(capture(() => runVaultCreate(create(file, "--safe", "0x1234")))).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    /* The Safe itself as --from is the same thing said twice. */
    expect((await capture(() => runVaultCreate(create(file, "--from", SAFE)))).code).toBe(0);
    expect(rpc.sent).toHaveLength(0);
  });

  it("a step that would revert exits 4 and writes no file", async () => {
    stockVaults();
    rpc.revert(FACTORY, VAULT_FACTORY_ABI, "createVault");
    const file = fresh();
    const r = await capture(() => runVaultCreate(create(file, "--json")));
    expect(r.code).toBe(EXIT.SIMULATION);
    expect(existsSync(file)).toBe(false);
    expect(JSON.parse(r.stdout).result.safeBatch).toBeUndefined();
    expect(rpc.sent).toHaveLength(0);
  });

  it("--dry-run with --safe-batch simulates from the Safe and writes nothing", async () => {
    stockVaults();
    const file = fresh();
    const r = await capture(() => runVaultCreate(create(file, "--dry-run", "--json")));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).tx.from).toBe(SAFE);
    expect(existsSync(file)).toBe(false);
  });

  it("a call that cannot be walked back is never written into a batch", () => {
    const renounce = encodeFunctionData({ abi: parseAbi(["function renounceOwnership()"]), functionName: "renounceOwnership" });
    const tx = { chainId: 485590, from: SAFE, to: VAULT, data: renounce, value: 0n };
    expect(() => assertSafeBatchAllowed([{ label: "give up ownership", tx }])).toThrowError(expect.objectContaining({ exitCode: EXIT.REFUSED, message: expect.stringMatching(/give up ownership calls renounceOwnership\(\)/) }));
    expect(() => assertSafeBatchAllowed([{ label: "approve", tx: { ...tx, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [VAULT, 1n] }) } }])).not.toThrow();
  });
});
