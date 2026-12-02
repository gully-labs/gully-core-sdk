// SPDX-License-Identifier: MIT
/**
 * Gully Core on Solana: transaction builders (DEVNET ONLY). Each `build*` returns a plan: the instructions, the
 * extra keys that must sign (a new mint, a distributor base) and the compute budget. Nothing here holds a user's key;
 * a wallet signs through `sendPlan` (wallet.ts) and Wallet Standard. Same names as the EVM side where the action is
 * the same (`buildCreateSplit`, `buildClaimDrop`, `buildLaunchParams`-style inputs). Gully's programs are not audited.
 *
 * Account orders follow the programs (gully-labs/gully-core-solana programs/<name>/src); test/solanaWrite.test.ts pins
 * the discriminators and checks the plans against the live devnet programs with simulateTransaction.
 */
import { keccak256 } from "viem";

import { isSolanaAddress, type SolanaAddress } from "./codec.js";
import type { GullyCoreSolanaDeployment } from "./deployments.js";
import { SOLANA_LAUNCH_LIMITS, getSolanaLaunchType } from "./launchTypes.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  NATIVE_MINT,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  anchorData,
  associatedTokenAddress,
  compileMessage,
  computeUnitLimitIx,
  serializeTransaction,
  closeAccountIx,
  createAtaIdempotentIx,
  key,
  pda,
  ro,
  rw,
  signerRo,
  signerRw,
  sortMints,
  transferCheckedIx,
  wrapSolIxs,
  generateSolanaKeypair,
  type SolanaInstruction,
  type SolanaLocalKeypair,
} from "./tx.js";

/** A transaction to send: instructions, the local keys that co-sign, a compute-unit limit. */
export interface SolanaTxPlan {
  readonly label: string;
  readonly instructions: readonly SolanaInstruction[];
  readonly localSigners: readonly SolanaLocalKeypair[];
  readonly computeUnits?: number;
  /** Addresses a caller shows afterwards (the new mint, the pool, the lock...). */
  readonly accounts: Readonly<Record<string, SolanaAddress>>;
}

const u64le = (v: bigint | number) => {
  const b = new Uint8Array(8);
  let x = BigInt(v);
  for (let i = 0; i < 8; i++) { b[i] = Number(x & 0xffn); x >>= 8n; }
  return b;
};
const need = (a: unknown, what: string): SolanaAddress => {
  if (!isSolanaAddress(a)) throw new Error(`${what}: not a Solana address`);
  return a;
};

// ---------------------------------------------------------------- addresses

/** Every address of one Gully CP-Swap pool for a config and two mints. */
export function poolAddresses(d: GullyCoreSolanaDeployment, config: SolanaAddress, mintA: SolanaAddress, mintB: SolanaAddress) {
  const cp = d.programs.cpSwap;
  const [mint0, mint1] = sortMints(mintA, mintB);
  const pool = pda(["pool", key(config), key(mint0), key(mint1)], cp);
  return {
    mint0, mint1, pool,
    authority: pda(["vault_and_lp_mint_auth_seed"], cp),
    lpMint: pda(["pool_lp_mint", key(pool)], cp),
    vault0: pda(["pool_vault", key(pool), key(mint0)], cp),
    vault1: pda(["pool_vault", key(pool), key(mint1)], cp),
    observation: pda(["observation", key(pool)], cp),
  };
}

