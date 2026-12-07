// SPDX-License-Identifier: MIT
/**
 * Market reads for a Gully CP-Swap pool on Solana (DEVNET ONLY): the price history the pool's own observation account
 * keeps (time-weighted, from chain), the pool's latest swaps (from its transactions) and a Token-2022 coin's name and
 * symbol (the metadata extension). Everything is read from the chain; nothing is invented when a read fails.
 */
import { ByteReader, base64Decode, type SolanaAddress } from "./codec.js";
import type { SolanaRpc } from "./client.js";

export const OBSERVATION_NUM = 100;

export interface SolanaObservation {
  readonly t: number;
  /** Cumulative price of token 0 in token 1 (raw units), x2^32, summed over seconds. */
  readonly cum0: bigint;
  readonly cum1: bigint;
}

/** The pool's observation ring buffer (Gully CP-Swap ObservationState), oldest first, empty slots dropped. */
export function decodeObservationState(data: Uint8Array): { pool: SolanaAddress; observations: SolanaObservation[] } {
  const r = new ByteReader(data, 8);
  r.u8();
  const index = r.u16();
  const pool = r.pubkey();
  const all: SolanaObservation[] = [];
  for (let i = 0; i < OBSERVATION_NUM; i++) {
    const t = Number(r.u64());
    const lo0 = r.u64(), hi0 = r.u64(), lo1 = r.u64(), hi1 = r.u64();
    all.push({ t, cum0: (hi0 << 64n) | lo0, cum1: (hi1 << 64n) | lo1 });
  }
  const ordered = [...all.slice(index + 1), ...all.slice(0, index + 1)].filter((o) => o.t > 0);
  return { pool, observations: ordered };
}

export interface SolanaPricePoint {
  /** End of the interval, unix seconds. */
  readonly t: number;
  /** Price of token 0 in token 1, in whole units (decimals applied), time-weighted over the interval. */
  readonly price0: number;
}

/** Time-weighted prices between consecutive observations (decimals of token 0 and 1 applied). */
export function priceSeriesFromObservations(obs: readonly SolanaObservation[], dec0: number, dec1: number): SolanaPricePoint[] {
  const out: SolanaPricePoint[] = [];
  for (let i = 1; i < obs.length; i++) {
    const a = obs[i - 1]!, b = obs[i]!;
    const dt = b.t - a.t;
    if (dt <= 0 || b.cum0 < a.cum0) continue;
    const raw = Number(b.cum0 - a.cum0) / dt / 2 ** 32;
    out.push({ t: b.t, price0: raw * 10 ** (dec0 - dec1) });
  }
  return out;
}

export async function readObservationState(rpc: SolanaRpc, observation: SolanaAddress) {
  const r = await rpc.call<{ value: { data: [string, string] } | null }>("getAccountInfo", [observation, { encoding: "base64", commitment: "confirmed" }]);
  return r.value ? decodeObservationState(base64Decode(r.value.data[0])) : null;
}

export interface SolanaSwap {
  readonly signature: string;
  readonly at: number;
  readonly side: "buy" | "sell";
  /** Coin units moved (whole tokens). */
  readonly tokens: number;
  /** SOL moved (whole SOL). */
  readonly sol: number;
  readonly owner: SolanaAddress;
}

interface TokenBal { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }
interface ParsedTx { blockTime: number | null; meta: { err: unknown; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[]; logMessages?: string[] } | null }

/**
 * The pool's latest swaps: its signatures, then each transaction's token balance changes for the pool's two vaults.
 * A buy moves SOL into the pool's WSOL vault and coins out of the coin vault. One request in flight (the public
 * devnet RPC rejects bursts); a transaction that cannot be read is skipped, never guessed.
 */
export async function readRecentSwaps(rpc: SolanaRpc, args: { pool: SolanaAddress; /** The pool vaults' owner (poolAddresses().authority). */ authority: SolanaAddress; coinMint: SolanaAddress; wsolMint: SolanaAddress; limit?: number }): Promise<SolanaSwap[]> {
  const isVault = (b: TokenBal) => b.owner === args.authority;
  const sigs = await rpc.call<Array<{ signature: string; blockTime: number | null; err: unknown }>>("getSignaturesForAddress", [args.pool, { limit: args.limit ?? 10, commitment: "confirmed" }]);
  const out: SolanaSwap[] = [];
  for (const s of sigs) {
    if (s.err) continue;
    let tx: ParsedTx | null = null;
    try {
      tx = await rpc.call<ParsedTx | null>("getTransaction", [s.signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    } catch { continue; }
    if (!tx?.meta || tx.meta.err) continue;
    if (!(tx.meta.logMessages ?? []).some((l) => l.includes("Instruction: SwapBase"))) continue;
    const delta = (mint: string) => {
      const vaultPre = (tx!.meta!.preTokenBalances ?? []).find((b) => b.mint === mint && isVault(b));
      const vaultPost = (tx!.meta!.postTokenBalances ?? []).find((b) => b.mint === mint && vaultPre && b.accountIndex === vaultPre.accountIndex);
      if (!vaultPre || !vaultPost) return null;
      return { d: Number(BigInt(vaultPost.uiTokenAmount.amount) - BigInt(vaultPre.uiTokenAmount.amount)), dec: vaultPre.uiTokenAmount.decimals };
    };
    const coin = delta(args.coinMint), sol = delta(args.wsolMint);
    if (!coin || !sol || coin.d === 0) continue;
    const trader = (tx.meta.postTokenBalances ?? []).find((b) => b.mint === args.coinMint && b.owner && !isVault(b))?.owner ?? "";
    out.push({
      signature: s.signature,
      at: tx.blockTime ?? s.blockTime ?? 0,
      side: coin.d < 0 ? "buy" : "sell",
      tokens: Math.abs(coin.d) / 10 ** coin.dec,
      sol: Math.abs(sol.d) / 10 ** sol.dec,
      owner: trader,
    });
  }
  return out;
}

/** Name and symbol from a Token-2022 mint's metadata extension (type 19), or null when it has none. */
export function decodeToken2022Metadata(data: Uint8Array): { name: string; symbol: string; uri: string } | null {
  if (data.length <= 166 || data[165] !== 1) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 166;
  const dec = new TextDecoder();
  while (o + 4 <= data.length) {
    const type = dv.getUint16(o, true), len = dv.getUint16(o + 2, true);
    o += 4;
    if (type === 19) {
      let p = o + 64;
      const str = () => { const n = dv.getUint32(p, true); p += 4; const s = dec.decode(data.subarray(p, p + n)); p += n; return s; };
      return { name: str(), symbol: str(), uri: str() };
    }
    if (type === 0 && len === 0) break;
    o += len;
  }
  return null;
}

export async function readTokenMetadata(rpc: SolanaRpc, mint: SolanaAddress) {
  const r = await rpc.call<{ value: { data: [string, string] } | null }>("getAccountInfo", [mint, { encoding: "base64", commitment: "confirmed" }]);
  return r.value ? decodeToken2022Metadata(base64Decode(r.value.data[0])) : null;
}
