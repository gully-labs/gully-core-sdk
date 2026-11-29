// SPDX-License-Identifier: MIT
/**
 * Decoders for the Gully Core Solana program accounts. Layouts follow the program sources of Gully CP-Swap
 * (Raydium CP-Swap fork: `PoolState` is `repr(C, packed)` zero-copy, `AmmConfig` and `GullyFeeSettings` are Anchor
 * borsh accounts) and Gully Launch (`Launch`, borsh). Every account starts with Anchor's 8-byte discriminator
 * (`sha256("account:<Name>")[0..8]`), checked before decoding.
 */
import { ByteReader, bytesEqual, hexToBytes, type SolanaAddress } from "./codec.js";

export const ACCOUNT_DISCRIMINATORS = {
  PoolState: "f7ede3f5d7c3de46",
  AmmConfig: "daf42168cbcb2b6f",
  GullyFeeSettings: "290d8533a368fc48",
  Launch: "903333a3ce55d526",
  KitSettings: "b514ef574727b5c2",
  Launchpad: "f71410f2cb26a9a0",
  Lock: "08ff24cad2163989",
  Distributor: "5a5ad99306208704",
  ClaimBitmap: "3d1994c4a4d041a9",
  Split: "a6fe8d2e17dd81c3",
  SplitToken: "4372503ba5cacfce",
} as const;

/** Account sizes, used as `dataSize` filters when listing program accounts. */
export const ACCOUNT_SIZES = { PoolState: 637, Launch: 269, GullyFeeSettings: 275, KitSettings: 114, Launchpad: 169, Lock: 203, Distributor: 281, Split: 770, SplitToken: 225 } as const;

const DEFAULT_PUBKEY = "11111111111111111111111111111111";

/** Rates on Solana are in millionths (1e6 = 100%), the same unit as the EVM pips. */
export const RATE_DENOMINATOR = 1_000_000;

function expectKind(data: Uint8Array, kind: keyof typeof ACCOUNT_DISCRIMINATORS): void {
  if (data.length < 8 || !bytesEqual(data.subarray(0, 8), hexToBytes(ACCOUNT_DISCRIMINATORS[kind]))) {
    throw new Error(`not a ${kind} account`);
  }
}

export interface SolanaPoolState {
  ammConfig: SolanaAddress;
  poolCreator: SolanaAddress;
  token0Vault: SolanaAddress;
  token1Vault: SolanaAddress;
  lpMint: SolanaAddress;
  token0Mint: SolanaAddress;
  token1Mint: SolanaAddress;
  token0Program: SolanaAddress;
  token1Program: SolanaAddress;
  observationKey: SolanaAddress;
  status: number;
  lpMintDecimals: number;
  mint0Decimals: number;
  mint1Decimals: number;
  lpSupply: bigint;
  protocolFeesToken0: bigint;
  protocolFeesToken1: bigint;
  fundFeesToken0: bigint;
  fundFeesToken1: bigint;
  openTime: bigint;
  creatorFeeOn: number;
  enableCreatorFee: boolean;
  creatorFeesToken0: bigint;
  creatorFeesToken1: bigint;
  /** Set when the Squads lowered this pool's trade fee (lower only). */
  gullyFeeOverride: bigint | null;
  /** status bit 2: swaps disabled. */
  swapDisabled: boolean;
}

export function decodePoolState(data: Uint8Array): SolanaPoolState {
  expectKind(data, "PoolState");
  const r = new ByteReader(data, 8);
  const ammConfig = r.pubkey(), poolCreator = r.pubkey(), token0Vault = r.pubkey(), token1Vault = r.pubkey(), lpMint = r.pubkey();
  const token0Mint = r.pubkey(), token1Mint = r.pubkey(), token0Program = r.pubkey(), token1Program = r.pubkey(), observationKey = r.pubkey();
  r.u8(); // auth_bump
  const status = r.u8(), lpMintDecimals = r.u8(), mint0Decimals = r.u8(), mint1Decimals = r.u8();
  const lpSupply = r.u64(), protocolFeesToken0 = r.u64(), protocolFeesToken1 = r.u64(), fundFeesToken0 = r.u64(), fundFeesToken1 = r.u64();
  const openTime = r.u64();
  r.u64(); // recent_epoch
  const creatorFeeOn = r.u8(), enableCreatorFee = r.bool();
  r.skip(6);
  const creatorFeesToken0 = r.u64(), creatorFeesToken1 = r.u64();
  const overrideOn = r.u64(), overrideRate = r.u64();
  return {
    ammConfig, poolCreator, token0Vault, token1Vault, lpMint, token0Mint, token1Mint, token0Program, token1Program, observationKey,
    status, lpMintDecimals, mint0Decimals, mint1Decimals, lpSupply, protocolFeesToken0, protocolFeesToken1, fundFeesToken0, fundFeesToken1,
    openTime, creatorFeeOn, enableCreatorFee, creatorFeesToken0, creatorFeesToken1,
    gullyFeeOverride: overrideOn === 1n ? overrideRate : null,
    swapDisabled: (status & 4) !== 0,
  };
}

