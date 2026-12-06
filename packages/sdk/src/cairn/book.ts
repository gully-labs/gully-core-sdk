// SPDX-License-Identifier: MIT
/**
 * The Cairn (Gully Oracle) address book. MAINNET ONLY: Kinetiq Elysium 99901. No testnet feed is exported.
 *
 * A copy of three gully-ops records kept byte-identical in records/ (test/cairn.test.ts compares this book with them,
 * scripts/sync-check.mjs compares it with https://cairnfeeds.xyz/api/v1/feeds and, when GULLY_OPS_GENERATED is set,
 * the records with gully-ops):
 *
 *   records/gully-oracle-99901.json          council, batcher, signers and the 4 crypto feeds (GullyOracleFeed, v1)
 *   records/gully-oracle-stocks-99901.json   12 stock feeds, perp-implied (GullyOracleFeedV2)
 *   records/gully-oracle-fees-99901.json     GullyOracleAccess, GullyOracleFeedFactory, GullyCorePoolTwapOracle
 *
 * BETA. The contracts are NOT audited and every signer is run by Gully Labs today. Owner of every contract: the
 * Elysium Safe. Reading a feed is free.
 *
 * A stock feed is PERP-IMPLIED: the price at which the stock's perpetual trades on Hyperliquid, not the stock's
 * exchange price. It can differ from the exchange price, most of all when the stock market is closed.
 */
import type { Address } from "viem";

export type CairnChainId = 99901;
export type CairnFeedKind = "crypto" | "stock-perp";

export interface CairnFeed {
  /** Slug, the same id as https://cairnfeeds.xyz/api/v1/feeds and app.cairnfeeds.xyz/feeds/<id>. */
  readonly id: string;
  /** The on-chain description, e.g. "ETH / USD" or "NVDA / USD (perp-implied)". */
  readonly pair: string;
  readonly kind: CairnFeedKind;
  /** Stock ticker for stock feeds, null for crypto. */
  readonly ticker: string | null;
  /** "perp-implied" for every stock feed, null for crypto. Show it next to the price. */
  readonly label: "perp-implied" | null;
  readonly address: Address;
  readonly decimals: number;
  /** 1 = GullyOracleFeed, 2 = GullyOracleFeedV2 (access gate, market state, pull updates). */
  readonly version: 1 | 2;
  /** True when every round carries a US equities market-hours flag (stock feeds). */
  readonly marketHours: boolean;
  readonly heartbeat: number;
  /** latestRoundData() reverts once the last round is older than this (seconds). */
  readonly staleAfter: number;
  readonly deviationBps: number;
  /** Hyperliquid venues a stock feed reads (primary first). */
  readonly venues?: readonly string[];
}

export interface CairnDeployment {
  readonly chainId: CairnChainId;
  readonly network: string;
  readonly explorer: string;
  readonly stage: "beta";
  readonly audited: false;
  /** Who runs the signers today. */
  readonly signersRunBy: "Gully Labs";
  readonly notice: string;
  /** The Elysium Safe: owner of every Cairn contract and the fee treasury. */
  readonly owner: Address;
  readonly council: Address;
  readonly batcher: Address;
  readonly threshold: number;
  readonly signers: readonly Address[];
  readonly access: Address;
  readonly feedFactory: Address;
  readonly poolTwapOracle: Address;
  /** The update fee set at deploy, in wei of HYPE, for PULL feeds only. Read the live value with readUpdateFee. */
  readonly updateFeeWeiAtDeploy: bigint;
  readonly feeds: readonly CairnFeed[];
}

export const CAIRN_NOTICE =
  "Beta. The Cairn contracts are not audited and every signer is run by Gully Labs today. Stock feeds are perp-implied, not the official exchange price.";

export const PERP_IMPLIED_LABEL =
  "Perp-implied price: the price at which this stock's perpetual trades on Hyperliquid, not the stock's exchange price. It can differ from the exchange price, most of all when the stock market is closed.";

