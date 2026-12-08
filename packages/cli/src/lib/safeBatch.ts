// SPDX-License-Identifier: MIT
/**
 * `--safe-batch <file>`: the transactions of a command as a Safe Transaction Builder batch file.
 *
 * The file is the format the Safe app's Transaction Builder exports and imports (`version: "1.0"`). Every
 * transaction is raw calldata (`data`), so what the owners load is byte for byte what this CLI simulated
 * from the Safe. Nothing here signs or sends: a batch file is a proposal the Safe's owners read, then sign
 * in the Safe app.
 *
 * `meta.checksum` is the Transaction Builder's own (safe-react-apps `apps/tx-builder/src/lib/checksum.ts`):
 * keccak256 of the batch serialised with sorted keys, `meta.name` null and the checksum itself left out.
 * The Builder warns when a present checksum does not match, so an edit to the file after it was written
 * is visible to the signer.
 */

import { existsSync, linkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { getAddress, keccak256, stringToBytes, type Address, type Hex } from "viem";

import { EXIT, UserError } from "../util/log.js";

/** The Transaction Builder release whose export this file mirrors. */
export const TX_BUILDER_VERSION = "1.18.0";

export interface SafeBatchTx {
  readonly to: Address;
  /** Decimal wei. The Builder refuses a number here. */
  readonly value: string;
  readonly data: Hex;
  readonly contractMethod: null;
  readonly contractInputsValues: null;
}

export interface SafeBatchFile {
  readonly version: "1.0";
  /** Decimal, as a string: the Builder's own type. */
  readonly chainId: string;
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  readonly meta: {
    readonly name: string;
    readonly description: string;
    readonly txBuilderVersion: string;
    readonly createdFromSafeAddress: Address;
    readonly createdFromOwnerAddress: string;
    readonly checksum: Hex;
  };
  readonly transactions: readonly SafeBatchTx[];
}

export interface SafeBatchInput {
  readonly chainId: number;
  /** The Safe that will execute the batch. */
  readonly safe: string;
  readonly name: string;
  readonly description: string;
  readonly txs: ReadonlyArray<{ readonly to: string; readonly value: bigint; readonly data: Hex }>;
  readonly createdAt: number;
}

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** The Builder's serialisation: object keys sorted, so the checksum does not depend on key order. */
function serialize(json: JsonValue): string {
  if (Array.isArray(json)) return `[${(json as readonly JsonValue[]).map((el) => serialize(el)).join(",")}]`;
  if (typeof json === "object" && json !== null) {
    const o = json as { readonly [key: string]: JsonValue };
    const keys = Object.keys(o).sort();
    let acc = `{${JSON.stringify(keys)}`;
    for (const k of keys) acc += `${serialize(o[k] as JsonValue)},`;
    return `${acc}}`;
  }
  return JSON.stringify(json);
}

/** The Transaction Builder checksum of a batch: any `meta.checksum` already present is ignored. */
export function txBuilderChecksum(batch: { readonly meta: Record<string, unknown>; readonly [key: string]: unknown }): Hex {
  const { checksum: _ignored, ...meta } = batch.meta;
  const serialized = serialize({ ...batch, meta: { ...meta, name: null } } as unknown as JsonValue);
  return keccak256(stringToBytes(serialized));
}

/** Pure: the batch file for these calls. Throws on an empty batch or a bad address. */
export function buildSafeBatch(input: SafeBatchInput): SafeBatchFile {
  if (!Number.isInteger(input.chainId) || input.chainId <= 0) throw new Error("a Safe batch needs a chain id");
  if (input.txs.length === 0) throw new Error("a Safe batch needs at least one transaction");
  const transactions: SafeBatchTx[] = input.txs.map((t) => {
    if (t.value < 0n) throw new Error("a Safe batch transaction cannot carry a negative value");
    if (!/^0x([0-9a-fA-F]{2})*$/.test(t.data)) throw new Error("a Safe batch transaction needs hex calldata");
    return { to: getAddress(t.to), value: t.value.toString(), data: t.data, contractMethod: null, contractInputsValues: null };
  });
  const body = {
    version: "1.0" as const,
    chainId: String(input.chainId),
    createdAt: input.createdAt,
    meta: {
      name: input.name,
      description: input.description,
      txBuilderVersion: TX_BUILDER_VERSION,
      createdFromSafeAddress: getAddress(input.safe),
      createdFromOwnerAddress: "",
    },
    transactions,
  };
  return { ...body, meta: { ...body.meta, checksum: txBuilderChecksum(body) } };
}

/** The refusal for a file that is already there. */
export function assertBatchFileFree(file: string, force: boolean): void {
  if (!force && existsSync(resolve(file))) {
    throw new UserError(`${file} already exists`, "pick another file name, or pass --force to replace it", EXIT.REFUSED);
  }
}

/**
 * Writes the batch and returns the absolute path. The bytes go to a temporary file beside the target first
 * and are then moved into place, so a reader never sees half a file. Without `force` an existing file is
 * never replaced, even one that appeared while this command ran.
 */
export function writeSafeBatch(file: string, batch: SafeBatchFile, force: boolean): string {
  const target = resolve(file);
  if (!existsSync(dirname(target))) throw new UserError(`the folder for ${file} does not exist`, "create it first, or write the batch somewhere else");
  assertBatchFileFree(file, force);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(batch, null, 2)}\n`, { encoding: "utf8" });
  try {
    if (force) {
      renameSync(tmp, target);
    } else {
      try {
        /* A hard link fails when the name is taken: the one step that both checks and creates. */
        linkSync(tmp, target);
        unlinkSync(tmp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new UserError(`${file} already exists`, "pick another file name, or pass --force to replace it", EXIT.REFUSED);
        /* A file system without hard links: the check above already ran. */
        renameSync(tmp, target);
      }
    }
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  return target;
}

/* ------------------------------------------------------- what this process wrote */

export interface WrittenSafeBatch {
  readonly file: string;
  readonly chainId: number;
  readonly safe: Address;
  readonly transactions: number;
}

const written = new Map<string, { info: WrittenSafeBatch; txs: SafeBatchInput["txs"] }>();
let last: WrittenSafeBatch | null = null;

/** The transactions this process already wrote to that file: a command that runs two flows adds to it. */
export function batchTxsSoFar(file: string): SafeBatchInput["txs"] {
  return written.get(resolve(file))?.txs ?? [];
}

export function recordSafeBatch(info: WrittenSafeBatch, txs: SafeBatchInput["txs"]): void {
  written.set(info.file, { info, txs });
  last = info;
}

/** The batch file this process wrote, for the `--json` document. Null when none was. */
export function writtenSafeBatch(): WrittenSafeBatch | null {
  return last;
}

/** For tests: forget what earlier commands in this process wrote. */
export function resetSafeBatchLog(): void {
  written.clear();
  last = null;
}