export type SolanaLaunchStatus = "created" | "live" | "unknown";

export interface SolanaLaunch {
  status: SolanaLaunchStatus;
  taxBps: number;
  creator: SolanaAddress;
  mint: SolanaAddress;
  pool: SolanaAddress;
  ammConfig: SolanaAddress;
  seedLamports: bigint;
  creatorBuyLamports: bigint;
  creatorTokens: bigint;
  seedTaxBurned: bigint;
  creatorFeePaidLamports: bigint;
  taxPaidGully: bigint;
  taxPaidCreator: bigint;
  createdAt: number;
  /** The hosted launchpad this launch went through, or null for a launch on Gully's own (kre8) terms. */
  launchpad: SolanaAddress | null;
  /** Launch type id (see `SOLANA_LAUNCH_TYPES`). Records opened before the parity upgrade read 5 (Standard). */
  launchType: number;
  /** 0 = opened before the parity upgrade (always Standard). */
  recordVersion: number;
  /** The hosted launchpad's shares, fixed at open (bps). 0 for a kre8 launch. */
  tenantFeeShareBps: number;
  tenantTaxShareBps: number;
  /** Supply minted to an airdrop distributor at open (base units). */
  airdropTokens: bigint;
  tenantFeePaidLamports: bigint;
  taxPaidTenant: bigint;
}

export function decodeLaunch(data: Uint8Array): SolanaLaunch {
  expectKind(data, "Launch");
  const r = new ByteReader(data, 8);
  r.u8(); r.u8(); // bump, signer_bump
  const s = r.u8();
  const taxBps = r.u16();
  const creator = r.pubkey(), mint = r.pubkey(), pool = r.pubkey(), ammConfig = r.pubkey();
  const seedLamports = r.u64(), creatorBuyLamports = r.u64(), creatorTokens = r.u64(), seedTaxBurned = r.u64();
  const creatorFeePaidLamports = r.u64(), taxPaidGully = r.u64(), taxPaidCreator = r.u64();
  const createdAt = Number(r.i64());
  const launchpad = r.pubkey();
  const rawType = r.u8(), recordVersion = r.u8();
  const tenantFeeShareBps = r.u16(), tenantTaxShareBps = r.u16();
  r.skip(2);
  const airdropTokens = r.u64(), tenantFeePaidLamports = r.u64(), taxPaidTenant = r.u64();
  return {
    status: s === 1 ? "created" : s === 2 ? "live" : "unknown",
    taxBps, creator, mint, pool, ammConfig, seedLamports, creatorBuyLamports, creatorTokens, seedTaxBurned,
    creatorFeePaidLamports, taxPaidGully, taxPaidCreator, createdAt,
    launchpad: launchpad === DEFAULT_PUBKEY ? null : launchpad,
    launchType: recordVersion === 0 ? 5 : rawType,
    recordVersion, tenantFeeShareBps, tenantTaxShareBps, airdropTokens, tenantFeePaidLamports, taxPaidTenant,
  };
}

/** Gully Core's fee controller on Solana (the counterpart of FeeControllerV5). */
export interface SolanaFeeSettings {
  version: number;
  admin: SolanaAddress;
  treasury: SolanaAddress;
  builderFeeRate: number;
  kre8TradeFeeRate: number;
  kre8CreatorFeeRate: number;
  creatorTaxShareRate: number;
  launchFeeLamports: bigint;
  antiSnipeStartRate: number;
  antiSnipeDurationSeconds: number;
  /** The one pending raise, or null. */
  pending: { param: number; value: bigint; effectiveAt: number } | null;
}

