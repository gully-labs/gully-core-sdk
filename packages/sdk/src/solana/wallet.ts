// SPDX-License-Identifier: MIT
/**
 * Signing and sending a plan (write.ts). A user's wallet signs through Wallet Standard (Phantom, Solflare, Backpack and
 * any wallet that registers `solana:signTransaction` or `solana:signAndSendTransaction`); this module never sees a
 * user's key. Local keys (a new mint, a distributor base) sign the same message in-process through WebCrypto.
 *
 *   const signer = walletStandardSigner(wallet, wallet.accounts[0], "solana:devnet");
 *   const { signature } = await sendPlan(rpc, signer, buildBuy({ deployment, owner: signer.address, ... }));
 */
import { base58Encode, type SolanaAddress } from "./codec.js";
import type { SolanaRpc } from "./client.js";
import type { SolanaTxPlan } from "./write.js";
import {
  addSignature,
  compileMessage,
  computeUnitLimitIx,
  confirmSignature,
  getLatestBlockhash,
  parseTransaction,
  sendRawTransaction,
  serializeTransaction,
  simulateTransaction,
  type SimulationResult,
  webCryptoSubtle,
  type SolanaLocalKeypair,
} from "./tx.js";

/** Something that signs for one address: a Wallet Standard account, or a local key (bots, tests). */
export interface SolanaSigner {
  readonly address: SolanaAddress;
  /** Signs the wire transaction and returns it signed (other signatures kept). */
  signTransaction?(tx: Uint8Array): Promise<Uint8Array>;
  /** Signs and sends; returns the base58 signature. Used when the wallet has no signTransaction. */
  signAndSendTransaction?(tx: Uint8Array): Promise<string>;
}

/** The Wallet Standard shapes this module uses (structural; no @wallet-standard dependency). */
export interface WalletStandardAccountLike { readonly address: string; readonly chains?: readonly string[] }
export interface WalletStandardLike {
  readonly name: string;
  readonly features: Record<string, unknown>;
  readonly accounts: readonly WalletStandardAccountLike[];
}
type SignTx = { signTransaction(...inputs: Array<{ account: WalletStandardAccountLike; transaction: Uint8Array; chain?: string }>): Promise<Array<{ signedTransaction: Uint8Array }>> };
type SignAndSend = { signAndSendTransaction(...inputs: Array<{ account: WalletStandardAccountLike; transaction: Uint8Array; chain: string }>): Promise<Array<{ signature: Uint8Array }>> };

export type SolanaChainId = "solana:devnet" | "solana:mainnet" | "solana:testnet" | "solana:localnet";

/** A Wallet Standard wallet's account as a signer. Mainnet is refused while Gully Core is devnet only. */
export function walletStandardSigner(wallet: WalletStandardLike, account: WalletStandardAccountLike, chain: SolanaChainId = "solana:devnet"): SolanaSigner {
  if (chain === "solana:mainnet") throw new Error("Gully Core on Solana is devnet only");
  const sign = wallet.features["solana:signTransaction"] as SignTx | undefined;
  const send = wallet.features["solana:signAndSendTransaction"] as SignAndSend | undefined;
  if (!sign && !send) throw new Error(`${wallet.name} cannot sign Solana transactions`);
  const out: { address: string; signTransaction?: (tx: Uint8Array) => Promise<Uint8Array>; signAndSendTransaction?: (tx: Uint8Array) => Promise<string> } = { address: account.address };
  if (sign) out.signTransaction = async (transaction) => (await sign.signTransaction({ account, transaction, chain }))[0]!.signedTransaction;
  if (send) out.signAndSendTransaction = async (transaction) => base58Encode((await send.signAndSendTransaction({ account, transaction, chain }))[0]!.signature);
  return out;
}

/** True for a Wallet Standard wallet that can sign Solana transactions on `chain`. */
export function isSolanaWallet(w: WalletStandardLike, chain: SolanaChainId = "solana:devnet"): boolean {
  const can = "solana:signTransaction" in w.features || "solana:signAndSendTransaction" in w.features;
  const onChain = w.accounts.length === 0 || w.accounts.some((a) => !a.chains || a.chains.includes(chain));
  return can && onChain && "standard:connect" in w.features;
}

