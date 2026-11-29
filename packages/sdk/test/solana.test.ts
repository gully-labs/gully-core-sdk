// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ACCOUNT_DISCRIMINATORS,
  ACCOUNT_SIZES,
  GULLYCORE_SOLANA_DEPLOYMENTS,
  GullyCoreSolanaRouterClient,
  base58Decode,
  base58Encode,
  base64Decode,
  cpOutForExactIn,
  createSolanaRpc,
  SOLANA_LAUNCH_LIMITS,
  SOLANA_LAUNCH_TYPES,
  decodeClaimBitmap,
  decodeDistributor,
  decodeFeeSettings,
  decodeKitSettings,
  decodeLaunch,
  decodeLaunchpad,
  decodeLock,
  decodePoolState,
  decodeSplit,
  getSolanaLaunchType,
  isLockUnlocked,
  listLaunchpads,
  listLocks,
  readKitSettings,
  solanaLaunchTypeName,
  explorerAddressUrl,
  getDeployment,
  isSolanaAddress,
  listLaunches,
  readChainFeeTerms,
  requireDeployment,
} from "../src/solana/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const fx = (f: string) => base64Decode(readFileSync(join(root, "test/fixtures/solana", f), "utf8").trim());
const REC = JSON.parse(readFileSync(join(root, "records/gully-core-solana-devnet.json"), "utf8"));
const FEE_SNAP = "KQ2FM6No/Ej8AW21HASnJ7YrTZDUPulzbJ0U3MdmOsDrDDmA4xkGY1acVqa5XaTSKgXL4Hz3bXjq9WB0f+DE1PIRFZdeEIVNlTe4CwAAAAAAABAnAAAAAAAAiBMAAAAAAACghgEAAAAAAECS0gAAAAAAIKEHAAAAAAA8AAAAAAAAAP8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

describe("Solana address book", () => {
  const d = GULLYCORE_SOLANA_DEPLOYMENTS.devnet;
  it("equals the public record field by field", () => {
    expect(d.programs).toEqual(Object.fromEntries(Object.entries(REC.programs as Record<string, { address: string }>).map(([k, v]) => [k, v.address])));
    expect(Object.keys(d.programs).sort()).toEqual(["airdrop", "cpSwap", "launch", "lock", "split"]);
    expect(d.kitSettings).toBe(REC.accounts.kitSettings);
    const { note: _n, ...gov } = REC.governance;
    expect(d.governance).toEqual(gov);
    expect(d.feeSettings).toBe(REC.accounts.feeSettings);
    expect(d.configs).toEqual(REC.accounts.configs);
    const { $comment: _c, ...fees } = REC.fees;
    expect(d.fees).toEqual(fees);
    expect(d.router.url).toBe(REC.router.devnet);
    expect(d.router.mainnetQuotes).toBe(REC.router.mainnetQuotes);
  });
  it("is devnet only: no mainnet lookup succeeds", () => {
    expect(getDeployment("devnet")?.kind).toBe("devnet");
    expect(getDeployment("mainnet-beta")).toBeUndefined();
    expect(() => requireDeployment("mainnet-beta")).toThrow(/devnet only/);
  });
  it("every address is base58 of 32 bytes", () => {
    for (const a of [...Object.values(d.programs), d.feeSettings, d.kitSettings, d.governance.multisig, ...Object.values(d.governance.vaults), ...Object.values(d.configs), d.wsol]) {
      expect(isSolanaAddress(a)).toBe(true);
      expect(base58Encode(base58Decode(a))).toBe(a);
    }
    expect(explorerAddressUrl("devnet", d.programs.cpSwap)).toBe(`https://explorer.solana.com/address/${d.programs.cpSwap}?cluster=devnet`);
  });
});

