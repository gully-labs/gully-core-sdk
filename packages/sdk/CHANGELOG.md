# Changelog — `@gullylabs/core-sdk`

MIT. Source: <https://github.com/gully-labs/gully-core-sdk>. 0.3.0 is the first release on npm; earlier
versions were never published.

## 0.5.0 (2026-12-06)

- **New entry point `@gullylabs/core-sdk/cairn`**: Cairn (Gully Oracle) price feeds on Kinetiq Elysium 99901, mainnet
  only. The address book (council, batcher, the 5 signers, GullyOracleAccess, GullyOracleFeedFactory,
  GullyCorePoolTwapOracle, 4 crypto feeds, 12 perp-implied stock feeds) and reads: `readFeed` (fail closed:
  `ok: false` with a reason for paused, stale, empty, not subscribed, bad answer or unreadable; `requireOpen` for
  stock feeds), `requireFeedPrice`, `readFeedFlagged` (display only), `readMarketState`, `readUpdateFee`,
  `readAccessPrices`, `listFeeds`, `findFeed`. **Beta, not audited, signers run by Gully Labs.**
- **Router API on Kinetiq Elysium 99901** (Core train 6, live 2026-12-06): `GULLYCORE_ROUTER_CHAINS` /
  `routerChainMode` list the served chains and how they fill (99901, 485590 and 6714: Gully Core pools only; Base,
  BNB, Robinhood: Gully Core pools plus other venues). `GullyCoreRouterClient.tryQuote` returns
  `{ ok: false, reason: "no-route", diagnostics }` when no source can fill the trade (for example no Gully Core pool
  on Elysium yet) instead of throwing; every other error still throws.
- Records `records/gully-oracle-{,stocks-,fees-}99901.json` are byte copies of the gully-ops deployment records;
  `sync-check` compares the built book with https://cairnfeeds.xyz/api/v1/feeds.
- Minor version because 0.4.x was never published to npm: 0.5.0 contains everything 0.4.0 and 0.4.1 list below.

## 0.4.1 (2026-11-29)

A patch release for `@gullylabs/core-sdk/solana`: the Solana devnet parity release. Nothing removed or renamed; the
EVM address book is unchanged.

- **Three new programs in the Solana address book** (devnet, deployed 2026-11-29, upgrade authority = the Squads
  vault): `programs.lock`, `programs.airdrop`, `programs.split`, plus `kitSettings` (the Squads-owned caps for hosted
  launchpads). They are new and **not audited**.
- **Launch types**: `SOLANA_LAUNCH_TYPES` (Custom, FairLaunch, AntiSniperAggressive, Stealth, NoTax, Standard: one
  list for EVM and Solana), `SOLANA_LAUNCH_LIMITS`, `getSolanaLaunchType`, `solanaLaunchTypeName`. `decodeLaunch` now
  also returns `launchType`, `launchpad` (null on Gully terms), the hosted launchpad's shares, `airdropTokens` and the
  hosted payouts. A launch opened before the upgrade reads as Standard.
- **Hosted launchpads**: `decodeKitSettings` / `readKitSettings`, `decodeLaunchpad` / `readLaunchpad` /
  `listLaunchpads`.
- **Locks, airdrops, splits**: `decodeLock` / `readLock` / `listLocks` / `isLockUnlocked`, `decodeDistributor` /
  `readDistributor` / `listDistributors`, `decodeClaimBitmap` / `readAirdropClaimed`, `decodeSplit` / `readSplit` /
  `listSplits`. Reads only: nothing signs or sends.
- `ByteReader` gains `u32()` and `bytes(n)`.
- `scripts/sync-check.mjs` also compares the kit settings address.

## 0.4.0 (2026-11-28)

A minor release: a new subpath and new helpers, nothing removed or renamed.


