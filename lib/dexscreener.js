// Market context from DexScreener. Free, no key, no rate limit worth worrying
// about at one call per scan.
//
// Deliberately non-fatal: a token with no pair yet is still worth auditing, and
// the holder analysis does not depend on any of this.

export async function getMarket(mint) {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (!res.ok) return null;

    const pairs = (await res.json())?.pairs ?? [];
    if (!pairs.length) return null;

    // Deepest pool is the one that matters; the rest are usually dust forks.
    const best = pairs.reduce((a, b) =>
      (b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a
    );

    // The earliest pool across every pair, which is a different pair from the
    // deepest one on any token that has migrated. Used as the fallback estimate
    // of creation time, so it has to come from all pairs rather than from best.
    // It is also the only pool that existed when the earliest holders bought,
    // so lib/prices.js falls back to it when the deepest pool's candle history
    // starts after the first entry.
    const dated = pairs.filter((p) => p.pairCreatedAt);
    const earliest = dated.length
      ? dated.reduce((a, b) => (b.pairCreatedAt < a.pairCreatedAt ? b : a))
      : null;

    return {
      earliestPairCreatedAt: earliest?.pairCreatedAt ?? null,
      earliestPairAddress: earliest?.pairAddress ?? null,
      dex: best.dexId ?? null,
      pairAddress: best.pairAddress ?? null,
      priceUsd: best.priceUsd ? Number(best.priceUsd) : null,
      liquidityUsd: best.liquidity?.usd ?? null,
      fdv: best.fdv ?? null,
      marketCap: best.marketCap ?? null,
      volume24h: best.volume?.h24 ?? null,
      change24h: best.priceChange?.h24 ?? null,
      buys24h: best.txns?.h24?.buys ?? null,
      sells24h: best.txns?.h24?.sells ?? null,
      pairCreatedAt: best.pairCreatedAt ?? null,
      url: best.url ?? null,
      pairCount: pairs.length,
    };
  } catch {
    return null;
  }
}
