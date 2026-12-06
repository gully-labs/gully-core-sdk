// SPDX-License-Identifier: MIT
/* Kinetiq Elysium 99901 on the Router API: served with Gully Core pools only (Core train 6, live 2026-12-06).
   Bodies below are the live API's answers of 2026-12-06 (sources: 2 Gully Core sources; quote: NO_ROUTE, no pool). */
import { describe, expect, it } from "vitest";

import { getDeployment } from "../src/deployments/index.js";
import { GULLYCORE_ROUTER_CHAINS, GullyCoreRouterClient, GullyCoreRouterError, routerChainMode } from "../src/router/index.js";

const NATIVE = "0x0000000000000000000000000000000000000000";
const COIN = "0x125BD87b7A65c8d3830F55cD63b2c83c9518ab43";
const UR = "0x202965D0Bd6735050bE2A6EfDB9b9F04f4Df2B90";

function fake(status: number, body: unknown) {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, urls };
}

describe("Router API on Kinetiq Elysium 99901", () => {
  it("99901 is served, Gully Core pools only; the other chains keep their modes", () => {
    expect(routerChainMode(99901)).toBe("gully-core-pools-only");
    expect(routerChainMode(8453)).toBe("gully-core-and-other-venues");
    expect(routerChainMode(485590)).toBe("gully-core-pools-only");
    expect(routerChainMode(1)).toBeNull();
    for (const id of Object.keys(GULLYCORE_ROUTER_CHAINS)) expect(getDeployment(Number(id)), `chain ${id} in the address book`).toBeDefined();
  });

  it("sources: the live answer lists only Gully Core sources, at the address book's UniversalRouter", async () => {
    const { f, urls } = fake(200, {
      data: {
        chainId: 99901,
        routers: { universalRouter: UR, fillRouter: "0x7577aEcB9862a7a6022Dcf1D3a3623ED91EdD9c6" },
        sources: [
          { id: "GULLYCORE_INFINITY_CL", name: "Gully Core CL", kind: "gullycore-cl", execution: "gullycore-universal-router", target: UR, enabled: true },
          { id: "GULLYCORE_INFINITY_BIN", name: "Gully Core Bin", kind: "gullycore-bin", execution: "gullycore-universal-router", target: UR, enabled: true },
        ],
        limits: { paused: false, maxUsd: 10000, maxImpactBps: 1000 },
      },
    });
    const c = new GullyCoreRouterClient({ baseUrl: "https://app.gullycore.xyz", fetch: f });
    const s = await c.sources(99901);
    expect(urls[0]).toBe("https://app.gullycore.xyz/v1/chains/99901/sources");
    expect(s.sources.every((x) => x.id.startsWith("GULLYCORE_"))).toBe(true);
    expect(s.routers.universalRouter).toBe(getDeployment(99901)!.universalRouter);
    expect(c.trustedTargets(99901)).toEqual({ targets: [getDeployment(99901)!.universalRouter, getDeployment(99901)!.fillRouter], source: "address-book" });
  });

  it("tryQuote: no Gully Core pool yet = an honest no-route with diagnostics, never a price", async () => {
    const { f } = fake(422, {
      error: {
        code: "NO_ROUTE",
        message: "no configured source can fill this trade",
        details: { diagnostics: [{ sourceId: "GULLYCORE_INFINITY_CL", outcome: "no-pool" }, { sourceId: "GULLYCORE_INFINITY_BIN", outcome: "no-pool" }] },
      },
    });
    const c = new GullyCoreRouterClient({ baseUrl: "https://app.gullycore.xyz", fetch: f });
    const r = await c.tryQuote({ chainId: 99901, tokenIn: NATIVE, tokenOut: COIN, amountIn: 10n ** 15n });
    expect(r).toEqual({
      ok: false,
      reason: "no-route",
      diagnostics: [
        { sourceId: "GULLYCORE_INFINITY_CL", outcome: "no-pool" },
        { sourceId: "GULLYCORE_INFINITY_BIN", outcome: "no-pool" },
      ],
    });
    await expect(c.quote({ chainId: 99901, tokenIn: NATIVE, tokenOut: COIN, amountIn: 10n ** 15n })).rejects.toMatchObject({ code: "NO_ROUTE" });
  });

  it("tryQuote still throws every other error", async () => {
    const { f } = fake(429, { error: { code: "RATE_LIMITED", message: "slow down" } });
    const c = new GullyCoreRouterClient({ baseUrl: "https://app.gullycore.xyz", fetch: f });
    await expect(c.tryQuote({ chainId: 99901, tokenIn: NATIVE, tokenOut: COIN, amountIn: 1n })).rejects.toBeInstanceOf(GullyCoreRouterError);
  });
});