export const launchAddress = (d: GullyCoreSolanaDeployment, mint: SolanaAddress) => pda(["launch", key(mint)], d.programs.launch);
export const launchSignerAddress = (d: GullyCoreSolanaDeployment, mint: SolanaAddress) => pda(["launch_signer", key(mint)], d.programs.launch);
export const launchpadAddress = (d: GullyCoreSolanaDeployment, authority: SolanaAddress) => pda(["launchpad", key(authority)], d.programs.launch);
export const kitSettingsAddress = (d: GullyCoreSolanaDeployment) => pda(["kit_settings"], d.programs.launch);
export const feeSettingsAddress = (d: GullyCoreSolanaDeployment) => pda(["gully_fee_settings"], d.programs.cpSwap);
export const lockAddress = (d: GullyCoreSolanaDeployment, creator: SolanaAddress, mint: SolanaAddress, id: bigint | number) => pda(["lock", key(creator), key(mint), u64le(id)], d.programs.lock);
export const distributorAddress = (d: GullyCoreSolanaDeployment, mint: SolanaAddress, base: SolanaAddress) => pda(["distributor", key(mint), key(base)], d.programs.airdrop);
export const claimsAddress = (d: GullyCoreSolanaDeployment, distributor: SolanaAddress) => pda(["claims", key(distributor)], d.programs.airdrop);
export const splitAddress = (d: GullyCoreSolanaDeployment, creator: SolanaAddress, id: bigint | number) => pda(["split", key(creator), u64le(id)], d.programs.split);

// ---------------------------------------------------------------- launches

/** Open-launch parameters, the same fields as the program's OpenParams. Defaults: Standard, no extras. */
export interface SolanaLaunchParams {
  readonly launchType: number;
  readonly customStartRate?: bigint;
  readonly customDuration?: bigint;
  readonly maxOutPerSwap?: bigint;
  readonly startDelay?: bigint;
  readonly airdropBps?: number;
  readonly expectedFeeShareBps?: number;
  readonly expectedTaxShareBps?: number;
  readonly expectedLaunchFeeLamports?: bigint;
}

/** Checks the parameters the way the program does, so a wallet is never asked to sign a launch that must fail. */
export function validateSolanaLaunchParams(p: SolanaLaunchParams, o: { seedLamports: bigint; taxBps: number; airdropAccounts: boolean }): string[] {
  const issues: string[] = [];
  const L = SOLANA_LAUNCH_LIMITS;
  if (!getSolanaLaunchType(p.launchType)) issues.push(`launch type ${p.launchType} is not one of the six`);
  if (o.seedLamports < 10_000_000n) issues.push("opening market cap must be at least 0.01 SOL");
  if (o.taxBps < 0 || o.taxBps > L.maxTaxBps) issues.push("creator tax must be between 0% and 5%");
  if (p.launchType === 0) {
    const rate = p.customStartRate ?? 0n, dur = p.customDuration ?? 0n;
    if (rate > 500_000n) issues.push("custom start fee is at most 50%");
    if (dur > BigInt(L.maxCustomWindowSeconds)) issues.push("custom window is at most 1,800 seconds");
  }
  if (p.launchType === 2 && !((p.maxOutPerSwap ?? 0n) > 0n)) issues.push("anti-sniper launches need a per-swap cap");
  if (p.launchType === 5 && (p.maxOutPerSwap ?? 0n) > 0n) issues.push("standard launches take no per-swap cap");
  if ((p.startDelay ?? 0n) > BigInt(L.maxStartDelaySeconds)) issues.push("start delay is at most 30 days");
  if ((p.airdropBps ?? 0) > L.maxAirdropBps) issues.push("airdrop at launch is at most 10% of supply");
  if ((p.airdropBps ?? 0) > 0 && !o.airdropAccounts) issues.push("an airdrop at launch needs a distributor");
  return issues;
}

