// SPDX-License-Identifier: MIT
/**
 * `@gullylabs/core-sdk/cairn`: Cairn (Gully Oracle) price feeds on Kinetiq Elysium 99901 (mainnet only).
 * The address book (4 crypto feeds, 12 perp-implied stock feeds, council, batcher, fee contracts) and fail-closed reads.
 *
 *   import { readFeed, listFeeds } from "@gullylabs/core-sdk/cairn";
 *   const r = await readFeed({ client, feed: "eth-usd" });
 *   if (r.ok) console.log(r.price); else console.log(r.reason);
 *
 * BETA: not audited, signers run by Gully Labs. Stock feeds are perp-implied, not the official exchange price.
 */
export * from "./book.js";
export * from "./abi.js";
export * from "./read.js";