describe("account decoders", () => {
  it("discriminators are sha256('account:<Name>')[0..8]", () => {
    for (const [name, hex] of Object.entries(ACCOUNT_DISCRIMINATORS)) {
      expect(createHash("sha256").update(`account:${name}`).digest().subarray(0, 8).toString("hex")).toBe(hex);
    }
  });
  it("decodes a real devnet pool", () => {
    const data = fx("pool-eiJzWrayWnyCoLzvRn62jF13ZHFzGXWRWUqvBGCRk5g.b64");
    expect(data.length).toBe(ACCOUNT_SIZES.PoolState);
    const p = decodePoolState(data);
    expect(isSolanaAddress(p.token0Mint) && isSolanaAddress(p.token1Mint)).toBe(true);
    expect([p.token0Mint, p.token1Mint]).toContain(GULLYCORE_SOLANA_DEPLOYMENTS.devnet.wsol);
    expect(p.swapDisabled).toBe(false);
    expect([p.mint0Decimals, p.mint1Decimals].sort()).toEqual([6, 9]);
  });
  it("decodes a real devnet launch", () => {
    const data = fx("launch-4dTgxkaQZsReDPkrtGH7R36czMSrB8X8LoPKmFQ3Qhpv.b64");
    expect(data.length).toBe(ACCOUNT_SIZES.Launch);
    const l = decodeLaunch(data);
    expect(l.status).toBe("live");
    expect(l.pool).toBe("eiJzWrayWnyCoLzvRn62jF13ZHFzGXWRWUqvBGCRk5g");
    expect(l.taxBps).toBeLessThanOrEqual(500);
    expect(l.createdAt).toBeGreaterThan(1_700_000_000);
  });
  it("a launch opened before the parity upgrade reads as Standard on Gully terms", () => {
    const l = decodeLaunch(fx("launch-4dTgxkaQZsReDPkrtGH7R36czMSrB8X8LoPKmFQ3Qhpv.b64"));
    expect(l.recordVersion).toBe(0);
    expect(l.launchType).toBe(5);
    expect(l.launchpad).toBeNull();
    expect(l.airdropTokens).toBe(0n);
  });
  it("decodes a real hosted FairLaunch and a real AntiSniperAggressive launch (parity release, devnet)", () => {
    const hosted = decodeLaunch(fx("launch-9bGJW9TPQ9VBzWiBp1Ls3P1WALYewAt2WpxosfcxNzhR.b64"));
    expect(hosted.launchType).toBe(1);
    expect(solanaLaunchTypeName(hosted.launchType)).toBe("FairLaunch");
    expect(hosted.launchpad).toBe("DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy");
    expect([hosted.tenantFeeShareBps, hosted.tenantTaxShareBps]).toEqual([2000, 1500]);
    expect(hosted.ammConfig).toBe(REC.accounts.configs.builder);
    const sniper = decodeLaunch(fx("launch-5UAWrRqB3ayJpZJkPmispuBhPo7aN8Y8LgVaCLH3eaLx.b64"));
    expect(sniper.launchType).toBe(2);
    expect(sniper.launchpad).toBeNull();
    expect(sniper.ammConfig).toBe(REC.accounts.configs.kre8);
  });
  it("decodes the real kit settings: admin = the Squads vault, caps inside the program's hard caps", () => {
    const data = fx("kit-5bi3FtvtNaptU27UWqM1sXyZKZt3QtKUCnY7GAzU4xWv.b64");
    expect(data.length).toBe(ACCOUNT_SIZES.KitSettings);
    const k = decodeKitSettings(data);
    expect(k.admin).toBe(REC.governance.vaults.admin);
    expect(k.maxTenantFeeShareBps).toBeLessThanOrEqual(SOLANA_LAUNCH_LIMITS.hardCapTenantFeeShareBps);
    expect(k.maxTenantTaxShareBps).toBeLessThanOrEqual(SOLANA_LAUNCH_LIMITS.hardCapTenantTaxShareBps);
    expect(k.maxTenantLaunchFeeLamports).toBeLessThanOrEqual(SOLANA_LAUNCH_LIMITS.hardCapTenantLaunchFeeLamports);
    expect(k.pending).toBeNull();
  });
  it("decodes a real hosted launchpad: terms inside the caps, on the builder config", () => {
    const data = fx("launchpad-DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy.b64");
    expect(data.length).toBe(ACCOUNT_SIZES.Launchpad);
    const p = decodeLaunchpad(data);
    expect(p.ammConfig).toBe(REC.accounts.configs.builder);
    expect([p.feeShareBps, p.taxShareBps, p.maxTaxBps]).toEqual([2000, 1500, 300]);
    expect(p.allowedTypes).toEqual([1, 5]);
    expect(p.launchFeeLamports).toBe(1_000_000n);
    expect(p.active).toBe(true);
    expect(p.launches).toBe(1n);
  });
  it("decodes a real lock, airdrop and split", () => {
    const lock = decodeLock(fx("lock-2Qwe7GhJAKcBPpgennCKAJBG3eq731SwpT6UfFkn9FsK.b64"));
    expect(lock.kind).toBe("token");
    expect(lock.withdrawn).toBe(true);
    expect(lock.amount).toBe(1_000_000n);
    expect(lock.unlockAt).toBeGreaterThan(lock.createdAt);
    expect(isLockUnlocked(lock, lock.unlockAt - 1)).toBe(false);
    expect(isLockUnlocked(lock, lock.unlockAt)).toBe(true);
    const drop = decodeDistributor(fx("distributor-6Boe3e7VDyQSXchjU8Gep8akvownc6FQ2AvzFWqaxNes.b64"));
    expect(drop.maxNumNodes).toBe(500);
    expect(drop.numClaimed).toBe(1);
    expect(drop.totalClaimed).toBe(400_000n);
    expect(drop.maxTotalClaim).toBe(400_000n + 100_000n + 498_000n);
    expect(drop.root).toMatch(/^[0-9a-f]{64}$/);
    expect(drop.mint).toBe(lock.mint);
    const split = decodeSplit(fx("split-8bACb9sDZPPCnYM1i5J1GqTNHE4bChw6nrCFZ3yRfTKB.b64"));
    expect(split.recipients.map((r) => r.shareBps)).toEqual([7000, 3000]);
    expect(split.recipients.map((r) => r.solPaid)).toEqual([7_000_000n, 3_000_000n]);
    expect(split.solPaidTotal).toBe(10_000_000n);
    expect(split.recipients[0]!.recipient).toBe(lock.beneficiary);
  });
  it("claim bitmap: bit i tells whether leaf i was claimed", () => {
    const head = Buffer.from("3d1994c4a4d041a9", "hex");
    const data = Buffer.concat([head, Buffer.alloc(32, 7), Buffer.from([2, 0, 0, 0]), Buffer.from([0b0000_0101, 0b1000_0000])]);
    const b = decodeClaimBitmap(new Uint8Array(data));
    expect([0, 1, 2, 15, 14, 16, -1].map((i) => b.isClaimed(i))).toEqual([true, false, true, true, false, false, false]);
  });
  it("launch types: one list for EVM and Solana, ids 0 to 5", () => {
    expect(SOLANA_LAUNCH_TYPES.map((t) => t.id)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(SOLANA_LAUNCH_TYPES.map((t) => t.name)).toEqual(["Custom", "FairLaunch", "AntiSniperAggressive", "Stealth", "NoTax", "Standard"]);
    expect(getSolanaLaunchType(2)).toMatchObject({ startRatePct: 50, windowSeconds: 1800, maxBuyPerTx: "required" });
    expect(getSolanaLaunchType(5)?.evm).toBeNull();
    expect(solanaLaunchTypeName(9)).toBe("Type 9");
    expect(SOLANA_LAUNCH_LIMITS.maxAirdropBps).toBe(1000);
  });
  it("decodes the fee settings and they equal the record (one fee schedule)", () => {
    const f = decodeFeeSettings(base64Decode(FEE_SNAP));
    expect(f.admin).toBe(REC.governance.vaults.admin);
    expect(f.treasury).toBe(REC.governance.vaults.treasury);
    expect(f.builderFeeRate).toBe(REC.fees.builderFeeRate);
    expect(f.launchFeeLamports).toBe(BigInt(REC.fees.launchFeeLamports));
    expect(f.pending).toBeNull();
  });
  it("refuses an account of another kind", () => {
    expect(() => decodeLaunch(base64Decode(FEE_SNAP))).toThrow(/not a Launch/);
  });
});

describe("read client (stubbed fetch)", () => {
  const d = requireDeployment("devnet");
  const ok = (body: unknown) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
  it("readChainFeeTerms reads the fee settings account", async () => {
    const calls: string[] = [];
    const rpc = createSolanaRpc({ url: "http://rpc", fetch: async (_u, init) => { calls.push(JSON.parse(init.body!).method); return ok({ jsonrpc: "2.0", id: 1, result: { value: { data: [FEE_SNAP, "base64"], owner: d.programs.cpSwap, executable: false, lamports: 1 } } }); } });
    const t = await readChainFeeTerms(rpc, d);
    expect(t.builderFeePips).toBe(3000);
    expect(t.gullyCreatorFeePips * 2).toBe(t.gullyTradeFeePips);
    expect(calls).toEqual(["getAccountInfo"]);
  });
  it("reads the kit settings, hosted launchpads and one mint's locks", async () => {
    const raw = (f: string) => readFileSync(join(root, "test/fixtures/solana", f), "utf8").trim();
    const acct = (data: string, owner: string) => ({ data: [data, "base64"], owner, executable: false, lamports: 1 });
    const seen: Array<{ method: string; program: string; size: number | undefined }> = [];
    const rpc = createSolanaRpc({ url: "http://rpc", fetch: async (_u, init) => {
      const b = JSON.parse(init.body!) as { method: string; params: [string, { filters?: Array<{ dataSize: number }> }] };
      seen.push({ method: b.method, program: b.params[0], size: b.params[1].filters?.[0]?.dataSize });
      if (b.method === "getAccountInfo") return ok({ result: { value: acct(raw("kit-5bi3FtvtNaptU27UWqM1sXyZKZt3QtKUCnY7GAzU4xWv.b64"), d.programs.launch) } });
      if (b.params[0] === d.programs.launch) return ok({ result: [{ pubkey: "DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy", account: acct(raw("launchpad-DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy.b64"), d.programs.launch) }] });
      return ok({ result: [{ pubkey: "2Qwe7GhJAKcBPpgennCKAJBG3eq731SwpT6UfFkn9FsK", account: acct(raw("lock-2Qwe7GhJAKcBPpgennCKAJBG3eq731SwpT6UfFkn9FsK.b64"), d.programs.lock) }] });
    } });
    expect((await readKitSettings(rpc, d))?.admin).toBe(d.governance.vaults.admin);
    const pads = await listLaunchpads(rpc, d);
    expect(pads.map((p) => p.address)).toEqual(["DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy"]);
    const locks = await listLocks(rpc, d);
    expect(locks.length).toBe(1);
    expect((await listLocks(rpc, d, { mint: d.wsol })).length).toBe(0);
    expect(seen[0]).toMatchObject({ method: "getAccountInfo", program: d.kitSettings });
    expect(seen[1]).toMatchObject({ method: "getProgramAccounts", program: d.programs.launch, size: ACCOUNT_SIZES.Launchpad });
    expect(seen[2]).toMatchObject({ method: "getProgramAccounts", program: d.programs.lock, size: ACCOUNT_SIZES.Lock });
  });
  it("waits out a 429 and keeps one request in flight", async () => {
    let n = 0, inFlight = 0, peak = 0;
    const launch = readFileSync(join(root, "test/fixtures/solana/launch-4dTgxkaQZsReDPkrtGH7R36czMSrB8X8LoPKmFQ3Qhpv.b64"), "utf8").trim();
    const rpc = createSolanaRpc({ url: "http://rpc", fetch: async () => {
      inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--;
      if (n++ === 0) return { ok: false, status: 429, headers: { get: () => "0" }, json: async () => ({}) };
      return ok({ jsonrpc: "2.0", id: 1, result: [{ pubkey: "4dTgxkaQZsReDPkrtGH7R36czMSrB8X8LoPKmFQ3Qhpv", account: { data: [launch, "base64"], owner: d.programs.launch, executable: false, lamports: 1 } }] });
    } });
    const [a, b] = await Promise.all([listLaunches(rpc, d), listLaunches(rpc, d)]);
    expect(a.length).toBe(1);
    expect(b[0]!.status).toBe("live");
    expect(peak).toBe(1);
  });
  it("router quote maps the Gully Router answer to the EVM names", async () => {
    const r = new GullyCoreSolanaRouterClient({ url: d.router.url, fetch: async (u) => {
      expect(u).toContain("/quote?inputMint=So111");
      return ok({ inputMint: d.wsol, inAmount: "1000000", outputMint: "8VUpNaguWMSroNw3rvc4CsLBQwHB2u4CgexMNHvqn2ji", outAmount: "1549697521762", minOutAmount: "1534200546544", slippageBps: 100, priceImpactPct: "0.001804", contextSlot: 5, routePlan: [{ venue: "Gully CP-Swap" }], gullyFee: { feeBps: 0 }, requestId: "x" });
    } });
    const q = await r.quote({ tokenIn: d.wsol, tokenOut: "8VUpNaguWMSroNw3rvc4CsLBQwHB2u4CgexMNHvqn2ji", amountIn: 1_000_000n, slippageBps: 100 });
    expect(q.amountOut).toBe(1549697521762n);
    expect(q.venues).toEqual(["Gully CP-Swap"]);
    expect(q.gullyFeeBps).toBe(0);
  });
  it("constant-product preview", () => {
    expect(cpOutForExactIn(1000n, 1_000_000n, 1_000_000n, 3000)).toBe(996n);
    expect(cpOutForExactIn(0n, 1n, 1n, 0)).toBe(0n);
  });
});
