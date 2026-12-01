// SPDX-License-Identifier: MIT
/**
 * Solana transaction plumbing without a Solana library: program-derived addresses, associated token accounts,
 * Borsh-style argument encoding, legacy messages and transactions, ed25519 keys through WebCrypto (Node 20+,
 * current browsers) and the RPC calls a send needs. The same code runs in Node and in browsers (no Buffer).
 *
 * Only what Gully Core's devnet programs need: legacy transactions (no lookup tables), the System, SPL Token,
 * Token-2022, Associated Token and Compute Budget instructions a launch or a swap uses.
 */
import { sha256 } from "viem";

import { base58Decode, base58Encode, type SolanaAddress } from "./codec.js";
import type { SolanaRpc } from "./client.js";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const NATIVE_MINT = "So11111111111111111111111111111111111111112";

/** One account an instruction reads or writes. */
export interface SolanaAccountMeta {
  readonly address: SolanaAddress;
  readonly signer: boolean;
  readonly writable: boolean;
}

/** One instruction: the program, its accounts in the program's order, and the encoded arguments. */
export interface SolanaInstruction {
  readonly programId: SolanaAddress;
  readonly accounts: readonly SolanaAccountMeta[];
  readonly data: Uint8Array;
}

export const ro = (address: SolanaAddress): SolanaAccountMeta => ({ address, signer: false, writable: false });
export const rw = (address: SolanaAddress): SolanaAccountMeta => ({ address, signer: false, writable: true });
export const signerRw = (address: SolanaAddress): SolanaAccountMeta => ({ address, signer: true, writable: true });
export const signerRo = (address: SolanaAddress): SolanaAccountMeta => ({ address, signer: true, writable: false });

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);
const sha = (b: Uint8Array): Uint8Array => sha256(b, "bytes");

// ---------------------------------------------------------------- ed25519 point check (for PDAs)

const P = 2n ** 255n - 19n;
const mod = (a: bigint) => ((a % P) + P) % P;
function pow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b = mod(b);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
const D = mod(-121665n * pow(121666n, P - 2n));

/** True when the 32 bytes decode to a point on the ed25519 curve (a PDA must NOT be on the curve). */
export function isOnCurve(b: Uint8Array): boolean {
  if (b.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? b[i]! & 0x7f : b[i]!);
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  // x = u v^3 (u v^7)^((p-5)/8): a square root of u/v exists exactly when v x^2 = ±u
  const v3 = (v * v * v) % P;
  const x = (u * v3 % P) * pow((u * ((v3 * v3 % P) * v % P)) % P, (P - 5n) / 8n) % P;
  const vx2 = (v * ((x * x) % P)) % P;
  return vx2 === u || vx2 === mod(-u);
}

export type Seed = Uint8Array | string;
const seedBytes = (s: Seed) => (typeof s === "string" ? bytes(s) : s);

/** Address of a program for the given seeds and bump, or null when it lands on the curve. */
export function createProgramAddress(seeds: readonly Seed[], programId: SolanaAddress): SolanaAddress | null {
  const sb = seeds.map(seedBytes);
  if (sb.length > 16 || sb.some((b) => b.length > 32)) throw new Error("at most 16 seeds of at most 32 bytes");
  const parts = [...sb, key(programId), bytes("ProgramDerivedAddress")];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  const h = sha(all);
  return isOnCurve(h) ? null : base58Encode(h);
}

/** `findProgramAddressSync`: the first bump from 255 down whose address is off the curve. */
export function findProgramAddress(seeds: readonly Seed[], programId: SolanaAddress): [SolanaAddress, number] {
  for (let bump = 255; bump >= 0; bump--) {
    const a = createProgramAddress([...seeds, Uint8Array.of(bump)], programId);
    if (a) return [a, bump];
  }
  throw new Error("no program address found");
}

export const pda = (seeds: readonly Seed[], programId: SolanaAddress): SolanaAddress => findProgramAddress(seeds, programId)[0];
export const key = (a: SolanaAddress): Uint8Array => base58Decode(a).length === 32 ? base58Decode(a) : pad32(base58Decode(a));
function pad32(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  out.set(b, 32 - b.length);
  return out;
}