export function decodeFeeSettings(data: Uint8Array): SolanaFeeSettings {
  expectKind(data, "GullyFeeSettings");
  const r = new ByteReader(data, 8);
  r.u8(); // bump
  const version = r.u8(), admin = r.pubkey(), treasury = r.pubkey();
  const builderFeeRate = Number(r.u64()), kre8TradeFeeRate = Number(r.u64()), kre8CreatorFeeRate = Number(r.u64()), creatorTaxShareRate = Number(r.u64());
  const launchFeeLamports = r.u64(), antiSnipeStartRate = Number(r.u64()), antiSnipeDurationSeconds = Number(r.u64());
  const param = r.u8(), value = r.u64(), effectiveAt = Number(r.i64());
  return {
    version, admin, treasury, builderFeeRate, kre8TradeFeeRate, kre8CreatorFeeRate, creatorTaxShareRate, launchFeeLamports,
    antiSnipeStartRate, antiSnipeDurationSeconds, pending: param === 255 ? null : { param, value, effectiveAt },
  };
}

/** Squads-owned caps on what a hosted launchpad may take (Gully Launch `KitSettings`). Lower at once, raise after the notice. */
export interface SolanaKitSettings {
  admin: SolanaAddress;
  maxTenantFeeShareBps: number;
  maxTenantTaxShareBps: number;
  maxTenantLaunchFeeLamports: bigint;
  /** The one pending raise, or null. */
  pending: { param: number; value: bigint; effectiveAt: number } | null;
}

export function decodeKitSettings(data: Uint8Array): SolanaKitSettings {
  expectKind(data, "KitSettings");
  const r = new ByteReader(data, 8);
  r.u8(); // bump
  const admin = r.pubkey();
  const maxTenantFeeShareBps = Number(r.u64()), maxTenantTaxShareBps = Number(r.u64()), maxTenantLaunchFeeLamports = r.u64();
  const param = r.u8(), value = r.u64(), effectiveAt = Number(r.i64());
  return { admin, maxTenantFeeShareBps, maxTenantTaxShareBps, maxTenantLaunchFeeLamports, pending: param === 255 ? null : { param, value, effectiveAt } };
}

/** A hosted launchpad (Gully Launch `Launchpad`): an outside builder's terms on a builder-tier config. Gully takes 0.30 % and nothing else there. */
export interface SolanaLaunchpad {
  authority: SolanaAddress;
  feeRecipient: SolanaAddress;
  ammConfig: SolanaAddress;
  /** The launchpad's share of the pool's creator fee and of the creator tax (bps). */
  feeShareBps: number;
  taxShareBps: number;
  /** Highest creator tax a launch here may set (bps). */
  maxTaxBps: number;
  /** Launch type ids this launchpad allows. */
  allowedTypes: number[];
  launchFeeLamports: bigint;
  active: boolean;
  launches: bigint;
  createdAt: number;
}

export function decodeLaunchpad(data: Uint8Array): SolanaLaunchpad {
  expectKind(data, "Launchpad");
  const r = new ByteReader(data, 8);
  r.u8(); // bump
  const authority = r.pubkey(), feeRecipient = r.pubkey(), ammConfig = r.pubkey();
  const feeShareBps = r.u16(), taxShareBps = r.u16(), maxTaxBps = r.u16();
  const mask = r.u8();
  const launchFeeLamports = r.u64(), active = r.bool(), launches = r.u64(), createdAt = Number(r.i64());
  const allowedTypes: number[] = [];
  for (let i = 0; i < 8; i++) if (mask & (1 << i)) allowedTypes.push(i);
  return { authority, feeRecipient, ammConfig, feeShareBps, taxShareBps, maxTaxBps, allowedTypes, launchFeeLamports, active, launches, createdAt };
}

/** A token or LP lock (Gully Core Lock). Extend-only; only the beneficiary withdraws, after `unlockAt`. */
export interface SolanaLock {
  kind: "token" | "lp" | "unknown";
  withdrawn: boolean;
  id: bigint;
  creator: SolanaAddress;
  beneficiary: SolanaAddress;
  mint: SolanaAddress;
  vault: SolanaAddress;
  amount: bigint;
  createdAt: number;
  unlockAt: number;
}

