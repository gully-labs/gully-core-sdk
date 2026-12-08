import { rmSync } from "node:fs";

import { encodeCLPoolParameters, poolKeyToId, type PoolKey } from "@gullylabs/core-sdk";
import { MANAGED_VAULT_ABI, ORACLE_HOOK_ABI, ORACLE_KIND, VAULT_FACTORY_ABI, defaultVaultConfig } from "@gullylabs/core-sdk/vaults";
import { decodeFunctionData, type Address, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { commandTree } from "../src/commands/completion.js";
import {
  VAULT_NOT_AUDITED,
  VAULT_SPECS,
  rebalanceWords,
  runVault,
  runVaultCreate,
  runVaultDeposit,
  runVaultHarvest,
  runVaultInfo,
  runVaultList,
  runVaultPools,
  runVaultRebalance,
  runVaultWithdraw,
  strategyFromFlags,
} from "../src/commands/vault.js";
import { EXIT } from "../src/util/log.js";
import { BOOK, KEY, POOL_ID, SENDER, TOKEN_A, TOKEN_B, apiPool, stockChain, throwawayKeystore } from "./helpers/fixture.js";
import { capture, startMock, type Rpc } from "./helpers/mockChain.js";

const FACTORY = BOOK.vaultFactory as Address;
const ORACLE_HOOK = BOOK.oracleHook as Address;
const VAULT: Address = "0x3000000000000000000000000000000000000003";
const CURATOR: Address = "0x4000000000000000000000000000000000000004";

/** The fixture pair on a pool born on the oracle hook: the pool a vault can be made on. */
const ORACLE_KEY: PoolKey = { ...KEY, hooks: ORACLE_HOOK, parameters: encodeCLPoolParameters(0, 60) };
const ORACLE_POOL_ID: Hex = poolKeyToId(ORACLE_KEY);
const CONFIG = defaultVaultConfig(60, 500);
const ETH = 10n ** 18n;

let rpc: Rpc;
const chain = (): string[] => ["--chain", "485590", "--rpc", rpc.url];
const chainApi = (): string[] => [...chain(), "--api", rpc.url];
const parse = (s: string): any => JSON.parse(s);
const oraclePoolOnApi = (): Record<string, unknown> => ({ ...apiPool(ORACLE_KEY, ORACLE_POOL_ID), hook: { address: ORACLE_HOOK.toLowerCase() } });

function stockFactory(feeWei = 10n ** 15n): void {
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "vaultCount", 1n);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "vaults", [VAULT]);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "feeWei", feeWei);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "performanceFeeBps", 1000);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "pendingFee", [0n, 0n]);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "pendingPerformanceFee", [0, 0n]);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "maxPerformanceFeeBps", 2000);
  rpc.on(FACTORY, VAULT_FACTORY_ABI, "predictVault", VAULT);
  rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "kind", ORACLE_KIND);
  rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "ORACLE_MIN_WINDOW_SECONDS", 600);
  rpc.api(`/v1/chains/485590/pools/${ORACLE_POOL_ID}`, oraclePoolOnApi());
}

function stockVault(opts: { supply?: bigint; total0?: bigint; total1?: bigint; held?: bigint; twapTick?: number } = {}): void {
  const supply = opts.supply ?? 100n * ETH;
  rpc.on(VAULT, MANAGED_VAULT_ABI, "poolKey", ORACLE_KEY);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "oraclePoolKey", ORACLE_KEY);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "config", CONFIG);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "curator", CURATOR);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "performanceFeeBps", 1000);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "totalSupply", supply);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "totalAmounts", [opts.total0 ?? 50n * ETH, opts.total1 ?? 200n * ETH]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "base", [-960, 1020]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "limit", [1020, 2040]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "positionLiquidity", [10n ** 20n, 10n ** 19n]);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "lastRebalanceAt", 1_731_000_000n);
  rpc.on(VAULT, MANAGED_VAULT_ABI, "balanceOf", opts.held ?? 10n * ETH);
  rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "consult", [opts.twapTick ?? 0, 60]);
}