/** The associated token account of `owner` for `mint` under `tokenProgram` (classic SPL by default). */
export function associatedTokenAddress(mint: SolanaAddress, owner: SolanaAddress, tokenProgram: SolanaAddress = TOKEN_PROGRAM): SolanaAddress {
  return pda([key(owner), key(tokenProgram), key(mint)], ASSOCIATED_TOKEN_PROGRAM);
}

/** Pools sort their two mints by raw bytes: token 0 is the smaller. */
export function sortMints(a: SolanaAddress, b: SolanaAddress): [SolanaAddress, SolanaAddress] {
  const x = key(a), y = key(b);
  for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? [a, b] : [b, a];
  return [a, b];
}

// ---------------------------------------------------------------- argument encoding

/** Little-endian Borsh writer for instruction arguments. */
export class BorshWriter {
  private parts: number[] = [];
  u8(v: number): this { this.parts.push(v & 0xff); return this; }
  bool(v: boolean): this { return this.u8(v ? 1 : 0); }
  u16(v: number): this { return this.u8(v).u8(v >> 8); }
  u32(v: number): this { for (let i = 0; i < 4; i++) this.u8(Number((BigInt(v) >> BigInt(8 * i)) & 0xffn)); return this; }
  u64(v: bigint | number): this {
    let x = BigInt(v);
    if (x < 0n || x > 0xffffffffffffffffn) throw new Error(`u64 out of range: ${v}`);
    for (let i = 0; i < 8; i++) { this.u8(Number(x & 0xffn)); x >>= 8n; }
    return this;
  }
  i64(v: bigint | number): this { return this.u64(BigInt.asUintN(64, BigInt(v))); }
  raw(b: Uint8Array): this { for (const x of b) this.parts.push(x); return this; }
  pubkey(a: SolanaAddress): this { return this.raw(key(a)); }
  string(s: string): this { const b = bytes(s); return this.u32(b.length).raw(b); }
  vec<T>(items: readonly T[], each: (w: this, item: T) => void): this { this.u32(items.length); for (const it of items) each(this, it); return this; }
  bytes(): Uint8Array { return Uint8Array.from(this.parts); }
}

/** Anchor's instruction discriminator: the first 8 bytes of sha256("global:<name>"). */
export function anchorDiscriminator(name: string): Uint8Array {
  return sha(bytes(`global:${name}`)).slice(0, 8);
}

/** Discriminator + Borsh arguments. */
export function anchorData(name: string, write?: (w: BorshWriter) => void): Uint8Array {
  const w = new BorshWriter().raw(anchorDiscriminator(name));
  write?.(w);
  return w.bytes();
}

// ---------------------------------------------------------------- native instructions

export function computeUnitLimitIx(units: number): SolanaInstruction {
  return { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: new BorshWriter().u8(2).u32(units).bytes() };
}

export function computeUnitPriceIx(microLamports: bigint | number): SolanaInstruction {
  return { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: new BorshWriter().u8(3).u64(microLamports).bytes() };
}

export function transferSolIx(from: SolanaAddress, to: SolanaAddress, lamports: bigint | number): SolanaInstruction {
  return { programId: SYSTEM_PROGRAM, accounts: [signerRw(from), rw(to)], data: new BorshWriter().u32(2).u64(lamports).bytes() };
}

/** CreateIdempotent: creates the associated token account unless it exists. */
export function createAtaIdempotentIx(payer: SolanaAddress, owner: SolanaAddress, mint: SolanaAddress, tokenProgram: SolanaAddress = TOKEN_PROGRAM): SolanaInstruction {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [signerRw(payer), rw(associatedTokenAddress(mint, owner, tokenProgram)), ro(owner), ro(mint), ro(SYSTEM_PROGRAM), ro(tokenProgram)],
    data: Uint8Array.of(1),
  };
}

/** SyncNative: the WSOL account's token amount follows its lamports. */
export function syncNativeIx(account: SolanaAddress): SolanaInstruction {
  return { programId: TOKEN_PROGRAM, accounts: [rw(account)], data: Uint8Array.of(17) };
}

/** CloseAccount: returns a WSOL account's lamports (unwraps SOL) to `to`. */
export function closeAccountIx(account: SolanaAddress, to: SolanaAddress, owner: SolanaAddress, tokenProgram: SolanaAddress = TOKEN_PROGRAM): SolanaInstruction {
  return { programId: tokenProgram, accounts: [rw(account), rw(to), signerRo(owner)], data: Uint8Array.of(9) };
}

