// SPDX-License-Identifier: MIT
/**
 * One or more transactions, simulated, then printed or signed.
 *
 * A step marked `afterPrevious` depends on the one before it having landed (a `createDrop` needs the
 * `approve` first). In --print mode it cannot be simulated yet and says so; with a keystore it is
 * simulated immediately before it is sent, after its predecessor mined. Nothing is sent that did not
 * simulate, and a confirmation (typed, unless --yes) comes before the first send.
 *
 * `assertMayWrite` is the one gate before a signature: a chain with no deployment is refused, and on a
 * mainnet --yes counts only when the network was named on this command line, so a default in the config
 * can never turn a script into a mainnet write.
 *
 * With `--safe-batch <file>` the sender is a Safe. Every step is simulated from the Safe as usual, no key is
 * unlocked, nothing is sent, and the steps are written in order as one Safe Transaction Builder file for
 * the Safe's owners to load and sign. A step that would revert stops the flow and no file is written.
 */

import { doNotQueueHits } from "@gullylabs/core-sdk/safe";
import { getAddress, parseEventLogs, type Abi, type Hex } from "viem";

import { ui } from "./brand.js";
import { requireDeployment, type ChainContext } from "./chain.js";
import { currentCommand } from "./command.js";
import type { Output } from "./output.js";
import { askTypedConfirmation } from "./prompt.js";
import { batchTxsSoFar, buildSafeBatch, recordSafeBatch, writeSafeBatch, type WrittenSafeBatch } from "./safeBatch.js";
import { canSend, receiptJson, renderTx, send, simulate, type PreparedTx, type Signer } from "./tx.js";
import { EXIT, UserError } from "../util/log.js";

export interface FlowTx {
  readonly label: string;
  readonly tx: PreparedTx;
  readonly afterPrevious?: boolean;
}

export interface FlowConfirm {
  readonly prompting: boolean;
  readonly yes: boolean;
  readonly what: string;
  readonly expected: string;
}

export interface FlowSent {
  readonly label: string;
  readonly hash: Hex;
  readonly receipt: Record<string, unknown>;
  readonly events: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
}

export interface FlowResult {
  readonly ok: boolean;
  readonly simulations: readonly { readonly label: string; readonly ok: boolean | null; readonly error?: string }[];
  readonly sent: readonly FlowSent[];
  /** The user declined at the confirmation. */
  readonly cancelled?: true;
  /** --safe-batch: the Transaction Builder file these steps were written to. Nothing was sent. */
  readonly safeBatch?: WrittenSafeBatch;
}

/** The exit code for a flow's outcome: a revert is 4, a declined confirmation is 130. */
export function flowExit(r: FlowResult): number {
  if (r.ok) return EXIT.OK;
  return r.cancelled === true ? EXIT.CANCELLED : EXIT.SIMULATION;
}

/** The last gate before a key is touched. Throws rather than returns. */
export function assertMayWrite(ctx: ChainContext, yes: boolean): void {
  requireDeployment(ctx);
  if (ctx.isMainnet && yes && currentCommand()?.chainNamed !== true) {
    throw new UserError(`--yes on ${ctx.name} needs the network named on the command line`, `add --network ${ctx.chainId}: a mainnet write is never taken from a default`, EXIT.REFUSED);
  }
}

/** The warning line a mainnet confirmation opens with. */
export function mainnetPrefix(ctx: ChainContext): string {
  return ctx.isMainnet ? `MAINNET: ${ctx.name}, real funds. ` : "";
}

/** Whether this signer writes a Safe batch file (and is not a dry run, which writes nothing). */
export function writesSafeBatch(signer: Signer): boolean {
  return signer.safeBatch !== undefined && !signer.safeBatch.dryRun;
}

/** Calls whose consequence cannot be walked back are never written into a batch for owners to sign. */
export function assertSafeBatchAllowed(txs: readonly FlowTx[]): void {
  const hits = doNotQueueHits(txs.map((t) => ({ to: t.tx.to, value: t.tx.value, data: t.tx.data })));
  const hit = hits[0];
  if (hit === undefined) return;
  const label = txs[hit.index]?.label ?? `step ${hit.index + 1}`;
  throw new UserError(`${label} calls ${hit.signature} on ${hit.to}: this is never written into a Safe batch`, hit.reason, EXIT.REFUSED);
}

/**
 * Writes already simulated steps as one Safe Transaction Builder file and says what to do with it. The one
 * place a batch file is written: `runFlow` ends here in --safe-batch mode, and a command with its own flow
 * (`launch`) calls it after its own simulation.
 */
