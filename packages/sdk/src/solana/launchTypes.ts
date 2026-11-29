// SPDX-License-Identifier: MIT
/**
 * Gully Core launch types: ONE list for EVM and Solana (a copy of `launch-types.json` in the Gully Core Solana
 * repository; ids 0-4 are the EVM launch kit's `Preset` enum, 5 is Solana's original kre8 launch). A type sets a PRICE
 * on early buying (the opening trade fee and its window), not a ban. Rates are percent of the trade in the opening
 * window; every type settles at the pool's steady fee. `null` = set by the caller or by the pool's config.
 */
export interface GullyCoreLaunchType {
  readonly id: number;
  readonly name: string;
  /** The EVM `Preset` member, or null when the type exists on Solana only. */
  readonly evm: string | null;
  /** The Solana program constant. */
  readonly solana: string;
  readonly startRatePct: number | null;
  readonly windowSeconds: number | null;
  readonly maxBuyPerTx: "optional" | "required" | "not allowed";
}

export const SOLANA_LAUNCH_TYPES: readonly GullyCoreLaunchType[] = Object.freeze([
  { id: 0, name: "Custom", evm: "Preset.Custom", solana: "TYPE_CUSTOM", startRatePct: null, windowSeconds: null, maxBuyPerTx: "optional" },
  { id: 1, name: "FairLaunch", evm: "Preset.FairLaunch", solana: "TYPE_FAIR_LAUNCH", startRatePct: 10, windowSeconds: 300, maxBuyPerTx: "optional" },
  { id: 2, name: "AntiSniperAggressive", evm: "Preset.AntiSniperAggressive", solana: "TYPE_ANTI_SNIPER_AGGRESSIVE", startRatePct: 50, windowSeconds: 1800, maxBuyPerTx: "required" },
  { id: 3, name: "Stealth", evm: "Preset.Stealth", solana: "TYPE_STEALTH", startRatePct: 50, windowSeconds: 120, maxBuyPerTx: "optional" },
  { id: 4, name: "NoTax", evm: "Preset.NoTax", solana: "TYPE_NO_TAX", startRatePct: null, windowSeconds: 0, maxBuyPerTx: "optional" },
  { id: 5, name: "Standard", evm: null, solana: "TYPE_STANDARD", startRatePct: null, windowSeconds: null, maxBuyPerTx: "not allowed" },
] as const);

/** Program limits of `open_launch_v2` (Gully Launch). */
export const SOLANA_LAUNCH_LIMITS = Object.freeze({
  /** Longest Custom window, seconds. */
  maxCustomWindowSeconds: 1800,
  /** Longest start delay, seconds (30 days). */
  maxStartDelaySeconds: 30 * 24 * 60 * 60,
  /** Largest airdrop at launch, bps of supply (10 %). */
  maxAirdropBps: 1000,
  /** Highest creator tax, bps (5 %), fixed forever at launch. */
  maxTaxBps: 500,
  /** Hard caps of the kit settings (what a hosted launchpad may ever take). */
  hardCapTenantFeeShareBps: 5000,
  hardCapTenantTaxShareBps: 5000,
  hardCapTenantLaunchFeeLamports: 100_000_000n,
});

export function getSolanaLaunchType(id: number): GullyCoreLaunchType | undefined {
  return SOLANA_LAUNCH_TYPES.find((t) => t.id === id);
}

/** "FairLaunch" for 1; "Type 9" for an id this SDK does not know. */
export function solanaLaunchTypeName(id: number): string {
  return getSolanaLaunchType(id)?.name ?? `Type ${id}`;
}