/** TransferChecked (SPL Token and Token-2022): moves `amount` from the owner's token account. */
export function transferCheckedIx(args: { source: SolanaAddress; mint: SolanaAddress; destination: SolanaAddress; owner: SolanaAddress; amount: bigint; decimals: number; tokenProgram?: SolanaAddress }): SolanaInstruction {
  return {
    programId: args.tokenProgram ?? TOKEN_PROGRAM,
    accounts: [rw(args.source), ro(args.mint), rw(args.destination), signerRo(args.owner)],
    data: new BorshWriter().u8(12).u64(args.amount).u8(args.decimals).bytes(),
  };
}

/** Instructions that wrap `lamports` of SOL into the owner's WSOL account (created if needed). */
export function wrapSolIxs(owner: SolanaAddress, lamports: bigint | number): SolanaInstruction[] {
  const ata = associatedTokenAddress(NATIVE_MINT, owner);
  return [createAtaIdempotentIx(owner, owner, NATIVE_MINT), transferSolIx(owner, ata, lamports), syncNativeIx(ata)];
}

// ---------------------------------------------------------------- legacy messages and transactions

function compactU16(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    if (v === 0) { out.push(b); return out; }
    b |= 0x80;
    out.push(b);
  }
}

export interface CompiledMessage {
  /** The serialized message (what every signer signs). */
  readonly message: Uint8Array;
  /** Signer addresses in signature order (the fee payer first). */
  readonly signers: readonly SolanaAddress[];
}

/** Compiles a legacy message: fee payer first, then writable signers, read-only signers, writable, read-only. */
export function compileMessage(args: { readonly feePayer: SolanaAddress; readonly recentBlockhash: string; readonly instructions: readonly SolanaInstruction[] }): CompiledMessage {
  const metas = new Map<SolanaAddress, { signer: boolean; writable: boolean; order: number }>();
  let order = 0;
  const add = (a: SolanaAddress, signer: boolean, writable: boolean) => {
    const m = metas.get(a);
    if (m) { m.signer ||= signer; m.writable ||= writable; }
    else metas.set(a, { signer, writable, order: order++ });
  };
  add(args.feePayer, true, true);
  for (const ix of args.instructions) {
    for (const a of ix.accounts) add(a.address, a.signer, a.writable);
    add(ix.programId, false, false);
  }
  const rank = (a: SolanaAddress, m: { signer: boolean; writable: boolean }) => (a === args.feePayer ? -1 : m.signer ? (m.writable ? 0 : 1) : m.writable ? 2 : 3);
  const keys = [...metas.entries()].sort((x, y) => rank(x[0], x[1]) - rank(y[0], y[1]) || x[1].order - y[1].order);
  const index = new Map(keys.map(([a], i) => [a, i]));
  const signers = keys.filter(([, m]) => m.signer).map(([a]) => a);
  const roSigned = keys.filter(([, m]) => m.signer && !m.writable).length;
  const roUnsigned = keys.filter(([, m]) => !m.signer && !m.writable).length;
  const out: number[] = [signers.length, roSigned, roUnsigned, ...compactU16(keys.length)];
  for (const [a] of keys) out.push(...key(a));
  out.push(...base58Decode(args.recentBlockhash).length === 32 ? base58Decode(args.recentBlockhash) : pad32(base58Decode(args.recentBlockhash)));
  out.push(...compactU16(args.instructions.length));
  for (const ix of args.instructions) {
    out.push(index.get(ix.programId)!, ...compactU16(ix.accounts.length), ...ix.accounts.map((a) => index.get(a.address)!), ...compactU16(ix.data.length), ...ix.data);
  }
  return { message: Uint8Array.from(out), signers };
}

/** A wire transaction: the signatures (64 zero bytes where a signer has not signed yet) and the message. */
export function serializeTransaction(m: CompiledMessage, signatures: ReadonlyMap<SolanaAddress, Uint8Array> = new Map()): Uint8Array {
  const out: number[] = [...compactU16(m.signers.length)];
  for (const s of m.signers) out.push(...(signatures.get(s) ?? new Uint8Array(64)));
  out.push(...m.message);
  return Uint8Array.from(out);
}