/** A local key as a signer (bots, tests). */
export function localKeypairSigner(kp: SolanaLocalKeypair): SolanaSigner {
  return {
    address: kp.address,
    async signTransaction(tx) {
      const { message } = parseTransaction(tx);
      const m = { message, signers: signersOf(tx) };
      return addSignature(tx, m, kp.address, await kp.sign(message));
    },
  };
}

/** A key from a 64-byte Solana secret (seed + public key), signing through WebCrypto. For server-side bots only. */
export async function keypairFromSecretKey(secret: Uint8Array): Promise<SolanaLocalKeypair> {
  if (secret.length !== 64) throw new Error("a Solana secret key is 64 bytes");
  const pkcs8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20, ...secret.slice(0, 32)]);
  const subtle = webCryptoSubtle();
  const k = await subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  const address = base58Encode(secret.slice(32));
  return { address, sign: async (m) => new Uint8Array(await subtle.sign({ name: "Ed25519" }, k, m)) };
}

/** The signer addresses of a wire transaction, read from its message header and account list. */
function signersOf(tx: Uint8Array): SolanaAddress[] {
  const { message } = parseTransaction(tx);
  const n = message[0]!;
  let o = 3, count = 0, shift = 0;
  for (;;) { const b = message[o++]!; count |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; }
  const out: SolanaAddress[] = [];
  for (let i = 0; i < Math.min(n, count); i++) out.push(base58Encode(message.slice(o + i * 32, o + i * 32 + 32)));
  return out;
}

/** Builds the wire transaction for a plan, signed by its local keys only (the wallet signs next). */
export async function preparePlan(rpc: SolanaRpc, feePayer: SolanaAddress, plan: SolanaTxPlan): Promise<{ tx: Uint8Array; lastValidBlockHeight: number }> {
  const { blockhash, lastValidBlockHeight } = await getLatestBlockhash(rpc);
  const instructions = plan.computeUnits ? [computeUnitLimitIx(plan.computeUnits), ...plan.instructions] : [...plan.instructions];
  const m = compileMessage({ feePayer, recentBlockhash: blockhash, instructions });
  let tx = serializeTransaction(m);
  for (const k of plan.localSigners) tx = addSignature(tx, m, k.address, await k.sign(m.message));
  return { tx, lastValidBlockHeight };
}

/** What the plan would do now, without signatures (a preview; also the SDK's devnet check of the plans). */
export async function simulatePlan(rpc: SolanaRpc, feePayer: SolanaAddress, plan: SolanaTxPlan): Promise<SimulationResult> {
  const { tx } = await preparePlan(rpc, feePayer, plan);
  return simulateTransaction(rpc, tx);
}

/** Signs a plan with the wallet (and its local keys), sends it and waits for confirmation. */
export async function sendPlan(rpc: SolanaRpc, signer: SolanaSigner, plan: SolanaTxPlan, o: { timeoutMs?: number } = {}): Promise<{ signature: string }> {
  const { tx } = await preparePlan(rpc, signer.address, plan);
  let signature: string;
  if (signer.signTransaction) {
    const signed = await signer.signTransaction(tx);
    const { signatures } = parseTransaction(signed);
    if (!signatures[0] || signatures[0].every((b) => b === 0)) throw new Error("the wallet returned an unsigned transaction");
    signature = await sendRawTransaction(rpc, signed);
  } else if (signer.signAndSendTransaction) {
    signature = await signer.signAndSendTransaction(tx);
  } else throw new Error("signer cannot sign");
  await confirmSignature(rpc, signature, o.timeoutMs);
  return { signature };
}

/** Sends plans one after another (a launch is two: create the coin, then open trading). */
export async function sendPlans(rpc: SolanaRpc, signer: SolanaSigner, plans: readonly SolanaTxPlan[], onStep?: (i: number, label: string, signature: string) => void): Promise<string[]> {
  const out: string[] = [];
  for (const [i, p] of plans.entries()) {
    const { signature } = await sendPlan(rpc, signer, p);
    out.push(signature);
    onStep?.(i, p.label, signature);
  }
  return out;
}