- **`@gullylabs/core-sdk/solana`: Gully Core on Solana devnet.** The Solana address book (`GULLYCORE_SOLANA_DEPLOYMENTS`,
  `getDeployment("devnet")`, `requireDeployment`, explorer links; a byte copy of the gully-ops record in
  `records/gully-core-solana-devnet.json`), decoders for the CP-Swap pool, Launch and fee settings accounts, and a
  dependency-free read client: `createSolanaRpc` (one request in flight, waits out 429s), `readPoolState`,
  `readPoolReserves`, `listPools`, `readLaunch`, `listLaunches`, `readFeeSettings`, `readChainFeeTerms` and
  `GullyCoreSolanaRouterClient.quote({ tokenIn, tokenOut, amountIn })` (same names as the EVM SDK). Reads only:
  nothing signs or sends. There is no Solana mainnet entry.
- `scripts/sync-check.mjs` also compares the Solana record with the manifest's `solana` block.
- **Airdrops (`drop/`)**: `AIRDROP_MAX_RECIPIENTS` (500 per drop), `parseAirdropCsv` (one CSV parser for the CLI and the
  apps), `checkAirdropList`, `buildAirdrop` (Merkle root, proofs and totals in one call) and `holdersFromIndexer`
  (indexer holder rows to a recipient list).
- **Creator vesting helpers (`launchpad`, kit v2)** for `GullyCoreCreatorVesting`: the contract's constants (allocation
  cap 500 bps = 5 %, 30-day cliff, 180 days linear), `withCreatorAllocation`, `creatorVestingSchedule`,
  `buildCreatorVestingParams`, `encodeLaunchVested` / `encodeLaunchVestedAndBuy`, `isCreatorVestingLock` and the ABI
  fragment. **The contract is not deployed yet, so it has no address in the address book**: pass the address yourself
  once it is live.
- The address book is unchanged from 0.3.1 except where the Gully Core records changed; a stack check
  (`.stack/`) keeps `records/` equal to the Gully Core records in the Gully stack registry.

## 0.3.1 (2026-11-12)

- Package metadata only: the published 0.3.0 `package.json` scripts named `scripts/write-cjs-marker.mjs`,
  which is not in the tarball; `build` and `build:ci` now write the CommonJS marker inline. No API change.
- Kinetiq Elysium (99901): the explorer is Kinetiq's official one, `https://elysium.kinetiq.xyz/explorer`
  (pages `/address/<a>`, `/tx/<h>`), replacing scan.elysp.com in the address book and chain record.

## 0.3.0 (2026-11-11)

- **Every live Gully Core chain in the address book:** Anubis (6714), Robinhood Chain (4663), Base (8453),
  BNB Chain (56), Kinetiq Elysium (99901) and Gully Chain Testnet (485590), generated from the public
  deployment records of gully-labs/gully-core (`records/gully-core-<id>.json` are byte copies of its
  `deployments/<id>.json`).
- **CommonJS build** beside the ESM build (`require("@gullylabs/core-sdk")`), each with its own types.
- **`scripts/sync-check.mjs`** (`npm run sync-check`): fails when the records, gully-core's deployments and
  <https://gullycore.xyz/manifest.json> disagree on any contract of any chain.
- Router API default origin is `https://app.gullycore.xyz`.

## Before 0.3.0 (unreleased)

- **Anubis (6714) in the address book**, generated from its deployment record by
  `scripts/generate-deployments.mjs`. Gully Chain Testnet is checked against its record.
- `nativeValueAllowed`, `defaultQuote`, `assertNativeValue`, `multicall3For`. A launch that quotes in native on
  a gas-only chain is an error issue from `buildLaunchV2` and `buildLaunchAndBuyV2`.
- `LOG_RANGE_LIMITS` carries Anubis (5,000 blocks).
- The README lists what is live. The earlier entries below describe a package that was never on npm and
  address books that are no longer shipped.

## 0.2.0 — 2026-10-14

First release on npm as `@gullylabs/core-sdk`.

### Added

