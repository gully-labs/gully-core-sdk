// SPDX-License-Identifier: MIT
/** The read surface of Cairn's contracts, written from their ABIs (never from the GPL Solidity). */

const ERRORS = [
  { type: "error", name: "Paused", inputs: [] },
  { type: "error", name: "NoData", inputs: [] },
  {
    type: "error",
    name: "Stale",
    inputs: [
      { name: "updatedAt", type: "uint256" },
      { name: "staleAfter", type: "uint256" },
      { name: "nowTs", type: "uint256" },
    ],
  },
  { type: "error", name: "NotSubscribed", inputs: [{ name: "consumer", type: "address" }] },
] as const;

/** GullyOracleFeed (v1) and GullyOracleFeedV2: AggregatorV3 plus the display read. */
export const CAIRN_FEED_ABI = [
  ...ERRORS,
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "description", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "latestRound", stateMutability: "view", inputs: [], outputs: [{ type: "uint80" }] },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
  {
    type: "function",
    name: "readFlagged",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "updatedAt", type: "uint64" },
      { name: "marketStatus", type: "uint8" },
      { name: "stale", type: "bool" },
      { name: "isPaused", type: "bool" },
    ],
  },
] as const;

/** GullyOracleFeedV2 only (every stock feed). */
export const CAIRN_FEED_V2_ABI = [
  ...CAIRN_FEED_ABI,
  {
    type: "function",
    name: "marketState",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "status", type: "uint8" },
      { name: "open", type: "bool" },
      { name: "halted", type: "bool" },
      { name: "stale", type: "bool" },
      { name: "updatedAt", type: "uint64" },
    ],
  },
  { type: "function", name: "canRead", stateMutability: "view", inputs: [{ name: "consumer", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

/** GullyOracleAccess: who may read, and what a pulled update costs. */
export const CAIRN_ACCESS_ABI = [
  { type: "function", name: "updateFee", stateMutability: "view", inputs: [{ name: "feed", type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "canRead",
    stateMutability: "view",
    inputs: [
      { name: "consumer", type: "address" },
      { name: "feed", type: "address" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "prices",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "feedToken", type: "uint128" },
      { name: "allToken", type: "uint128" },
      { name: "feedNative", type: "uint128" },
      { name: "allNative", type: "uint128" },
      { name: "updateFee", type: "uint128" },
      { name: "grace", type: "uint32" },
    ],
  },
  { type: "function", name: "treasury", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;