export function decodeLock(data: Uint8Array): SolanaLock {
  expectKind(data, "Lock");
  const r = new ByteReader(data, 8);
  r.u8(); // bump
  const k = r.u8(), withdrawn = r.bool(), id = r.u64();
  const creator = r.pubkey(), beneficiary = r.pubkey(), mint = r.pubkey(), vault = r.pubkey();
  const amount = r.u64(), createdAt = Number(r.i64()), unlockAt = Number(r.i64());
  return { kind: k === 0 ? "token" : k === 1 ? "lp" : "unknown", withdrawn, id, creator, beneficiary, mint, vault, amount, createdAt, unlockAt };
}

/** Same rule as the program: a lock opens at `unlockAt` (unix seconds). */
export function isLockUnlocked(lock: Pick<SolanaLock, "unlockAt">, nowSeconds: number): boolean {
  return nowSeconds >= lock.unlockAt;
}

/** A Merkle airdrop (Gully Core Airdrop `Distributor`). Unclaimed tokens go to `sweepTo` after `expiresAt`. */
export interface SolanaDistributor {
  base: SolanaAddress;
  creator: SolanaAddress;
  mint: SolanaAddress;
  vault: SolanaAddress;
  /** Merkle root, hex without 0x. */
  root: string;
  maxTotalClaim: bigint;
  maxNumNodes: number;
  numClaimed: number;
  totalClaimed: bigint;
  createdAt: number;
  expiresAt: number;
  sweepTo: SolanaAddress;
  totalSwept: bigint;
}

export function decodeDistributor(data: Uint8Array): SolanaDistributor {
  expectKind(data, "Distributor");
  const r = new ByteReader(data, 8);
  r.u8(); // bump
  const base = r.pubkey(), creator = r.pubkey(), mint = r.pubkey(), vault = r.pubkey();
  const root = Array.from(r.bytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  const maxTotalClaim = r.u64(), maxNumNodes = r.u32(), numClaimed = r.u32(), totalClaimed = r.u64();
  const createdAt = Number(r.i64()), expiresAt = Number(r.i64()), sweepTo = r.pubkey(), totalSwept = r.u64();
  return { base, creator, mint, vault, root, maxTotalClaim, maxNumNodes, numClaimed, totalClaimed, createdAt, expiresAt, sweepTo, totalSwept };
}

/** The claim bitmap of one distributor (`ClaimBitmap`): `isClaimed(index)` tells whether a leaf was claimed. */
export function decodeClaimBitmap(data: Uint8Array): { distributor: SolanaAddress; isClaimed(index: number): boolean } {
  expectKind(data, "ClaimBitmap");
  const r = new ByteReader(data, 8);
  const distributor = r.pubkey();
  const bits = r.bytes(r.u32());
  return { distributor, isClaimed: (index: number) => index >= 0 && index >> 3 < bits.length && (bits[index >> 3]! & (1 << (index & 7))) !== 0 };
}

/** Most recipients one split holds. */
export const SPLIT_MAX_RECIPIENTS = 16;

/** A fixed-share split (Gully Core Split): recipients pull their share of the SOL (and tokens) sent to it. */
export interface SolanaSplit {
  id: bigint;
  creator: SolanaAddress;
  createdAt: number;
  recipients: Array<{ recipient: SolanaAddress; shareBps: number; solPaid: bigint }>;
  solPaidTotal: bigint;
}

export function decodeSplit(data: Uint8Array): SolanaSplit {
  expectKind(data, "Split");
  const r = new ByteReader(data, 8);
  r.u8(); // bump
  const count = Math.min(r.u8(), SPLIT_MAX_RECIPIENTS), id = r.u64(), creator = r.pubkey(), createdAt = Number(r.i64());
  const keys: SolanaAddress[] = [], shares: number[] = [], paid: bigint[] = [];
  for (let i = 0; i < SPLIT_MAX_RECIPIENTS; i++) keys.push(r.pubkey());
  for (let i = 0; i < SPLIT_MAX_RECIPIENTS; i++) shares.push(r.u16());
  for (let i = 0; i < SPLIT_MAX_RECIPIENTS; i++) paid.push(r.u64());
  const solPaidTotal = r.u64();
  return { id, creator, createdAt, solPaidTotal, recipients: keys.slice(0, count).map((recipient, i) => ({ recipient, shareBps: shares[i]!, solPaid: paid[i]! })) };
}
