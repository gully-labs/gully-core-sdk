// Market readers (observation price history, recent swaps, Token-2022 metadata). The live part runs with SOLANA_DEVNET_SIM=1.
import { describe, expect, it } from "vitest";
import { NATIVE_MINT, createSolanaRpc, decodeToken2022Metadata, poolAddresses, priceSeriesFromObservations, readObservationState, readRecentSwaps, readTokenMetadata, requireDeployment } from "../src/solana/index.js";

const d = requireDeployment("devnet");
const STD = { mint: "5nxDJHvZJKYJRxNMnrzt4rBDmRa2PCqMAMv3eNhJ9urF" };

describe("market math", () => {
  it("a constant price gives a flat time-weighted series", () => {
    const x32 = 2n ** 32n;
    const obs = [0, 1, 2, 3].map((i) => ({ t: 1000 + i * 15, cum0: BigInt(i * 15) * 3n * x32, cum1: 0n }));
    const s = priceSeriesFromObservations(obs, 6, 9);
    expect(s).toHaveLength(3);
    for (const p of s) expect(p.price0).toBeCloseTo(3 * 10 ** -3);
  });
  it("metadata parser refuses a classic mint", () => {
    expect(decodeToken2022Metadata(new Uint8Array(82))).toBeNull();
  });
});

describe.skipIf(process.env.SOLANA_DEVNET_SIM !== "1")("market reads on devnet", () => {
  const rpc = createSolanaRpc({ url: d.rpc, timeoutMs: 30_000, retries: 6 });
  it("reads the Standard coin's name, its pool's price history and swaps", async () => {
    const meta = await readTokenMetadata(rpc, STD.mint);
    expect(meta?.symbol).toBeTruthy();
    const p = poolAddresses(d, d.configs.kre8, STD.mint, NATIVE_MINT);
    const o = await readObservationState(rpc, p.observation);
    expect(o?.pool).toBe(p.pool);
    const swaps = await readRecentSwaps(rpc, { pool: p.pool, authority: p.authority, coinMint: STD.mint, wsolMint: NATIVE_MINT, limit: 6 });
    expect(Array.isArray(swaps)).toBe(true);
    console.log(JSON.stringify({ meta, observations: o?.observations.length, swaps: swaps.slice(0, 2) }));
  }, 90_000);
});