/** Step 1 of a launch: the Token-2022 mint (a new local key) and its Launch account. */
export async function buildCreateLaunch(args: {
  readonly deployment: GullyCoreSolanaDeployment;
  readonly creator: SolanaAddress;
  readonly mint: SolanaLocalKeypair;
  readonly name: string;
  readonly symbol: string;
  readonly uri: string;
  readonly taxBps: number;
}): Promise<SolanaTxPlan> {
  const d = args.deployment, creator = need(args.creator, "creator"), mint = args.mint.address;
  if (!args.name || args.name.length > 32 || !args.symbol || args.symbol.length > 10 || args.uri.length > 200) throw new Error("name 1-32, symbol 1-10, uri up to 200 characters");
  if (args.taxBps < 0 || args.taxBps > 500) throw new Error("creator tax is at most 5%");
  const launch = launchAddress(d, mint), launchSigner = launchSignerAddress(d, mint);
  return {
    label: "Create the coin",
    localSigners: [args.mint],
    computeUnits: 300_000,
    accounts: { mint, launch, launchSigner },
    instructions: [{
      programId: d.programs.launch,
      accounts: [signerRw(creator), signerRw(mint), rw(launch), rw(launchSigner), ro(TOKEN_2022_PROGRAM), ro(SYSTEM_PROGRAM)],
      data: anchorData("create_launch", (w) => w.string(args.name).string(args.symbol).string(args.uri).u16(args.taxBps)),
    }],
  };
}

/** Step 2 of a launch: seed the pool, the opening buy and the launch type (`open_launch_v2`). */
export function buildOpenLaunch(args: {
  readonly deployment: GullyCoreSolanaDeployment;
  readonly creator: SolanaAddress;
  readonly mint: SolanaAddress;
  readonly seedLamports: bigint;
  readonly buyLamports: bigint;
  readonly params: SolanaLaunchParams;
  /** The config: kre8 or builder (a hosted launchpad's). Default: the deployment's kre8 config. */
  readonly ammConfig?: SolanaAddress;
  /** Hosted launchpad (its PDA); kit settings are then passed too. */
  readonly launchpad?: SolanaAddress;
  readonly airdrop?: { readonly distributor: SolanaAddress; readonly vault: SolanaAddress };
  /** Fee settings treasury; default the Squads treasury vault (what fee_settings.treasury holds on devnet). */
  readonly treasury?: SolanaAddress;
}): SolanaTxPlan {
  const d = args.deployment, creator = need(args.creator, "creator"), mint = need(args.mint, "mint");
  const config = args.ammConfig ?? d.configs.kre8;
  const treasury = args.treasury ?? d.governance.vaults.treasury;
  const launch = launchAddress(d, mint), signer = launchSignerAddress(d, mint);
  const p = poolAddresses(d, config, mint, NATIVE_MINT);
  const none = d.programs.launch; // Anchor: an absent optional account is passed as the program id
  const q = args.params;
  const data = anchorData("open_launch_v2", (w) =>
    w.u64(args.seedLamports).u64(args.buyLamports)
      .u8(q.launchType).u64(q.customStartRate ?? 0n).u64(q.customDuration ?? 0n).u64(q.maxOutPerSwap ?? 0n).u64(q.startDelay ?? 0n)
      .u16(q.airdropBps ?? 0).u16(q.expectedFeeShareBps ?? 0).u16(q.expectedTaxShareBps ?? 0).u64(q.expectedLaunchFeeLamports ?? 0n));
  const base = [
    signerRw(creator), rw(launch), rw(signer), rw(mint), ro(NATIVE_MINT),
    rw(associatedTokenAddress(mint, signer, TOKEN_2022_PROGRAM)),
    rw(associatedTokenAddress(NATIVE_MINT, signer)),
    rw(associatedTokenAddress(mint, creator, TOKEN_2022_PROGRAM)),
    ro(feeSettingsAddress(d)), rw(treasury), ro(d.programs.cpSwap), ro(config), ro(p.authority),
    rw(p.pool), rw(p.lpMint), rw(associatedTokenAddress(p.lpMint, signer)), rw(p.vault0), rw(p.vault1),
    rw(associatedTokenAddress(NATIVE_MINT, treasury)), rw(p.observation),
    ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM),
  ];
  const extra = [
    args.launchpad ? ro(kitSettingsAddress(d)) : ro(none),
    args.launchpad ? rw(args.launchpad) : ro(none),
    args.airdrop ? ro(args.airdrop.distributor) : ro(none),
    args.airdrop ? rw(args.airdrop.vault) : ro(none),
  ];
  return {
    label: "Open trading",
    localSigners: [],
    computeUnits: 1_200_000,
    accounts: { mint, launch, pool: p.pool, config },
    instructions: [{ programId: d.programs.launch, accounts: [...base, ...extra], data }],
  };
}