- Stock market reads and the `stocks` site kind.
- Robinhood Chain stock tokens (38, each read on chain from the issuer's factory), more BNB Chain
  stock tokens, Binance-Peg USDT on BNB Chain.
- The two integration prompts in `prompts/` are rewritten for `LaunchpadKitV2`: second-based
  durations, guard fees taken in the quote currency, `SwapNotFilled`, the router and
  `verifySwapCalldata`, and the public API. They now ship in the package.
- `CHANGELOG.md` ships in the package.

### Added after the first build (released with 0.2.0)

- **Limit orders and DCA, managed vaults, liquidity rewards** (`orders`, `vaults`, `rewards`), now that
  their contracts are deployed and read back on HyperEVM (999), Robinhood Chain (4663) and Base (8453)
  (2026-10-16). The address book carries `rangeOrders`, `dca`, `vaultFactory`, `lpRewardsHook`,
  `oracleHook`, `dexHook` and `tunerGate` there; BNB Chain carries none of them
  until its deployment completes.
- **Stock premiums** (`stocks/premium`): a stock token's on-chain price beside its market price
  (token-priced Chainlink feeds; share-priced feeds only through the token's own multiplier, read on
  chain), with the reason whenever the two are not comparable.
- Base Sepolia (84532) in the chain table, as Gully Core's testnet (no address-book record until deployed).
- The stock and native price-feed tables judge each round against the chain head read beside it.

## 0.1.4 — 2026-10-12

- **Address book:** HyperEVM (999), BNB Chain (56), Robinhood Chain (4663) and Base (8453), written
  from on-chain read-back, at the same contract addresses on every chain; HyperEVM's two dynamic-fee
  hooks.
- **Router:** `verifySwapCalldata` decodes router calldata and refuses anything but the requested
  swap; `GullyCoreRouterClient.swap` applies it to every answer. Swaps pay with Permit2 by
  signature, and the native coin can be paid into (and received from) a wrapped-native pool in one
  transaction.
- **Launches:** `buildLaunchAndBuyV2`, a launch and the creator's first buy in one transaction.
- **Safe:** `SafeContracts.version` is `"1.4.1" | "1.5.0"`, with the verified v1.5.0 contract set
  per chain.
- **Chains:** an endpoint that answers with a JSON-RPC limit or "busy" error cools down like one that
  answers 429; measured `eth_getLogs` range limits for BNB Chain, Robinhood Chain and Base.
- **Tokens and prices:** USDG on Robinhood Chain; native-quoted stock pools
  (`chainlinkCrossFeedConfig`; `chainlinkFeedConfig` refuses a native quote).
- **IPFS:** Gully Core's own gateway (`ipfs.gullylabs.xyz`) first in the default gateway list.

## Unreleased: release 3

- **Gully Chain Testnet is on launch kit release 3 and fee controller V5.** A launch through an outside
  Launchpad, or with no Launchpad, restates a zero protocol share and pays Gully no launch fee and no share
  of the fee or tax; the pool pays the flat 0.30%. `readLaunchValue` answers `terms`, and `readKitV2Limits`
  applies them to `rules`, `tax` and `feeSplit`.
- `TenantConfig` gains `gullyTerms`, so `createPad`, `configure` and `setTenantConfig` change shape.
  `readTenantConfig` and `readPad` read a retired kit's or pad's shorter struct too
  (`RETIRED_KIT_TENANT_ABI`, `RETIRED_PAD_TENANT_ABI`).
- `readChainFeeTerms` answers `tenantOnGullyTerms`, the two keys together.

## 0.1.3 — 2026-09-30

- `LaunchpadKitV2` with quote-currency guard fees: launch builders and validation, the guard
  generation read from the hook's permission bitmap, `decodeSwapNotFilled`, earnings reads that
  keep one claimable balance per account and currency.
- The Launchpad factory (`GullyCorePadFactory`) and pad reads, launch-and-buy, the price-band oracles.
- `@gullylabs/core-sdk/router`: typed client for the router API tier.
