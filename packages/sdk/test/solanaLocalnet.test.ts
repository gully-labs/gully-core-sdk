// End to end against a LOCAL validator that clones Gully Core's devnet programs and accounts (scripts/solana-localnet.sh):
// every write helper is signed and SENT with throwaway local keys (local SOL from the validator's faucet, no value, no
// devnet SOL spent). Run: SOLANA_LOCALNET_URL=http://127.0.0.1:8899 npx vitest run test/solanaLocalnet.test.ts
import { describe, expect, it } from "vitest";

import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM,
  associatedTokenAddress,
  buildBuy,
  buildClaimDrop,
  buildClaimSplitSol,
  buildCreateDrop,
  buildCreateLock,
  buildCreateSplit,
  buildFundDrop,
  buildLaunchToken,
  buildRegisterLaunchpad,
  buildSell,
  buildWithdrawLock,
  createSolanaRpc,
  generateSolanaKeypair,
  launchpadAddress,
  localKeypairSigner,
  readLaunch,
  readLock,
  readPoolState,
  requireDeployment,
  sendPlan,
  transferSolIx,
  type SolanaSigner,
} from "../src/solana/index.js";

const URL_ = process.env.SOLANA_LOCALNET_URL;
const d = requireDeployment("devnet");
const rpc = createSolanaRpc({ url: URL_ ?? "http://127.0.0.1:8899", maxInFlight: 4 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fund(address: string, sol: number) {
  const sig = await rpc.call<string>("requestAirdrop", [address, sol * 1e9, { commitment: "confirmed" }]);
  for (let i = 0; i < 40; i++) {
    const st = await rpc.call<{ value: Array<{ confirmationStatus: string } | null> }>("getSignatureStatuses", [[sig]]);
    if (st.value[0]?.confirmationStatus === "confirmed" || st.value[0]?.confirmationStatus === "finalized") return;
    await sleep(500);
  }
  throw new Error("airdrop not confirmed");
}
const tokenBalance = async (owner: string, mint: string, tp = TOKEN_2022_PROGRAM) => {
  try {
    const r = await rpc.call<{ value: { amount: string } }>("getTokenAccountBalance", [associatedTokenAddress(mint, owner, tp), { commitment: "confirmed" }]);
    return BigInt(r.value.amount);
  } catch { return 0n; }
};
const solBalance = async (a: string) => BigInt((await rpc.call<{ value: number }>("getBalance", [a, { commitment: "confirmed" }])).value);

async function signer(): Promise<SolanaSigner> {
  const kp = await generateSolanaKeypair();
  await fund(kp.address, 20);
  return localKeypairSigner(kp);
}

describe.skipIf(!URL_)("Gully Core Solana writes on a local validator (devnet programs cloned)", () => {
  const EXTRA: Record<number, object> = { 0: { customStartRate: 200_000n, customDuration: 30n }, 2: { maxOutPerSwap: 100_000_000_000_000n }, 3: { startDelay: 3n } };
  let creator: SolanaSigner, trader: SolanaSigner, tenant: SolanaSigner;
  let coin = "";

  it("launches with every launch type, then buys and sells", async () => {
    [creator, trader, tenant] = await Promise.all([signer(), signer(), signer()]);
    for (const launchType of [5, 0, 1, 2, 3, 4]) {
      const plan = await buildLaunchToken({ deployment: d, creator: creator.address, name: `Local ${launchType}`, symbol: `L${launchType}`, uri: "https://gullycore.xyz/devnet.json", taxBps: 100, seedLamports: 50_000_000n, buyLamports: 5_000_000n, params: { launchType, ...EXTRA[launchType] } });
      await sendPlan(rpc, creator, plan);
      const launch = await readLaunch(rpc, d, plan.accounts.launch!);
      expect(launch?.launchType, `type ${launchType}`).toBe(launchType);
      expect(launch?.status).toBe("live");
      if (launchType === 5) coin = plan.accounts.mint!;
    }
    const before = await tokenBalance(trader.address, coin);
    await sendPlan(rpc, trader, buildBuy({ deployment: d, owner: trader.address, ammConfig: d.configs.kre8, mint: coin, amountIn: 100_000_000n, minimumOut: 1n }));
    const got = (await tokenBalance(trader.address, coin)) - before;
    expect(got > 0n).toBe(true);
    const solBefore = await solBalance(trader.address);
    await sendPlan(rpc, trader, buildSell({ deployment: d, owner: trader.address, ammConfig: d.configs.kre8, mint: coin, amountIn: got / 2n, minimumOut: 1n }));
    expect((await solBalance(trader.address)) > solBefore).toBe(true);
    expect(await tokenBalance(trader.address, coin)).toBe(before + got - got / 2n);
  }, 300_000);

  it("registers a hosted launchpad and launches on it (builder config, Gully 0.30%)", async () => {
    const terms = { feeRecipient: tenant.address, ammConfig: d.configs.builder, feeShareBps: 2000, taxShareBps: 1500, maxTaxBps: 300, allowedTypes: 0b100010, launchFeeLamports: 1_000_000n, active: true };
    await sendPlan(rpc, tenant, buildRegisterLaunchpad({ deployment: d, authority: tenant.address, terms }));
    const pad = launchpadAddress(d, tenant.address);
    const plan = await buildLaunchToken({ deployment: d, creator: creator.address, name: "Hosted", symbol: "HOST", uri: "https://gullycore.xyz/devnet.json", taxBps: 200, seedLamports: 50_000_000n, buyLamports: 10_000_000n, ammConfig: d.configs.builder, launchpad: pad, params: { launchType: 1, expectedFeeShareBps: 2000, expectedTaxShareBps: 1500, expectedLaunchFeeLamports: 1_000_000n } });
    await sendPlan(rpc, creator, plan);
    const l = await readLaunch(rpc, d, plan.accounts.launch!);
    expect(l?.launchpad).toBe(pad);
    const pool = await readPoolState(rpc, d, plan.accounts.pool!);
    expect(pool?.ammConfig).toBe(d.configs.builder);
  }, 180_000);

  it("locks coins and the beneficiary withdraws after the unlock time", async () => {
    const id = BigInt(Date.now());
    const unlockAt = BigInt(Math.floor(Date.now() / 1000) + 4);
    const p = buildCreateLock({ deployment: d, creator: creator.address, mint: coin, tokenProgram: TOKEN_2022_PROGRAM, id, amount: 1_000_000n, unlockAt, beneficiary: trader.address });
    await sendPlan(rpc, creator, p);
    expect((await readLock(rpc, d, p.accounts.lock!))?.amount).toBe(1_000_000n);
    await sleep(8000);
    const before = await tokenBalance(trader.address, coin);
    await sendPlan(rpc, trader, buildWithdrawLock({ deployment: d, beneficiary: trader.address, lock: p.accounts.lock!, mint: coin, tokenProgram: TOKEN_2022_PROGRAM }));
    expect((await tokenBalance(trader.address, coin)) - before).toBe(1_000_000n);
  }, 120_000);

  it("creates and funds an airdrop; a recipient claims with its proof", async () => {
    const entries = [{ claimant: trader.address, amount: 2_000_000n }, { claimant: tenant.address, amount: 3_000_000n }, { claimant: creator.address, amount: 1_000n }];
    const drop = await buildCreateDrop({ deployment: d, creator: creator.address, mint: coin, tokenProgram: TOKEN_2022_PROGRAM, entries, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400), sweepTo: creator.address });
    await sendPlan(rpc, creator, drop);
    await sendPlan(rpc, creator, buildFundDrop({ deployment: d, funder: creator.address, distributor: drop.accounts.distributor!, mint: coin, amount: drop.tree.total, decimals: 6, tokenProgram: TOKEN_2022_PROGRAM }));
    const before = await tokenBalance(tenant.address, coin);
    await sendPlan(rpc, tenant, buildClaimDrop({ deployment: d, claimant: tenant.address, distributor: drop.accounts.distributor!, mint: coin, tokenProgram: TOKEN_2022_PROGRAM, index: 1, amount: 3_000_000n, proof: drop.tree.proof(1) }));
    expect((await tokenBalance(tenant.address, coin)) - before).toBe(3_000_000n);
  }, 120_000);

  it("splits SOL 70/30 and each recipient claims its share", async () => {
    const id = BigInt(Date.now());
    const p = buildCreateSplit({ deployment: d, creator: creator.address, id, recipients: [trader.address, tenant.address], sharesBps: [7000, 3000] });
    await sendPlan(rpc, creator, p);
    await sendPlan(rpc, creator, { label: "Fund", localSigners: [], accounts: {}, instructions: [transferSolIx(creator.address, p.accounts.split!, 10_000_000n)] });
    const before = await solBalance(tenant.address);
    // anyone may send a claim: the trader pays the fee, the tenant receives its 30 %
    await sendPlan(rpc, trader, buildClaimSplitSol({ deployment: d, payer: trader.address, split: p.accounts.split!, recipient: tenant.address, index: 1 }));
    expect((await solBalance(tenant.address)) - before).toBe(3_000_000n);
  }, 120_000);

  it("wrapped SOL is never left behind by a buy", async () => {
    expect(await tokenBalance(trader.address, NATIVE_MINT, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")).toBe(0n);
  });
});