/**
 * A whole launch in ONE transaction: create the coin and open trading with the chosen launch type (about 285k compute
 * units, 1.1 KB; checked against the devnet programs for all six types). The new mint key is made here and co-signs.
 */
export async function buildLaunchToken(args: Omit<Parameters<typeof buildOpenLaunch>[0], "mint"> & { readonly name: string; readonly symbol: string; readonly uri: string; readonly taxBps: number; readonly mint?: SolanaLocalKeypair }): Promise<SolanaTxPlan> {
  const issues = validateSolanaLaunchParams(args.params, { seedLamports: args.seedLamports, taxBps: args.taxBps, airdropAccounts: !!args.airdrop });
  if (issues.length) throw new Error(issues.join("; "));
  const mint = args.mint ?? (await generateSolanaKeypair());
  const a = await buildCreateLaunch({ deployment: args.deployment, creator: args.creator, mint, name: args.name, symbol: args.symbol, uri: args.uri, taxBps: args.taxBps });
  const b = buildOpenLaunch({ ...args, mint: mint.address });
  return { label: "Launch the coin", localSigners: [mint], computeUnits: 400_000, accounts: { ...a.accounts, ...b.accounts }, instructions: [...a.instructions, ...b.instructions] };
}

/** Largest raw transaction Solana accepts (bytes). */
export const SOLANA_TX_MAX_BYTES = 1232;

/** Size of a plan's signed transaction in bytes (signatures counted as 64 bytes each, any blockhash). */
export function planTxBytes(feePayer: SolanaAddress, plan: SolanaTxPlan): number {
  const instructions = plan.computeUnits ? [computeUnitLimitIx(plan.computeUnits), ...plan.instructions] : [...plan.instructions];
  return serializeTransaction(compileMessage({ feePayer, recentBlockhash: "11111111111111111111111111111111", instructions })).length;
}

/**
 * A launch as one transaction when it fits, else two (create the coin, then open trading). A hosted launchpad launch
 * carries more accounts and can be over the 1232-byte limit; send the plans in order with `sendPlans`.
 */
export async function buildLaunchTokenPlans(args: Parameters<typeof buildLaunchToken>[0]): Promise<SolanaTxPlan[]> {
  const mint = args.mint ?? (await generateSolanaKeypair());
  const one = await buildLaunchToken({ ...args, mint });
  if (planTxBytes(args.creator, one) <= SOLANA_TX_MAX_BYTES) return [one];
  const a = await buildCreateLaunch({ deployment: args.deployment, creator: args.creator, mint, name: args.name, symbol: args.symbol, uri: args.uri, taxBps: args.taxBps });
  const b = buildOpenLaunch({ ...args, mint: mint.address });
  return [a, b];
}

// ---------------------------------------------------------------- hosted launchpads

export interface SolanaLaunchpadTerms {
  readonly feeRecipient: SolanaAddress;
  readonly ammConfig: SolanaAddress;
  readonly feeShareBps: number;
  readonly taxShareBps: number;
  readonly maxTaxBps: number;
  /** Bit i allows launch type i (non-zero). */
  readonly allowedTypes: number;
  readonly launchFeeLamports: bigint;
  readonly active: boolean;
}

function termsData(name: string, t: SolanaLaunchpadTerms) {
  return anchorData(name, (w) => w.pubkey(t.feeRecipient).pubkey(t.ammConfig).u16(t.feeShareBps).u16(t.taxShareBps).u16(t.maxTaxBps).u8(t.allowedTypes).u64(t.launchFeeLamports).bool(t.active));
}