beforeEach(async () => {
  rpc = await startMock();
  stockChain(rpc);
  stockFactory();
  stockVault();
});
afterEach(async () => {
  delete process.env["GULLYCORE_KEYSTORE_PASSWORD"];
  await rpc.stop();
});

describe("gullycore vault: where it runs", () => {
  it("a chain whose record has no vault factory says so, for a read and for a write", async () => {
    const none = ["--deployment", JSON.stringify({ vaultFactory: null })];
    for (const run of [() => runVaultList([...chain(), ...none]), () => runVaultPools([...chainApi(), ...none]), () => runVaultCreate([...chainApi(), ...none, "--pool", POOL_ID, "--dry-run", "--from", SENDER])]) {
      await expect(capture(run)).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT, message: expect.stringMatching(/^No vault factory on this chain yet/) });
    }
    expect(rpc.sent).toHaveLength(0);
    expect(rpc.calls).toHaveLength(0);
  });

  it("a chain Gully Core has not reached refuses before any read", async () => {
    await expect(capture(() => runVaultList(["--chain", "999", "--rpc", rpc.url]))).rejects.toMatchObject({ exitCode: EXIT.NO_DEPLOYMENT });
  });

  it("every subcommand has help, a completion entry and a route; an unknown one is a usage error", async () => {
    expect(VAULT_SPECS.map((s) => s.name)).toEqual(["vault list", "vault info", "vault pools", "vault create", "vault deposit", "vault withdraw", "vault harvest", "vault rebalance"]);
    expect(Object.keys(commandTree()["vault"]?.subs ?? {})).toEqual(["list", "info", "pools", "create", "deposit", "withdraw", "harvest", "rebalance"]);
    for (const s of VAULT_SPECS) {
      const sub = s.name.split(" ")[1] as string;
      const r = await capture(() => runVault([sub, "--help"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`gullycore ${s.name}`);
    }
    await expect(capture(() => runVault(["burn"]))).rejects.toThrow(/unknown vault command/);
  });
});