const ELYSIUM_FEEDS: readonly CairnFeed[] = [
  { id: "eth-usd", pair: "ETH / USD", kind: "crypto", ticker: null, label: null, address: "0x125BD87b7A65c8d3830F55cD63b2c83c9518ab43", decimals: 8, version: 1, marketHours: false, heartbeat: 3600, staleAfter: 7200, deviationBps: 50 },
  { id: "btc-usd", pair: "BTC / USD", kind: "crypto", ticker: null, label: null, address: "0xBB967A359e70845EBcBe4B63d2135B714b64ac52", decimals: 8, version: 1, marketHours: false, heartbeat: 3600, staleAfter: 7200, deviationBps: 50 },
  { id: "usdc-usd", pair: "USDC / USD", kind: "crypto", ticker: null, label: null, address: "0xfa3aD9Ad1B15066c1Ee43Ef9B860004a43619155", decimals: 8, version: 1, marketHours: false, heartbeat: 3600, staleAfter: 7200, deviationBps: 25 },
  { id: "hype-usd", pair: "HYPE / USD", kind: "crypto", ticker: null, label: null, address: "0xE521eCfb4F0385f1eb674b26Cb504dCCA128B198", decimals: 8, version: 1, marketHours: false, heartbeat: 3600, staleAfter: 7200, deviationBps: 100 },
  { id: "nvda-usd-perp-implied", pair: "NVDA / USD (perp-implied)", kind: "stock-perp", ticker: "NVDA", label: "perp-implied", address: "0x0F3A9eEcdBbA77087f2254B22eA9d4C1570670Ac", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "googl-usd-perp-implied", pair: "GOOGL / USD (perp-implied)", kind: "stock-perp", ticker: "GOOGL", label: "perp-implied", address: "0xD7ad26B4E6e745a5Ad8996CcD92A0146515aE1C8", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "mu-usd-perp-implied", pair: "MU / USD (perp-implied)", kind: "stock-perp", ticker: "MU", label: "perp-implied", address: "0xB99FDc8f63596C26746A9BFEA0aF7231bad3c2Da", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "aapl-usd-perp-implied", pair: "AAPL / USD (perp-implied)", kind: "stock-perp", ticker: "AAPL", label: "perp-implied", address: "0xD1Ea47E885e9144C05f7DAB1FEb038a2f35D30cE", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "amzn-usd-perp-implied", pair: "AMZN / USD (perp-implied)", kind: "stock-perp", ticker: "AMZN", label: "perp-implied", address: "0xff1D8C2D1271013016Ed88B081F096aa1b403353", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz"] },
  { id: "nbis-usd-perp-implied", pair: "NBIS / USD (perp-implied)", kind: "stock-perp", ticker: "NBIS", label: "perp-implied", address: "0xC82616CEf1305a5b47b14ac8AcDAE64BAe3315C6", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "intc-usd-perp-implied", pair: "INTC / USD (perp-implied)", kind: "stock-perp", ticker: "INTC", label: "perp-implied", address: "0xf028C904CA5e5D8D9F6e81c350133989A3215830", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "tsla-usd-perp-implied", pair: "TSLA / USD (perp-implied)", kind: "stock-perp", ticker: "TSLA", label: "perp-implied", address: "0x5b0FfC7015cE6eCcFD67fCb6ff5Def7DF5E332dd", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz"] },
  { id: "crcl-usd-perp-implied", pair: "CRCL / USD (perp-implied)", kind: "stock-perp", ticker: "CRCL", label: "perp-implied", address: "0xf809a29787dC78Cfc283a8481AEf8f402dbC559a", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "meta-usd-perp-implied", pair: "META / USD (perp-implied)", kind: "stock-perp", ticker: "META", label: "perp-implied", address: "0xc4b8A56fe3e9A9D99286F0718d26C807f40d65a8", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "sndk-usd-perp-implied", pair: "SNDK / USD (perp-implied)", kind: "stock-perp", ticker: "SNDK", label: "perp-implied", address: "0x5B11Ed0f45268Ce2119a03abA798dDCe7EaC2ecb", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz", "io"] },
  { id: "msft-usd-perp-implied", pair: "MSFT / USD (perp-implied)", kind: "stock-perp", ticker: "MSFT", label: "perp-implied", address: "0x9eAfa93966Ad90aa56e4f51Dc72fc27f65e3a41c", decimals: 8, version: 2, marketHours: true, heartbeat: 3600, staleAfter: 7200, deviationBps: 50, venues: ["xyz"] },
];

const ELYSIUM: CairnDeployment = {
  chainId: 99901,
  network: "Kinetiq Elysium",
  explorer: "https://elysium.kinetiq.xyz/explorer",
  stage: "beta",
  audited: false,
  signersRunBy: "Gully Labs",
  notice: CAIRN_NOTICE,
  owner: "0xeeA52db4B0233c4170cca7ef109aE70FE8f67F4c",
  council: "0xEF79F6478dBa8adcbCbb59D94eF7e44d18E630bE",
  batcher: "0x83c27971A9F7A6EF062A19cfb52C4bA86287A272",
  threshold: 3,
  signers: [
    "0xfec9E45234a492810D80C76ea4B5675A478a67BF",
    "0x490C6e2343e930a186712758Bd5d6c10001FBBAa",
    "0xBeABaa24aA50BDa9dD1e08A57c165b0969bAA2b3",
    "0x53F12948396bfe446cf5431045D3504b3E78936A",
    "0xA65433ff15d49bB87815ad8C4E0118A04226F6Ec",
  ],
  access: "0x285A0688f689F76F3F124B386B94A8ca92D5609C",
  feedFactory: "0x7E94aAefEd12079Fe9c4cF2109898FCCE8E4A17c",
  poolTwapOracle: "0xF7A90cA4eD20a7995a67421C0A5a17677C8588F6",
  updateFeeWeiAtDeploy: 123_000_000_000_000n,
  feeds: ELYSIUM_FEEDS,
};

/** Every chain Cairn is live on (mainnet only). */
export const CAIRN_DEPLOYMENTS: Readonly<Record<CairnChainId, CairnDeployment>> = { 99901: ELYSIUM };
export const CAIRN_CHAIN_IDS: readonly CairnChainId[] = [99901];

export function cairnDeployment(chainId: number): CairnDeployment | undefined {
  return (CAIRN_DEPLOYMENTS as Record<number, CairnDeployment>)[chainId];
}

export function requireCairnDeployment(chainId: number): CairnDeployment {
  const d = cairnDeployment(chainId);
  if (d === undefined) throw new Error(`Cairn is not live on chain ${chainId}. Live: ${CAIRN_CHAIN_IDS.join(", ")} (Kinetiq Elysium).`);
  return d;
}

export interface ListFeedsOptions {
  readonly chainId?: number;
  readonly kind?: CairnFeedKind;
}

/** The feeds in the book (no network call). Default chain: Kinetiq Elysium 99901. */
export function listFeeds(options: ListFeedsOptions = {}): readonly CairnFeed[] {
  const d = requireCairnDeployment(options.chainId ?? 99901);
  return options.kind === undefined ? d.feeds : d.feeds.filter((f) => f.kind === options.kind);
}

/** Find a feed by id ("eth-usd"), pair ("ETH / USD"), stock ticker ("NVDA") or address. */
export function findFeed(query: string, chainId = 99901): CairnFeed | undefined {
  const q = query.trim().toLowerCase();
  return requireCairnDeployment(chainId).feeds.find(
    (f) => f.id === q || f.pair.toLowerCase() === q || f.address.toLowerCase() === q || (f.ticker !== null && f.ticker.toLowerCase() === q),
  );
}

export function requireFeed(query: string, chainId = 99901): CairnFeed {
  const f = findFeed(query, chainId);
  if (f === undefined) throw new Error(`no Cairn feed "${query}" on chain ${chainId}`);
  return f;
}