export function buildRegisterLaunchpad(args: { readonly deployment: GullyCoreSolanaDeployment; readonly authority: SolanaAddress; readonly terms: SolanaLaunchpadTerms }): SolanaTxPlan {
  const d = args.deployment, authority = need(args.authority, "authority");
  if (!args.terms.allowedTypes) throw new Error("allow at least one launch type");
  const launchpad = launchpadAddress(d, authority);
  return {
    label: "Register the launchpad",
    localSigners: [],
    accounts: { launchpad },
    instructions: [{
      programId: d.programs.launch,
      accounts: [signerRw(authority), ro(kitSettingsAddress(d)), ro(args.terms.ammConfig), rw(launchpad), ro(SYSTEM_PROGRAM)],
      data: termsData("register_launchpad", args.terms),
    }],
  };
}

// ---------------------------------------------------------------- swaps (buy / sell through Gully CP-Swap)

export interface SolanaSwapArgs {
  readonly deployment: GullyCoreSolanaDeployment;
  readonly owner: SolanaAddress;
  /** The pool's config (kre8 or builder). */
  readonly ammConfig: SolanaAddress;
  /** The launched coin (a Token-2022 mint for Gully launches). */
  readonly mint: SolanaAddress;
  readonly mintTokenProgram?: SolanaAddress;
  readonly amountIn: bigint;
  readonly minimumOut: bigint;
}

function swapIx(a: SolanaSwapArgs, inputMint: SolanaAddress, outputMint: SolanaAddress, inProg: SolanaAddress, outProg: SolanaAddress): SolanaInstruction {
  const d = a.deployment, p = poolAddresses(d, a.ammConfig, a.mint, NATIVE_MINT);
  const vaultOf = (m: SolanaAddress) => (m === p.mint0 ? p.vault0 : p.vault1);
  return {
    programId: d.programs.cpSwap,
    accounts: [
      signerRo(a.owner), ro(p.authority), ro(a.ammConfig), rw(p.pool),
      rw(associatedTokenAddress(inputMint, a.owner, inProg)), rw(associatedTokenAddress(outputMint, a.owner, outProg)),
      rw(vaultOf(inputMint)), rw(vaultOf(outputMint)), ro(inProg), ro(outProg), ro(inputMint), ro(outputMint), rw(p.observation),
    ],
    data: anchorData("swap_base_input", (w) => w.u64(a.amountIn).u64(a.minimumOut)),
  };
}

/** Buy: wrap `amountIn` lamports of SOL and swap them for the coin (accounts created if needed). */
export function buildBuy(a: SolanaSwapArgs): SolanaTxPlan {
  const owner = need(a.owner, "owner"), tp = a.mintTokenProgram ?? TOKEN_2022_PROGRAM;
  if (a.amountIn <= 0n) throw new Error("buy amount must be above zero");
  return {
    label: "Buy",
    localSigners: [],
    computeUnits: 400_000,
    accounts: { pool: poolAddresses(a.deployment, a.ammConfig, a.mint, NATIVE_MINT).pool },
    instructions: [
      ...wrapSolIxs(owner, a.amountIn),
      createAtaIdempotentIx(owner, owner, a.mint, tp),
      swapIx(a, NATIVE_MINT, a.mint, TOKEN_PROGRAM, tp),
      closeAccountIx(associatedTokenAddress(NATIVE_MINT, owner), owner, owner),
    ],
  };
}

/** Sell: swap `amountIn` coin units for WSOL and unwrap it to SOL in the same transaction. */
export function buildSell(a: SolanaSwapArgs): SolanaTxPlan {
  const owner = need(a.owner, "owner"), tp = a.mintTokenProgram ?? TOKEN_2022_PROGRAM;
  if (a.amountIn <= 0n) throw new Error("sell amount must be above zero");
  return {
    label: "Sell",
    localSigners: [],
    computeUnits: 400_000,
    accounts: { pool: poolAddresses(a.deployment, a.ammConfig, a.mint, NATIVE_MINT).pool },
    instructions: [
      createAtaIdempotentIx(owner, owner, NATIVE_MINT),
      swapIx(a, a.mint, NATIVE_MINT, tp, TOKEN_PROGRAM),
      closeAccountIx(associatedTokenAddress(NATIVE_MINT, owner), owner, owner),
    ],
  };
}

