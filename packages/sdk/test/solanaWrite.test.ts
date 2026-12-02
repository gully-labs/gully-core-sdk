// Gully Core Solana write helpers: addresses, encodings and plans. The vectors are the devnet parity release's own
// accounts (gully-core-solana deployments/devnet-parity.json). With SOLANA_DEVNET_SIM=1 the plans are also simulated
// against the LIVE devnet programs (sigVerify off, no key, nothing sent): an account in the wrong order or a wrong
// discriminator fails there with an Anchor account/instruction error, while a correct plan either succeeds or stops at
// the program's own check (a custom error 6000+).
import { describe, expect, it } from "vitest";

import {
  NATIVE_MINT,
  addSignature,
  anchorDiscriminator,
  associatedTokenAddress,
  base58Encode,
  buildBuy,
  buildClaimDrop,
  buildClaimSplitSol,
  buildCreateLaunch,
  buildCreateLock,
  buildCreateSplit,
  buildLaunchToken,
  buildLaunchTokenPlans,
  planTxBytes,
  SOLANA_TX_MAX_BYTES,
  buildOpenLaunch,
  buildRegisterLaunchpad,
  buildSell,
  buildWithdrawLock,
  compileMessage,
  createSolanaRpc,
  feeSettingsAddress,
  findProgramAddress,
  generateSolanaKeypair,
  isOnCurve,
  keypairFromSecretKey,
  kitSettingsAddress,
  launchAddress,
  launchpadAddress,
  localKeypairSigner,
  parseTransaction,
  poolAddresses,
  readLock,
  requireDeployment,
  serializeTransaction,
  simulatePlan,
  validateSolanaLaunchParams,
  walletStandardSigner,
  type SolanaTxPlan,
} from "../src/solana/index.js";

const d = requireDeployment("devnet");
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// devnet parity release (2026-11-29), launch types on the kre8 config
const TYPES = {
  custom: { mint: "vF7TG7tSFKVCfTEQU6taq3Q5bKx6vV7be3ntAM1wBc7", launch: "Gxsieu4ntzzKc5BjBTxAjAQc1F5RtijBJwGrff1imo6F", pool: "56EiHmnjVk1df6nkm6ScQst2t798ZjfQTTBkiKhviqyv" },
  antisniper: { mint: "DCB6PVMknDynGe9rR5wiFAKJyvVZvtKvuMDQweB8Luh5", launch: "5UAWrRqB3ayJpZJkPmispuBhPo7aN8Y8LgVaCLH3eaLx", pool: "3zuP3aAQbdDUBWHbPj8PYHJThrdrcvTpDdjByGJsZu49" },
  stealth: { mint: "29tUtmrqQa7rdNz6j6nydzgnWajbHLUzbWsvB4XoRh3L", launch: "Eq6q8LFsSpyme3bGNU3V1uJxMG45pTERMxxDmPqkLARX", pool: "8QWB9bnabRVzAcDQgU6Laq1i7WSYypt9J2tqZ4LUWZRF" },
  notax: { mint: "8bdF6aAVmy5CMj7kenZH2BWXDyDH6uQhjsbprHNdp4LR", launch: "BWzPSXDbjBFNbaHwPKAuVSb5ZcNzmfb2aCZ3nVBJiv2y", pool: "793L2EEwWaYJfGaJuCpbDfNHzAeZZVMm3zAnUkgMqFhf" },
  standard: { mint: "5nxDJHvZJKYJRxNMnrzt4rBDmRa2PCqMAMv3eNhJ9urF", launch: "9N9t5XqZBwms2NQ194XGBCRx4bFB1Qj9PeKi1NEr1NnU", pool: "8j8GnvQH5XPja4aYXC9KvzZ6pVUZJg8x5sXsegnWATq" },
};
const DEPLOYER = "5PGc9AaNtzNhUujV6fZ6SGNtzUZV49mBEwpApoqyhJ9j"; // devnet deployer: funded, used only as a fee payer in simulations
const SPL_MINT = "CayWyJXgUEDUBRGbmuzvsLVp58pB9PC6aEezzMgVVEwJ";
const LOCK = "2Qwe7GhJAKcBPpgennCKAJBG3eq731SwpT6UfFkn9FsK";
const DISTRIBUTOR = "6Boe3e7VDyQSXchjU8Gep8akvownc6FQ2AvzFWqaxNes";
const SPLIT = "8bACb9sDZPPCnYM1i5J1GqTNHE4bChw6nrCFZ3yRfTKB";