/** Reads the signatures and message back out of a wire transaction (e.g. what a wallet returned). */
export function parseTransaction(tx: Uint8Array): { signatures: Uint8Array[]; message: Uint8Array } {
  let o = 0, n = 0, shift = 0;
  for (;;) { const b = tx[o++]!; n |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; }
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < n; i++) { signatures.push(tx.slice(o, o + 64)); o += 64; }
  return { signatures, message: tx.slice(o) };
}

/** Puts one signer's signature into a wire transaction (same message). */
export function addSignature(tx: Uint8Array, m: CompiledMessage, signer: SolanaAddress, signature: Uint8Array): Uint8Array {
  const i = m.signers.indexOf(signer);
  if (i < 0) throw new Error(`${signer} is not a signer of this transaction`);
  if (signature.length !== 64) throw new Error("ed25519 signatures are 64 bytes");
  const out = tx.slice();
  const pre = compactU16(m.signers.length).length;
  out.set(signature, pre + i * 64);
  return out;
}

// ---------------------------------------------------------------- local keys (WebCrypto ed25519)

/** A key that signs inside this process (a new mint, a distributor base): never a user's wallet. */
export interface SolanaLocalKeypair {
  readonly address: SolanaAddress;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/** The WebCrypto calls used here (typed locally: the package builds without the DOM library). */
export interface SubtleEd25519 {
  generateKey(alg: { name: "Ed25519" }, extractable: boolean, usages: string[]): Promise<{ publicKey: unknown; privateKey: unknown }>;
  exportKey(format: "raw", key: unknown): Promise<ArrayBuffer>;
  importKey(format: "pkcs8" | "raw", data: Uint8Array, alg: { name: "Ed25519" }, extractable: boolean, usages: string[]): Promise<unknown>;
  sign(alg: { name: "Ed25519" }, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

export function webCryptoSubtle(): SubtleEd25519 {
  const subtle = (globalThis as unknown as { crypto?: { subtle?: SubtleEd25519 } }).crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto is not available here");
  return subtle;
}

/** A fresh ed25519 key from WebCrypto (Node 20+, current browsers). Not extractable. */
export async function generateSolanaKeypair(): Promise<SolanaLocalKeypair> {
  const subtle = webCryptoSubtle();
  const kp = await subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const raw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  return { address: base58Encode(raw), sign: async (message) => new Uint8Array(await subtle.sign({ name: "Ed25519" }, kp.privateKey, message)) };
}

// ---------------------------------------------------------------- RPC for a send

export async function getLatestBlockhash(rpc: SolanaRpc): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const r = await rpc.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
  return r.value;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export function base64Encode(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (i + 1 < b.length ? B64[(n >> 6) & 63]! : "=") + (i + 2 < b.length ? B64[n & 63]! : "=");
  }
  return s;
}

/** Sends a fully signed wire transaction; returns its signature. */
export async function sendRawTransaction(rpc: SolanaRpc, tx: Uint8Array): Promise<string> {
  return rpc.call<string>("sendTransaction", [base64Encode(tx), { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }]);
}

export interface SimulationResult { readonly err: unknown; readonly logs: readonly string[]; readonly unitsConsumed: number | null }

/** Simulates without signatures (sigVerify off, fresh blockhash): what a wallet's preview would show. */
export async function simulateTransaction(rpc: SolanaRpc, tx: Uint8Array): Promise<SimulationResult> {
  const r = await rpc.call<{ value: { err: unknown; logs: string[] | null; unitsConsumed?: number } }>("simulateTransaction", [
    base64Encode(tx),
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" },
  ]);
  return { err: r.value.err, logs: r.value.logs ?? [], unitsConsumed: r.value.unitsConsumed ?? null };
}

/** Waits until the signature is confirmed (or failed); throws on a failed transaction or after `timeoutMs`. */
export async function confirmSignature(rpc: SolanaRpc, signature: string, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await rpc.call<{ value: Array<{ err: unknown; confirmationStatus: string | null } | null> }>("getSignatureStatuses", [[signature]]);
    const s = r.value[0];
    if (s?.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(s.err)}`);
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`transaction ${signature} not confirmed in ${Math.round(timeoutMs / 1000)} s`);
}