// ---------------------------------------------------------------- locks

export function buildCreateLock(args: {
  readonly deployment: GullyCoreSolanaDeployment;
  readonly creator: SolanaAddress;
  readonly mint: SolanaAddress;
  readonly tokenProgram?: SolanaAddress;
  readonly id: bigint;
  readonly amount: bigint;
  readonly unlockAt: bigint;
  readonly beneficiary: SolanaAddress;
  /** 0 = token, 1 = LP (a label the program records). */
  readonly kind?: number;
}): SolanaTxPlan {
  const d = args.deployment, creator = need(args.creator, "creator"), tp = args.tokenProgram ?? TOKEN_PROGRAM;
  if (args.amount <= 0n) throw new Error("lock amount must be above zero");
  const lock = lockAddress(d, creator, args.mint, args.id);
  const vault = associatedTokenAddress(args.mint, lock, tp);
  return {
    label: "Lock tokens",
    localSigners: [],
    accounts: { lock, vault },
    instructions: [{
      programId: d.programs.lock,
      accounts: [signerRw(creator), ro(args.mint), rw(associatedTokenAddress(args.mint, creator, tp)), rw(lock), rw(vault), ro(tp), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM)],
      data: anchorData("create_lock", (w) => w.u64(args.id).u64(args.amount).i64(args.unlockAt).pubkey(need(args.beneficiary, "beneficiary")).u8(args.kind ?? 0)),
    }],
  };
}

/** Withdraw after the unlock time (the beneficiary signs). */
export function buildWithdrawLock(args: { readonly deployment: GullyCoreSolanaDeployment; readonly beneficiary: SolanaAddress; readonly lock: SolanaAddress; readonly mint: SolanaAddress; readonly tokenProgram?: SolanaAddress }): SolanaTxPlan {
  const d = args.deployment, b = need(args.beneficiary, "beneficiary"), tp = args.tokenProgram ?? TOKEN_PROGRAM;
  return {
    label: "Withdraw the lock",
    localSigners: [],
    accounts: { lock: args.lock },
    instructions: [{
      programId: d.programs.lock,
      accounts: [signerRw(b), rw(args.lock), ro(args.mint), rw(associatedTokenAddress(args.mint, args.lock, tp)), rw(associatedTokenAddress(args.mint, b, tp)), ro(tp), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM)],
      data: anchorData("withdraw"),
    }],
  };
}

// ---------------------------------------------------------------- airdrops

export interface SolanaAirdropEntry { readonly claimant: SolanaAddress; readonly amount: bigint }

const cmp = (a: Uint8Array, b: Uint8Array) => { for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! - b[i]!; return 0; };
const kek = (parts: Uint8Array[]) => { const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; } return keccak256(all, "bytes"); };
export const airdropLeaf = (index: number, claimant: SolanaAddress, amount: bigint) => kek([Uint8Array.of(0), u64le(index), key(claimant), u64le(amount)]);
export const airdropNode = (a: Uint8Array, b: Uint8Array) => (cmp(a, b) <= 0 ? kek([Uint8Array.of(1), a, b]) : kek([Uint8Array.of(1), b, a]));