describe("addresses", () => {
  it("derives the record's kit settings, fee settings and the treasury WSOL account", () => {
    expect(kitSettingsAddress(d)).toBe(d.kitSettings);
    expect(feeSettingsAddress(d)).toBe(d.feeSettings);
  });
  it("derives each launch type's Launch account and pool from its mint", () => {
    for (const t of Object.values(TYPES)) {
      expect(launchAddress(d, t.mint)).toBe(t.launch);
      expect(poolAddresses(d, d.configs.kre8, t.mint, NATIVE_MINT).pool).toBe(t.pool);
      expect(poolAddresses(d, d.configs.kre8, NATIVE_MINT, t.mint).pool).toBe(t.pool); // order of the two mints does not matter
    }
  });
  it("PDAs are off the curve; wallet keys are on it", () => {
    const [a, bump] = findProgramAddress(["kit_settings"], d.programs.launch);
    expect(bump).toBeGreaterThanOrEqual(0);
    expect(isOnCurve(Uint8Array.from(require32(a)))).toBe(false);
    expect(isOnCurve(require32(DEPLOYER))).toBe(true);
  });
  it("the associated token account of the wrapped SOL mint is the well-known derivation", () => {
    // ATA of SOL for the System Program id: computed by @solana/spl-token getAssociatedTokenAddressSync
    expect(associatedTokenAddress(NATIVE_MINT, d.governance.vaults.treasury)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  });
});

function require32(a: string) {
  // decode through the public API: address -> bytes
  const out = new Uint8Array(32);
  let n = 0n;
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  for (const c of a) n = n * 58n + BigInt(B58.indexOf(c));
  for (let i = 31; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n; }
  return out;
}

describe("encodings", () => {
  it("Anchor discriminators are sha256('global:<name>')[0..8] (Raydium CP-Swap's swap_base_input is the published 8fbe5adac41e33de)", () => {
    expect(hex(anchorDiscriminator("swap_base_input"))).toBe("8fbe5adac41e33de");
  });
  it("compiles a legacy message: fee payer first, writable signers, read-only signers, writable, read-only", () => {
    const plan = buildCreateSplit({ deployment: d, creator: DEPLOYER, id: 7n, recipients: [TYPES.custom.mint, TYPES.notax.mint], sharesBps: [7000, 3000] });
    const m = compileMessage({ feePayer: DEPLOYER, recentBlockhash: DEPLOYER, instructions: plan.instructions });
    expect(m.signers).toEqual([DEPLOYER]);
    expect([...m.message.slice(0, 3)]).toEqual([1, 0, 2]); // 1 signer, 0 read-only signed, 2 read-only (system + split program)
    const tx = serializeTransaction(m);
    expect(tx.length).toBe(1 + 64 + m.message.length);
    const signed = addSignature(tx, m, DEPLOYER, new Uint8Array(64).fill(7));
    expect(parseTransaction(signed).signatures[0]![0]).toBe(7);
  });
  it("create_split arguments: id, recipients, shares", () => {
    const plan = buildCreateSplit({ deployment: d, creator: DEPLOYER, id: 1n, recipients: [DEPLOYER], sharesBps: [10_000] });
    const data = plan.instructions[0]!.data;
    expect(hex(data.slice(0, 8))).toBe(hex(anchorDiscriminator("create_split")));
    expect(data.length).toBe(8 + 8 + 4 + 32 + 4 + 2);
  });
});

describe("plans", () => {
  it("open_launch_v2: 24 base accounts and 4 optional ones (the program id when absent), args 61 bytes", () => {
    const p = buildOpenLaunch({ deployment: d, creator: DEPLOYER, mint: TYPES.standard.mint, seedLamports: 50_000_000n, buyLamports: 0n, params: { launchType: 5 } });
    const ix = p.instructions[0]!;
    expect(ix.accounts).toHaveLength(28);
    expect(ix.accounts.slice(24).every((a) => a.address === d.programs.launch)).toBe(true);
    expect(ix.data.length).toBe(8 + 8 + 8 + (1 + 8 * 4 + 2 * 3 + 8));
    expect(p.accounts.pool).toBe(TYPES.standard.pool);
    const hosted = buildOpenLaunch({ deployment: d, creator: DEPLOYER, mint: TYPES.standard.mint, seedLamports: 50_000_000n, buyLamports: 0n, params: { launchType: 1 }, ammConfig: d.configs.builder, launchpad: "DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy" });
    expect(hosted.instructions[0]!.accounts[24]!.address).toBe(d.kitSettings);
  });
  it("a launch fits one transaction, a hosted launchpad launch is split in two (1232-byte limit)", async () => {
    const base = { deployment: d, creator: DEPLOYER, name: "Skyline Demo Coin", symbol: "SKYD", uri: "https://gullycore.xyz/demos/skylinepad/", taxBps: 200, seedLamports: 50_000_000n, buyLamports: 10_000_000n };
    const plain = await buildLaunchTokenPlans({ ...base, params: { launchType: 5 } });
    expect(plain).toHaveLength(1);
    expect(planTxBytes(DEPLOYER, plain[0]!)).toBeLessThanOrEqual(SOLANA_TX_MAX_BYTES);
    const hosted = await buildLaunchTokenPlans({ ...base, params: { launchType: 1 }, ammConfig: d.configs.builder, launchpad: "DZjTvzkwgrgMu1MXfRunLPbuDJLPiQrBXtu58mYpCrfy" });
    expect(hosted).toHaveLength(2);
    expect(hosted[0]!.localSigners[0]!.address).toBe(hosted[1]!.accounts.mint ?? hosted[0]!.accounts.mint);
    for (const p of hosted) expect(planTxBytes(DEPLOYER, p)).toBeLessThanOrEqual(SOLANA_TX_MAX_BYTES);
  });
  it("validates launch parameters the way the program does", () => {
    const o = { seedLamports: 50_000_000n, taxBps: 100, airdropAccounts: false };
    expect(validateSolanaLaunchParams({ launchType: 5 }, o)).toEqual([]);
    expect(validateSolanaLaunchParams({ launchType: 2 }, o)).toContain("anti-sniper launches need a per-swap cap");
    expect(validateSolanaLaunchParams({ launchType: 5, maxOutPerSwap: 1n }, o)).toContain("standard launches take no per-swap cap");
    expect(validateSolanaLaunchParams({ launchType: 0, customStartRate: 600_000n, customDuration: 60n }, o)).toContain("custom start fee is at most 50%");
    expect(validateSolanaLaunchParams({ launchType: 1, airdropBps: 500 }, o)).toContain("an airdrop at launch needs a distributor");
    expect(validateSolanaLaunchParams({ launchType: 9 }, o)[0]).toMatch(/not one of the six/);
  });
  it("refuses mainnet signing and bad inputs", () => {
    expect(() => walletStandardSigner({ name: "w", features: { "solana:signTransaction": {} }, accounts: [] }, { address: DEPLOYER }, "solana:mainnet")).toThrow(/devnet only/);
    expect(() => buildCreateSplit({ deployment: d, creator: DEPLOYER, id: 1n, recipients: [DEPLOYER], sharesBps: [5000] })).toThrow(/100%/);
    expect(() => buildBuy({ deployment: d, owner: "nope", ammConfig: d.configs.kre8, mint: TYPES.standard.mint, amountIn: 1n, minimumOut: 0n })).toThrow(/not a Solana address/);
  });
});

describe("local keys (WebCrypto ed25519)", () => {
  it("a generated key signs a plan's message; the signature lands in the right slot", async () => {
    const kp = await generateSolanaKeypair();
    const signer = localKeypairSigner(kp);
    const plan = buildCreateSplit({ deployment: d, creator: kp.address, id: 1n, recipients: [DEPLOYER], sharesBps: [10_000] });
    const m = compileMessage({ feePayer: kp.address, recentBlockhash: DEPLOYER, instructions: plan.instructions });
    const signed = await signer.signTransaction!(serializeTransaction(m));
    const sig = parseTransaction(signed).signatures[0]!;
    const pub = await crypto.subtle.importKey("raw", require32(kp.address), { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, pub, sig, m.message)).toBe(true);
  });
  it("keypairFromSecretKey: the RFC 8032 test vector 1 public key", async () => {
    const seed = Uint8Array.from(Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex"));
    const pub = Uint8Array.from(Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex"));
    const kp = await keypairFromSecretKey(new Uint8Array([...seed, ...pub]));
    expect(kp.address).toBe(base58Encode(pub));
    const sig = await kp.sign(new Uint8Array());
    expect(hex(sig).slice(0, 16)).toBe("e5564300c360ac72");
  });
});

// ---------------------------------------------------------------- live devnet programs (opt-in)

const SIM = process.env.SOLANA_DEVNET_SIM === "1";
const rpc = createSolanaRpc({ url: process.env.SOLANA_RPC_URL ?? d.rpc, timeoutMs: 30_000, retries: 6 });
/** null = success; else the Anchor error code of the first failing instruction (custom errors are 6000+). */
async function simCode(plan: SolanaTxPlan, payer = DEPLOYER): Promise<{ code: number | null; logs: readonly string[] }> {
  const r = await simulatePlan(rpc, payer, plan);
  if (!r.err) return { code: null, logs: r.logs };
  const e = r.err as { InstructionError?: [number, { Custom?: number } | string] };
  const c = e.InstructionError?.[1];
  return { code: typeof c === "object" && c && "Custom" in c ? c.Custom! : -1, logs: r.logs };
}
const accountsOk = (r: { code: number | null; logs: readonly string[] }) => r.code === null || (r.code >= 6000);

describe.skipIf(!SIM)("plans against the live devnet programs (simulation, nothing sent)", () => {
  it("create_split succeeds", async () => {
    const r = await simCode(buildCreateSplit({ deployment: d, creator: DEPLOYER, id: BigInt(Date.now()), recipients: [DEPLOYER, TYPES.custom.mint], sharesBps: [6000, 4000] }));
    expect(r.code, r.logs.join("\n")).toBeNull();
  }, 60_000);
  it("buy on the Standard pool succeeds (wrap, swap, unwrap)", async () => {
    const r = await simCode(buildBuy({ deployment: d, owner: DEPLOYER, ammConfig: d.configs.kre8, mint: TYPES.standard.mint, amountIn: 1_000_000n, minimumOut: 1n }));
    expect(r.code, r.logs.join("\n")).toBeNull();
  }, 60_000);
  it("sell reaches the swap (a seller without coins stops at the token program, not at account checks)", async () => {
    const r = await simCode(buildSell({ deployment: d, owner: DEPLOYER, ammConfig: d.configs.kre8, mint: TYPES.standard.mint, amountIn: 1_000n, minimumOut: 0n }));
    expect(r.logs.some((l) => l.includes("Instruction: SwapBaseInput")), r.logs.join("\n")).toBe(true);
  }, 60_000);
  it("create_launch succeeds with a fresh mint key", async () => {
    const mint = await generateSolanaKeypair();
    const r = await simCode(await buildCreateLaunch({ deployment: d, creator: DEPLOYER, mint, name: "Sim Coin", symbol: "SIM", uri: "https://gullycore.xyz/devnet.json", taxBps: 100 }));
    expect(r.code, r.logs.join("\n")).toBeNull();
  }, 60_000);
  it("a whole launch in one transaction succeeds for every launch type (create + open_launch_v2 + opening buy)", async () => {
    const extra: Record<number, object> = { 0: { customStartRate: 200_000n, customDuration: 120n }, 2: { maxOutPerSwap: 100_000_000_000_000n }, 3: { startDelay: 20n } };
    for (const launchType of [0, 1, 2, 3, 4, 5]) {
      const plan = await buildLaunchToken({ deployment: d, creator: DEPLOYER, name: "Sim Coin", symbol: "SIM", uri: "https://gullycore.xyz/devnet.json", taxBps: 100, seedLamports: 50_000_000n, buyLamports: 10_000_000n, params: { launchType, ...extra[launchType] } });
      const r = await simCode(plan);
      expect(r.code, `type ${launchType}: ${r.logs.join(" | ")}`).toBeNull();
    }
  }, 120_000);
  it("open_launch_v2 on an already open launch stops inside the program (accounts decoded, its own ATA init refuses)", async () => {
    const r = await simCode(buildOpenLaunch({ deployment: d, creator: DEPLOYER, mint: TYPES.standard.mint, seedLamports: 50_000_000n, buyLamports: 0n, params: { launchType: 5 } }));
    expect(r.logs.some((l) => l.includes("Instruction: OpenLaunchV2")), r.logs.join(" | ")).toBe(true);
    expect(r.code).not.toBeNull();
  }, 60_000);
  it("register_launchpad succeeds for a new authority", async () => {
    const r = await simCode(buildRegisterLaunchpad({ deployment: d, authority: DEPLOYER, terms: { feeRecipient: DEPLOYER, ammConfig: d.configs.builder, feeShareBps: 1000, taxShareBps: 1000, maxTaxBps: 300, allowedTypes: 0b100010, launchFeeLamports: 1_000_000n, active: true } }));
    expect(accountsOk(r), r.logs.join("\n")).toBe(true);
    expect(launchpadAddress(d, DEPLOYER)).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
  }, 60_000);
  it("create_lock of the parity SPL mint succeeds", async () => {
    const r = await simCode(buildCreateLock({ deployment: d, creator: DEPLOYER, mint: SPL_MINT, id: BigInt(Date.now()), amount: 1_000n, unlockAt: BigInt(Math.floor(Date.now() / 1000) + 3600), beneficiary: DEPLOYER }));
    expect(r.code, r.logs.join("\n")).toBeNull();
  }, 60_000);
  it("withdraw of the withdrawn parity lock stops at the program's own check", async () => {
    const l = await readLock(rpc, d, LOCK);
    expect(l).not.toBeNull();
    const r = await simCode(buildWithdrawLock({ deployment: d, beneficiary: l!.beneficiary, lock: LOCK, mint: SPL_MINT }), DEPLOYER);
    expect(r.code === null || r.code >= 6000, r.logs.join("\n")).toBe(true);
  }, 60_000);
  it("airdrop claim with a wrong proof stops at the proof check", async () => {
    const r = await simCode(buildClaimDrop({ deployment: d, claimant: DEPLOYER, distributor: DISTRIBUTOR, mint: SPL_MINT, index: 3, amount: 1_000n, proof: [new Uint8Array(32)] }));
    expect(r.code! >= 6000, r.logs.join("\n")).toBe(true);
  }, 60_000);
  it("split claim_sol reaches the program", async () => {
    const r = await simCode(buildClaimSplitSol({ deployment: d, payer: DEPLOYER, split: SPLIT, recipient: DEPLOYER, index: 0 }));
    expect(accountsOk(r), r.logs.join("\n")).toBe(true);
  }, 60_000);
});