export async function writeFlowSafeBatch(out: Output, ctx: ChainContext, signer: Signer, txs: readonly FlowTx[]): Promise<WrittenSafeBatch> {
  const target = signer.safeBatch;
  if (target === undefined || target.dryRun) throw new Error("not in --safe-batch mode");
  if (txs.length === 0) throw new UserError("there is nothing to write into a Safe batch");
  assertSafeBatchAllowed(txs);
  const safe = getAddress(signer.address);
  for (const t of txs) {
    if (t.tx.from.toLowerCase() !== safe.toLowerCase()) throw new Error(`${t.label} was built for ${t.tx.from}, not for the Safe ${safe}`);
    if (t.tx.chainId !== ctx.chainId) throw new Error(`${t.label} was built for chain ${t.tx.chainId}, not ${ctx.chainId}`);
  }
  /* A Safe is a contract. An address with no code here is the wrong address or the wrong chain. */
  const code = await ctx.client.getCode({ address: safe }).catch(() => "0x00" as Hex);
  if (code === undefined || code === "0x") out.warn(`${safe} has no code on ${ctx.name}: check that this is the Safe, on this chain, before anyone signs`);

  const earlier = batchTxsSoFar(target.file);
  const all = [...earlier, ...txs.map((t) => ({ to: t.tx.to, value: t.tx.value, data: t.tx.data }))];
  const command = currentCommand()?.command ?? "transaction";
  const batch = buildSafeBatch({
    chainId: ctx.chainId,
    safe,
    name: `gullycore ${command}`,
    description: `${txs.map((t) => t.label).join(", then ")}. Written by gullycore ${command} for ${ctx.name} (${ctx.chainId}). Every step was simulated from this Safe before the file was written. Check every line before you sign.`,
    txs: all,
    createdAt: Date.now(),
  });
  const file = writeSafeBatch(target.file, batch, target.force || earlier.length > 0);
  const info: WrittenSafeBatch = { file, chainId: ctx.chainId, safe, transactions: all.length };
  recordSafeBatch(info, all);

  out.line("");
  out.line(`${ui.success("✓")} Safe batch written: ${file}`);
  out.rows([
    ["chain", `${ctx.name} (${ctx.chainId})`],
    ["Safe", safe],
    ["transactions", String(all.length)],
  ]);
  all.forEach((t, i) => {
    const label = txs[i - earlier.length]?.label ?? "earlier step";
    out.line(`  ${i + 1}. ${label} ${ui.muted(`to ${getAddress(t.to)}${t.value > 0n ? `, value ${t.value.toString()} wei` : ""}`)}`);
  });
  if (all.length > 1) out.line("The batch runs these steps in order in one Safe transaction: all of them land, or none.");
  out.line(`${mainnetPrefix(ctx)}Nothing was signed and nothing was sent.`);
  out.line("Next: open the Safe app > Apps > Transaction Builder, load this file, check every line, then sign.");
  return info;
}

export async function runFlow(out: Output, ctx: ChainContext, signer: Signer, txs: readonly FlowTx[], confirm: FlowConfirm, abis: readonly Abi[]): Promise<FlowResult> {
  const native = ctx.chain.nativeCurrency.symbol;
  const sims: Array<{ label: string; ok: boolean | null; error?: string }> = [];
  const allAbi = abis.flatMap((a) => [...a]) as Abi;

  const printing = !canSend(signer);
  const batching = writesSafeBatch(signer);
  if (batching) assertSafeBatchAllowed(txs);
  for (const t of txs) {
    if (t.afterPrevious === true && sims.length > 0) {
      sims.push({ label: t.label, ok: null });
      out.line(`${ui.muted("·")} ${t.label}: simulates once the step before it has landed${batching ? "; the batch runs it right after that step, in the same Safe transaction" : ""}`);
      continue;
    }
    const s = await simulate(ctx, t.tx, abis);
    sims.push({ label: t.label, ...s });
    out.line(s.ok ? `${ui.success("✓")} Simulated ${t.label}` : `${ui.bold("✕")} ${t.label} would revert: ${s.error}`);
    if (!s.ok) return { ok: false, simulations: sims, sent: [] };
  }

  if (batching) {
    if (txs.length === 0) return { ok: true, simulations: sims, sent: [] };
    const safeBatch = await writeFlowSafeBatch(out, ctx, signer, txs);
    return { ok: true, simulations: sims, sent: [], safeBatch };
  }

  if (printing) {
    txs.forEach((t, i) => {
      out.line("");
      out.line(ui.accent(`${i + 1}. ${t.label}`));
      renderTx(out, ctx, t.tx, native);
    });
    return { ok: true, simulations: sims, sent: [] };
  }

  assertMayWrite(ctx, confirm.yes);
  if (!confirm.yes) {
    if (!confirm.prompting) throw new UserError("sending needs --yes when there is no terminal to confirm in", undefined, EXIT.REFUSED);
    if (!(await askTypedConfirmation(`${mainnetPrefix(ctx)}${confirm.what}`, confirm.expected))) return { ok: false, simulations: sims, sent: [], cancelled: true };
  }
  const sent: FlowSent[] = [];
  for (let i = 0; i < txs.length; i++) {
    const t = txs[i] as FlowTx;
    if (sims[i]?.ok === null) {
      const s = await simulate(ctx, t.tx, abis);
      sims[i] = { label: t.label, ...s };
      out.line(s.ok ? `${ui.success("✓")} Simulated ${t.label}` : `${ui.bold("✕")} ${t.label} would revert: ${s.error}`);
      if (!s.ok) return { ok: false, simulations: sims, sent };
    }
    const r = await send(ctx, signer, t.tx);
    let events: FlowSent["events"] = [];
    try {
      events = parseEventLogs({ abi: allAbi, logs: r.receipt.logs }).map((l) => ({ name: l.eventName, args: (l.args ?? {}) as Record<string, unknown> }));
    } catch {
      /* logs from contracts outside these ABIs are simply not decoded */
    }
    out.line(`${r.receipt.status === "success" ? ui.success("✓") : ui.bold("✕")} ${t.label}: ${r.hash} ${ui.muted(`block ${r.receipt.blockNumber}, gas ${r.receipt.gasUsed}`)}`);
    sent.push({ label: t.label, hash: r.hash, receipt: receiptJson(r.receipt), events });
    if (r.receipt.status !== "success") return { ok: false, simulations: sims, sent };
  }
  return { ok: true, simulations: sims, sent };
}