/** The airdrop program's Merkle tree: leaf keccak(0x00 || index u64 || claimant || amount u64), node keccak(0x01 || min || max). */
export function buildSolanaAirdropTree(entries: readonly SolanaAirdropEntry[]) {
  if (!entries.length) throw new Error("an airdrop needs at least one recipient");
  const levels: Uint8Array[][] = [entries.map((e, i) => airdropLeaf(i, need(e.claimant, "claimant"), e.amount))];
  while (levels[levels.length - 1]!.length > 1) {
    const l = levels[levels.length - 1]!;
    const next: Uint8Array[] = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 < l.length ? airdropNode(l[i]!, l[i + 1]!) : l[i]!);
    levels.push(next);
  }
  const proof = (index: number) => {
    const p: Uint8Array[] = [];
    let i = index;
    for (const l of levels.slice(0, -1)) { if ((i ^ 1) < l.length) p.push(l[i ^ 1]!); i = Math.floor(i / 2); }
    return p;
  };
  return { root: levels[levels.length - 1]![0]!, proof, total: entries.reduce((s, e) => s + e.amount, 0n), count: entries.length };
}

/** A new Merkle airdrop (the creator signs, a new local base key co-signs); fund its vault with a token transfer next. */
export async function buildCreateDrop(args: {
  readonly deployment: GullyCoreSolanaDeployment;
  readonly creator: SolanaAddress;
  readonly mint: SolanaAddress;
  readonly tokenProgram?: SolanaAddress;
  readonly entries: readonly SolanaAirdropEntry[];
  readonly expiresAt: bigint;
  readonly sweepTo: SolanaAddress;
  readonly base?: SolanaLocalKeypair;
}): Promise<SolanaTxPlan & { tree: ReturnType<typeof buildSolanaAirdropTree> }> {
  const d = args.deployment, creator = need(args.creator, "creator"), tp = args.tokenProgram ?? TOKEN_PROGRAM;
  const tree = buildSolanaAirdropTree(args.entries);
  const base = args.base ?? (await generateSolanaKeypair());
  const distributor = distributorAddress(d, args.mint, base.address);
  const vault = associatedTokenAddress(args.mint, distributor, tp);
  return {
    label: "Create the airdrop",
    localSigners: [base],
    accounts: { distributor, vault, base: base.address },
    tree,
    instructions: [{
      programId: d.programs.airdrop,
      accounts: [signerRw(creator), signerRo(base.address), ro(args.mint), rw(distributor), rw(claimsAddress(d, distributor)), rw(vault), ro(tp), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM)],
      data: anchorData("new_distributor", (w) => w.raw(tree.root).u64(tree.total).u32(tree.count).i64(args.expiresAt).pubkey(need(args.sweepTo, "sweepTo"))),
    }],
  };
}

/** Funds an airdrop's vault from the funder's token account (Gully launches: Token-2022, 6 decimals). */
export function buildFundDrop(args: { readonly deployment: GullyCoreSolanaDeployment; readonly funder: SolanaAddress; readonly distributor: SolanaAddress; readonly mint: SolanaAddress; readonly amount: bigint; readonly decimals: number; readonly tokenProgram?: SolanaAddress }): SolanaTxPlan {
  const tp = args.tokenProgram ?? TOKEN_PROGRAM, f = need(args.funder, "funder");
  return {
    label: "Fund the airdrop",
    localSigners: [],
    accounts: { distributor: args.distributor },
    instructions: [transferCheckedIx({ source: associatedTokenAddress(args.mint, f, tp), mint: args.mint, destination: associatedTokenAddress(args.mint, args.distributor, tp), owner: f, amount: args.amount, decimals: args.decimals, tokenProgram: tp })],
  };
}

