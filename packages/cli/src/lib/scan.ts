// SPDX-License-Identifier: MIT
/**
 * The block range a log scan covers, and the scan itself in windows the RPC serves.
 *
 * A public RPC serves `eth_getLogs` a few thousand blocks at a time and rate-limits bursts, and a mainnet is
 * millions of blocks past Gully Core's deployment. So a scan with no `--from-block` covers the last
 * `MAX_WINDOWS` windows (never before the deployment block) and says which blocks it read; `--from-block`
 * reaches further back. A refusal from the RPC is a network error in plain words (exit 5), never a stack trace.
 */

import { requireDeployment, type ChainContext } from "./chain.js";
import { logWindow } from "./pools.js";
import { EXIT, UsageError, UserError } from "../util/log.js";

/** Windows a scan reads when no `--from-block` is given: 400 x 5,000 blocks on a public RPC. */
export const MAX_WINDOWS = 400n;

export interface ScanRange {
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  readonly window: bigint;
  /** True when the default range stopped short of the deployment block. */
  readonly partial: boolean;
}

export async function scanRange(ctx: ChainContext, fromFlag: string | undefined): Promise<ScanRange> {
  const window = logWindow(ctx);
  const deployed = requireDeployment(ctx).deployedAtBlock ?? 0n;
  const head = await ctx.client.getBlockNumber();
  if (fromFlag !== undefined) {
    if (!/^\d+$/.test(fromFlag)) throw new UsageError("--from-block is a block number");
    const from = BigInt(fromFlag);
    return { fromBlock: from, toBlock: head, window, partial: false };
  }
  const floor = head > window * MAX_WINDOWS ? head - window * MAX_WINDOWS : 0n;
  const from = deployed > floor ? deployed : floor;
  return { fromBlock: from, toBlock: head, window, partial: from > deployed };
}

/** A line saying which blocks were read, and how to read further back when the scan stopped short. */
export function rangeNote(r: ScanRange): string {
  return r.partial ? `Read blocks ${r.fromBlock} to ${r.toBlock}. Older entries: add --from-block <n>.` : `Read blocks ${r.fromBlock} to ${r.toBlock}.`;
}

/** Runs a scan and turns an RPC refusal (range limit, rate limit) into a plain network error. */
export async function scanned<T>(ctx: ChainContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof UserError || err instanceof UsageError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : "";
    /* Only an RPC refusal becomes a network error; anything else is a real fault and keeps its message. */
    if (!/Rpc|Http|Timeout|LimitExceeded/.test(name) && !/429|rate.?limit|limit reached|block range|too many|fetch failed|timed out/i.test(msg)) throw err;
    const why = /429|rate|limit reached|too many/i.test(msg) ? "the RPC rate-limited the log scan" : /range|block/i.test(msg) ? "the RPC refused the log range" : "the RPC could not answer the log scan";
    throw new UserError(`${why} on ${ctx.name}`, "pass --rpc <your own node>, or a later --from-block so fewer blocks are read", EXIT.NETWORK);
  }
}

/** `eth_getLogs` over [from, to] in windows of `r.window`, one window at a time. */
export async function windowed<T>(r: ScanRange, page: (from: bigint, to: bigint) => Promise<readonly T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let from = r.fromBlock; from <= r.toBlock; from += r.window) {
    const to = from + r.window - 1n < r.toBlock ? from + r.window - 1n : r.toBlock;
    out.push(...(await page(from, to)));
  }
  return out;
}