describe("gullycore vault list / info / pools", () => {
  it("list --json: the factory's vaults with their state", async () => {
    const r = await capture(() => runVaultList([...chain(), "--json"]));
    expect(r.code).toBe(0);
    const doc = parse(r.stdout);
    expect(doc.result.factory).toBe(FACTORY);
    expect(doc.result.total).toBe(1);
    expect(doc.result.vaults[0]).toMatchObject({ address: VAULT, poolId: ORACLE_POOL_ID, curator: CURATOR, totalSupply: (100n * ETH).toString(), canRebalance: { ok: true } });
  });

  it("list with no vaults points at vault pools", async () => {
    rpc.on(FACTORY, VAULT_FACTORY_ABI, "vaultCount", 0n);
    const r = await capture(() => runVaultList(chain()));
    expect(r.stdout).toContain("0 vaults");
    expect(r.stdout).toContain("gullycore vault pools");
  });

  it("info: totals, the fixed settings in words, and an account's pro rata share", async () => {
    const r = await capture(() => runVaultInfo([VAULT, ...chain(), "--account", SENDER]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AAA/BBB vault");
    expect(r.stdout).toContain("Settings (fixed)");
    expect(r.stdout).toMatch(/Curator fee\s+5% of what the vault earns/);
    expect(r.stdout).toMatch(/Worth\s+5 AAA and 20 BBB/);
    const j = parse((await capture(() => runVaultInfo([VAULT, ...chain(), "--account", SENDER, "--json"]))).stdout);
    expect(j.result.account).toMatchObject({ address: SENDER, shares: (10n * ETH).toString(), amount0: (5n * ETH).toString(), amount1: (20n * ETH).toString() });
    expect(j.result.config).toEqual(CONFIG);
  });

  it("info: a vault that cannot rebalance says why in plain words", async () => {
    rpc.revert(VAULT, MANAGED_VAULT_ABI, "rebalance");
    const r = await capture(() => runVaultInfo([VAULT, ...chain()]));
    expect(r.stdout).toMatch(/Can rebalance\s+no: /);
    expect(rebalanceWords("cooldown")).toMatch(/waiting time/);
    expect(rebalanceWords("no drift")).toMatch(/has not moved far enough/);
  });

  it("info: an address that is not a vault is explained, not a stack trace", async () => {
    rpc.revert(VAULT, MANAGED_VAULT_ABI, "poolKey");
    await expect(capture(() => runVaultInfo([VAULT, ...chain()]))).rejects.toThrow(/does not answer as a Gully Core vault/);
  });

  it("pools: only CL pools with the price oracle hook, with the creation fee", async () => {
    rpc.api("/v1/chains/485590/pools", { items: [apiPool(), oraclePoolOnApi()] });
    const r = await capture(() => runVaultPools([...chainApi(), "--json"]));
    const doc = parse(r.stdout);
    expect(doc.result.pools).toHaveLength(2);
    expect(doc.result.pools[0]).toMatchObject({ poolId: POOL_ID, oracles: [{ poolId: ORACLE_POOL_ID, self: false, minWindow: 600 }] });
    expect(doc.result.pools[1]).toMatchObject({ poolId: ORACLE_POOL_ID, tickSpacing: 60, symbols: ["AAA", "BBB"], oracles: [{ poolId: ORACLE_POOL_ID, self: true, minWindow: 600 }] });
    expect(doc.result.creationFeeWei).toBe((10n ** 15n).toString());
    const text = await capture(() => runVaultPools(chainApi()));
    expect(text.stdout).toContain("2 pools on");
    expect(text.stdout).toContain("has its own price oracle");
    expect(text.stdout).toContain(`reads the oracle of ${ORACLE_POOL_ID.slice(0, 12)}`);
    expect(text.stdout).toContain("Creation fee now: 0.001 ETH");
  });

  it("pools: with no oracle pool for a pair, or no oracle hook at all, it says so plainly", async () => {
    rpc.api("/v1/chains/485590/pools", { items: [apiPool()] });
    const none = await capture(() => runVaultPools(chainApi()));
    expect(none.stdout).toContain("0 pools on");
    expect(none.stdout).toContain("No CL pool with the price oracle hook yet");
    rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "kind", `0x${"00".repeat(32)}`);
    const noHook = await capture(() => runVaultPools(chainApi()));
    expect(noHook.stdout).toContain("names no price oracle hook");
  });
});

describe("gullycore vault create", () => {
  const create = (...more: string[]): string[] => ["--pool", ORACLE_POOL_ID, ...chainApi(), "--dry-run", "--from", SENDER, ...more];

  it("dry run: the fee from the factory, the fixed settings, both notices, simulated, nothing sent", async () => {
    const r = await capture(() => runVaultCreate(create("--salt", `0x${"ab".repeat(32)}`)));
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Creation fee\s+0\.001 ETH/);
    expect(r.stdout).toMatch(/Vault address\s+0x3000000000000000000000000000000000000003/);
    expect(r.stdout).toMatch(/Main range\s+1020 ticks \(about 10\.\d%\) each side/);
    expect(r.stdout).toContain("cannot be changed afterwards");
    expect(r.stdout.split(VAULT_NOT_AUDITED)).toHaveLength(2);
    expect(r.stdout).toContain("Simulated createVault");
    expect(rpc.sent).toHaveLength(0);
  });

  it("--json: the exact call, with the SDK defaults for the pool's tick spacing", async () => {
    const doc = parse((await capture(() => runVaultCreate(create("--json")))).stdout);
    expect(doc.tx.to).toBe(FACTORY);
    expect(doc.tx.value).toBe((10n ** 15n).toString());
    expect(doc.result.config).toEqual(defaultVaultConfig(60, 0));
    expect(doc.result).toMatchObject({ frozen: true, notice: VAULT_NOT_AUDITED, poolId: ORACLE_POOL_ID, predictedVault: VAULT });
    const call = decodeFunctionData({ abi: VAULT_FACTORY_ABI, data: doc.tx.data });
    expect(call.functionName).toBe("createVault");
  });

  it("strategy flags override the defaults, and a width given alone moves what defaults from it", async () => {
    const doc = parse((await capture(() => runVaultCreate(create("--base-width", "2040", "--cooldown", "7200", "--twap-window", "900", "--curator-fee", "500", "--json")))).stdout);
    expect(doc.result.config).toEqual({ baseHalfWidth: 2040, limitWidth: 2040, maxDeviation: 100, rebalanceThreshold: 1020, twapWindow: 900, cooldown: 7200, curatorFeeBps: 500 });
    expect(strategyFromFlags(() => undefined, 60, 3600).twapWindow).toBe(3600);
  });

  it("refuses what the contract would refuse, naming the flag, before any simulation", async () => {
    await expect(capture(() => runVaultCreate(create("--curator-fee", "2500")))).rejects.toThrow(/--curator-fee: curatorFeeBps must be from 0 to 2000/);
    await expect(capture(() => runVaultCreate(create("--base-width", "1000")))).rejects.toThrow(/--base-width: .*multiple of the tick spacing 60/);
    await expect(capture(() => runVaultCreate(create("--twap-window", "60")))).rejects.toThrow(/--twap-window/);
    await expect(capture(() => runVaultCreate(create("--cooldown", "30")))).rejects.toThrow(/--cooldown/);
    await expect(capture(() => runVaultCreate(create("--max-deviation", "900")))).rejects.toThrow(/--max-deviation/);
    await expect(capture(() => runVaultCreate(create("--curator-fee", "100", "--curator-fee-bps", "200")))).rejects.toThrow(/disagree/);
    await expect(capture(() => runVaultCreate(create("--salt", "0x12")))).rejects.toThrow(/--salt/);
    expect(rpc.calls.filter((c) => c.to === FACTORY.toLowerCase() && c.data.startsWith("0x") && c.data.length > 1000)).toHaveLength(0);
  });

  it("a pool with no price oracle cannot host a vault, and the refusal says where to look", async () => {
    await expect(capture(() => runVaultCreate(["--pool", POOL_ID, ...chainApi(), "--dry-run", "--from", SENDER]))).rejects.toMatchObject({ message: expect.stringMatching(/cannot host a vault/), hint: expect.stringMatching(/gullycore vault pools/) });
    rpc.on(ORACLE_HOOK, ORACLE_HOOK_ABI, "kind", `0x${"11".repeat(32)}`);
    await expect(capture(() => runVaultCreate(create()))).rejects.toThrow(/is not Gully Core's price oracle/);
  });

  it("an announced fee increase is covered, and the review says the rest comes back", async () => {
    rpc.on(FACTORY, VAULT_FACTORY_ABI, "pendingFee", [2n * 10n ** 15n, 1_900_000_000n]);
    const r = await capture(() => runVaultCreate(create()));
    expect(r.stdout).toContain("an increase is announced");
    const doc = parse((await capture(() => runVaultCreate(create("--json")))).stdout);
    expect(doc.tx.value).toBe((2n * 10n ** 15n).toString());
  });

  it("a create that would revert exits 4 and sends nothing", async () => {
    rpc.revert(FACTORY, VAULT_FACTORY_ABI, "createVault");
    const r = await capture(() => runVaultCreate(create()));
    expect(r.code).toBe(EXIT.SIMULATION);
    expect(r.stdout).toContain("would revert");
    expect(rpc.sent).toHaveLength(0);
  });

  it("the default is --print: the unsigned transaction, nothing signed", async () => {
    const r = await capture(() => runVaultCreate(["--pool", ORACLE_POOL_ID, ...chainApi(), "--from", SENDER]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("1. createVault");
    expect(rpc.sent).toHaveLength(0);
  });
});

describe("gullycore vault deposit / withdraw", () => {
  const dry = ["--dry-run", "--from", SENDER];

  it("the first deposit: exact approvals to the vault, depositInitial, the notice once", async () => {
    stockVault({ supply: 0n, total0: 0n, total1: 0n });
    stockChain(rpc, { allowance: 0n });
    const r = await capture(() => runVaultDeposit([VAULT, "--amount0", "1", "--amount1", "4", ...chain(), ...dry, "--json"]));
    expect(r.code).toBe(0);
    const doc = parse(r.stdout);
    expect(doc.txs).toHaveLength(3);
    expect(doc.txs.slice(0, 2).map((t: { to: string }) => t.to)).toEqual([TOKEN_A, TOKEN_B]);
    expect(decodeFunctionData({ abi: MANAGED_VAULT_ABI, data: doc.txs[2].data }).functionName).toBe("depositInitial");
    expect(doc.result).toMatchObject({ initial: true, notice: VAULT_NOT_AUDITED });
    const text = await capture(() => runVaultDeposit([VAULT, "--amount0", "1", "--amount1", "4", ...chain(), ...dry]));
    expect(text.stdout.split(VAULT_NOT_AUDITED)).toHaveLength(2);
    expect(text.stdout).toContain("sets the share price");
    expect(rpc.sent).toHaveLength(0);
  });

  it("a first deposit while the live price is far from its average is refused before any approval", async () => {
    stockVault({ supply: 0n, total0: 0n, total1: 0n, twapTick: 700 });
    stockChain(rpc, { allowance: 0n });
    await expect(capture(() => runVaultDeposit([VAULT, "--amount0", "1", "--amount1", "4", ...chain(), ...dry]))).rejects.toMatchObject({
      exitCode: EXIT.SIMULATION,
      message: expect.stringMatching(/cannot be placed now: the live price is 700 ticks .* from its average/),
      hint: expect.stringMatching(/nothing was sent/),
    });
    expect(rpc.sent).toHaveLength(0);
  });

  it("a later deposit: shares at the vault's ratio, max-in guards from the slippage", async () => {
    const doc = parse((await capture(() => runVaultDeposit([VAULT, "--amount0", "5", "--amount1", "20", ...chain(), ...dry, "--slippage", "1", "--json"]))).stdout);
    expect(doc.result.shares).toBe((10n * ETH).toString());
    const call = decodeFunctionData({ abi: MANAGED_VAULT_ABI, data: doc.txs[doc.txs.length - 1].data });
    expect(call.functionName).toBe("deposit");
    expect(call.args?.slice(0, 3)).toEqual([10n * ETH, (5n * ETH * 101n) / 100n, (20n * ETH * 101n) / 100n]);
    await expect(capture(() => runVaultDeposit([VAULT, ...chain(), ...dry]))).rejects.toThrow(/say how much/);
  });

  it("withdraw --all: pro rata amounts with min-out guards", async () => {
    const doc = parse((await capture(() => runVaultWithdraw([VAULT, "--all", ...chain(), ...dry, "--slippage", "1", "--json"]))).stdout);
    expect(doc.result).toMatchObject({ shares: (10n * ETH).toString(), expected0: (5n * ETH).toString(), expected1: (20n * ETH).toString(), min0: ((5n * ETH * 99n) / 100n).toString(), min1: ((20n * ETH * 99n) / 100n).toString(), recipient: SENDER });
    const call = decodeFunctionData({ abi: MANAGED_VAULT_ABI, data: doc.tx.data });
    expect(call.functionName).toBe("withdraw");
    expect(call.args?.[3]).toBe(SENDER);
    const text = await capture(() => runVaultWithdraw([VAULT, "--percent", "50", ...chain(), ...dry]));
    expect(text.stdout).toMatch(/Receive AAA\s+about 2\.5, at least/);
    expect(text.stdout).toContain("Simulated withdraw");
    expect(text.stdout).not.toContain(VAULT_NOT_AUDITED);
  });

  it("withdraw: one way of saying how much, never more than is held, never from nothing", async () => {
    await expect(capture(() => runVaultWithdraw([VAULT, ...chain(), ...dry]))).rejects.toThrow(/exactly one of/);
    await expect(capture(() => runVaultWithdraw([VAULT, "--all", "--percent", "10", ...chain(), ...dry]))).rejects.toThrow(/exactly one of/);
    await expect(capture(() => runVaultWithdraw([VAULT, "--shares", (11n * ETH).toString(), ...chain(), ...dry]))).rejects.toThrow(/more than/);
    await expect(capture(() => runVaultWithdraw([VAULT, "--shares", "1.5", ...chain(), ...dry]))).rejects.toThrow(/whole number/);
    await expect(capture(() => runVaultWithdraw([VAULT, "--all", "--recipient", "nope", ...chain(), ...dry]))).rejects.toThrow(/--recipient/);
    stockVault({ held: 0n });
    await expect(capture(() => runVaultWithdraw([VAULT, "--all", ...chain(), ...dry]))).rejects.toThrow(/holds no shares/);
    expect(rpc.sent).toHaveLength(0);
  });

  it("with a keystore and --yes: deposit then withdraw are signed and sent, one transaction each", async () => {
    const ks = throwawayKeystore();
    try {
      process.env["GULLYCORE_KEYSTORE_PASSWORD"] = ks.password;
      const d = await capture(() => runVaultDeposit([VAULT, "--amount0", "5", "--amount1", "20", ...chain(), "--keystore", ks.file, "--yes", "--json"]));
      expect(d.code).toBe(0);
      expect(rpc.sent).toHaveLength(1);
      const w = await capture(() => runVaultWithdraw([VAULT, "--all", ...chain(), "--keystore", ks.file, "--yes", "--json"]));
      expect(w.code).toBe(0);
      expect(rpc.sent).toHaveLength(2);
      expect(parse(w.stdout).result.sent).toHaveLength(1);
    } finally {
      rmSync(ks.dir, { recursive: true, force: true });
    }
  });
});

describe("gullycore vault harvest / rebalance", () => {
  const dry = ["--dry-run", "--from", SENDER];

  it("harvest: the review names both fees, the call is harvest(), nothing sent on a dry run", async () => {
    const r = await capture(() => runVaultHarvest([VAULT, ...chain(), ...dry]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("the protocol's 10% and the curator's 5%");
    expect(r.stdout).toContain("Simulated harvest");
    const doc = parse((await capture(() => runVaultHarvest([VAULT, ...chain(), ...dry, "--json"]))).stdout);
    expect(decodeFunctionData({ abi: MANAGED_VAULT_ABI, data: doc.tx.data }).functionName).toBe("harvest");
    expect(rpc.sent).toHaveLength(0);
  });

  it("harvest with nothing to harvest exits 4", async () => {
    rpc.revert(VAULT, MANAGED_VAULT_ABI, "harvest");
    const r = await capture(() => runVaultHarvest([VAULT, ...chain(), ...dry]));
    expect(r.code).toBe(EXIT.SIMULATION);
    expect(r.stdout).toContain("would revert");
  });

  it("rebalance: sent when the vault's rules allow", async () => {
    const ks = throwawayKeystore();
    try {
      process.env["GULLYCORE_KEYSTORE_PASSWORD"] = ks.password;
      const r = await capture(() => runVaultRebalance([VAULT, ...chain(), "--keystore", ks.file, "--yes", "--json"]));
      expect(r.code).toBe(0);
      expect(rpc.sent).toHaveLength(1);
      expect(decodeFunctionData({ abi: MANAGED_VAULT_ABI, data: parse(r.stdout).tx.data }).functionName).toBe("rebalance");
    } finally {
      rmSync(ks.dir, { recursive: true, force: true });
    }
  });

  it("rebalance: refused by the vault's rules is exit 4 with the reason, and no key is touched", async () => {
    rpc.revert(VAULT, MANAGED_VAULT_ABI, "rebalance");
    const r = await capture(() => runVaultRebalance([VAULT, ...chain(), ...dry]));
    expect(r.code).toBe(EXIT.SIMULATION);
    expect(r.stdout).toContain("cannot rebalance now");
    expect(r.stdout).toContain("Nothing was sent");
    const doc = parse((await capture(() => runVaultRebalance([VAULT, ...chain(), ...dry, "--json"]))).stdout);
    expect(doc.result).toMatchObject({ ok: false, canRebalance: { ok: false } });
    expect(rpc.sent).toHaveLength(0);
  });

  it("neither accepts something that is not a vault address", async () => {
    await expect(capture(() => runVaultHarvest(["0x12", ...chain(), ...dry]))).rejects.toThrow(/must be a vault address/);
    await expect(capture(() => runVaultRebalance([...chain(), ...dry]))).rejects.toThrow(/must be a vault address/);
  });
});