/** Claim one leaf of a Merkle airdrop (the claimant signs; `proof` from the drop's list). */
export function buildClaimDrop(args: {
  readonly deployment: GullyCoreSolanaDeployment;
  readonly claimant: SolanaAddress;
  readonly distributor: SolanaAddress;
  readonly mint: SolanaAddress;
  readonly tokenProgram?: SolanaAddress;
  readonly index: number;
  readonly amount: bigint;
  readonly proof: readonly Uint8Array[];
}): SolanaTxPlan {
  const d = args.deployment, c = need(args.claimant, "claimant"), tp = args.tokenProgram ?? TOKEN_PROGRAM;
  if (args.proof.some((p) => p.length !== 32)) throw new Error("proof nodes are 32 bytes");
  return {
    label: "Claim the airdrop",
    localSigners: [],
    computeUnits: 200_000,
    accounts: { distributor: args.distributor },
    instructions: [{
      programId: d.programs.airdrop,
      accounts: [
        signerRw(c), signerRo(c), rw(args.distributor), rw(claimsAddress(d, args.distributor)), ro(args.mint),
        rw(associatedTokenAddress(args.mint, args.distributor, tp)), rw(associatedTokenAddress(args.mint, c, tp)),
        ro(tp), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM),
      ],
      data: anchorData("claim", (w) => w.u32(args.index).u64(args.amount).vec(args.proof, (x, n) => x.raw(n))),
    }],
  };
}

// ---------------------------------------------------------------- splits

export function buildCreateSplit(args: { readonly deployment: GullyCoreSolanaDeployment; readonly creator: SolanaAddress; readonly id: bigint; readonly recipients: readonly SolanaAddress[]; readonly sharesBps: readonly number[] }): SolanaTxPlan {
  const d = args.deployment, creator = need(args.creator, "creator");
  if (args.recipients.length < 1 || args.recipients.length > 16 || args.recipients.length !== args.sharesBps.length) throw new Error("1 to 16 recipients, one share each");
  if (args.sharesBps.reduce((a, b) => a + b, 0) !== 10_000) throw new Error("shares must add up to 100%");
  const split = splitAddress(d, creator, args.id);
  return {
    label: "Create the split",
    localSigners: [],
    accounts: { split },
    instructions: [{
      programId: d.programs.split,
      accounts: [signerRw(creator), rw(split), ro(SYSTEM_PROGRAM)],
      data: anchorData("create_split", (w) => w.u64(args.id).vec(args.recipients, (x, r) => x.pubkey(need(r, "recipient"))).vec(args.sharesBps, (x, s) => x.u16(s))),
    }],
  };
}

/** Pays recipient `index` its share of the SOL the split has received (anyone may send it; `payer` pays the fee). */
export function buildClaimSplitSol(args: { readonly deployment: GullyCoreSolanaDeployment; readonly payer: SolanaAddress; readonly split: SolanaAddress; readonly recipient: SolanaAddress; readonly index: number }): SolanaTxPlan {
  const d = args.deployment;
  return {
    label: "Claim SOL from the split",
    localSigners: [],
    accounts: { split: args.split },
    // the program's ClaimSol has only the split and the recipient; the fee payer is added by the message
    instructions: [{ programId: d.programs.split, accounts: [rw(args.split), rw(need(args.recipient, "recipient"))], data: anchorData("claim_sol", (w) => w.u8(args.index)) }],
  };
}

export function buildClaimSplitToken(args: { readonly deployment: GullyCoreSolanaDeployment; readonly payer: SolanaAddress; readonly split: SolanaAddress; readonly mint: SolanaAddress; readonly recipient: SolanaAddress; readonly index: number; readonly tokenProgram?: SolanaAddress }): SolanaTxPlan {
  const d = args.deployment, tp = args.tokenProgram ?? TOKEN_PROGRAM;
  const splitToken = pda(["split_token", key(args.split), key(args.mint)], d.programs.split);
  return {
    label: "Claim tokens from the split",
    localSigners: [],
    accounts: { split: args.split, splitToken },
    instructions: [{
      programId: d.programs.split,
      accounts: [
        signerRw(need(args.payer, "payer")), ro(args.split), rw(splitToken), ro(args.mint), rw(associatedTokenAddress(args.mint, args.split, tp)),
        ro(args.recipient), rw(associatedTokenAddress(args.mint, args.recipient, tp)), ro(tp), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM),
      ],
      data: anchorData("claim_token", (w) => w.u8(args.index)),
    }],
  };
}
