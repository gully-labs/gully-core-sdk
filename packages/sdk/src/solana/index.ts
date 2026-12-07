// SPDX-License-Identifier: MIT
/**
 * `@gullylabs/core-sdk/solana`: Gully Core on Solana (DEVNET ONLY). The address book, account decoders and a minimal
 * read client: pools, launches and launch types, hosted launchpads and the kit settings, locks, airdrops, splits, the
 * fee settings and Gully Router quotes; transaction builders for every write (launch with each launch type, buy/sell,
 * hosted launchpads, lock + withdraw, airdrop claim, splits) and Wallet Standard signing. Gully's additions are not audited.
 *
 *   import { requireDeployment, createSolanaRpc, listPools, GullyCoreSolanaRouterClient } from "@gullylabs/core-sdk/solana";
 *   const d = requireDeployment("devnet");
 *   const rpc = createSolanaRpc({ url: d.rpc });
 *   const pools = await listPools(rpc, d);
 *   const q = await new GullyCoreSolanaRouterClient({ url: d.router.url }).quote({ tokenIn: d.wsol, tokenOut: mint, amountIn: 1_000_000n });
 */
export * from "./codec.js";
export * from "./accounts.js";
export * from "./deployments.js";
export * from "./launchTypes.js";
export * from "./client.js";
export * from "./tx.js";
export * from "./write.js";
export * from "./wallet.js";
export * from "./market.js";
