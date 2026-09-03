// When was this mint actually created?
//
// The obvious answer — walk getSignaturesForAddress back to the oldest signature
// on the mint account — does not work on anything that trades. Every Token-2022
// transferChecked and every swap puts the mint in the account keys, so an active
// memecoin accumulates hundreds of thousands of signatures. Paging back 500,000
// of them on TOAD still did not reach the beginning. There is no RPC method that
// jumps to an account's first transaction, so the on-chain route is out.
//
// Both sources below are free and keyless. They are indexes, not the chain, so
// treat the result as "first observed" rather than proof. They agreed to within
// four seconds on the token this was built against.

const JUP = "https://lite-api.jup.ag/tokens/v2/search";

// Jupiter reports firstPool.createdAt, which for a launchpad token is the mint
// transaction itself. Also hands back the dev wallet and launchpad for free.
async function fromJupiter(mint) {
  const res = await fetch(`${JUP}?query=${mint}`, {
    signal: AbortSignal.timeout(8000),
    cache: "no-store",
  });
  if (!res.ok) return null;

  const body = await res.json();
  const list = Array.isArray(body) ? body : body?.tokens ?? [body];
  const t = list.find((x) => x?.id === mint) ?? list[0];
  if (!t) return null;

  const iso = t.firstPool?.createdAt ?? t.createdAt ?? null;
  const ts = iso ? Math.floor(Date.parse(iso) / 1000) : null;
  if (!Number.isFinite(ts) || ts <= 0) return null;

  return {
    mintedTs: ts,
    mintedSource: "jupiter",
    dev: t.dev ?? null,
    launchpad: t.launchpad ?? null,
    graduatedAt: t.graduatedAt ? Math.floor(Date.parse(t.graduatedAt) / 1000) : null,
  };
}

// Fallback: the oldest pool DexScreener knows about. Later than the mint by
// however long the deployer waited to add liquidity, so it is an upper bound.
// Must be the earliest pair, not the deepest — a token that migrated has its
// biggest pool created at migration, which on TOAD was 23 days after the mint.
function fromMarket(market) {
  const ts = market?.earliestPairCreatedAt;
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return { mintedTs: Math.floor(ts / 1000), mintedSource: "dexscreener-pair" };
}

// Never throws. An unknown creation time is reported as unknown; a wrong one
// that looks precise is worse than no answer.
export async function getCreation(mint, market) {
  try {
    const jup = await fromJupiter(mint);
    if (jup) return jup;
  } catch {
    // fall through to the market fallback
  }
  return fromMarket(market) ?? { mintedTs: null, mintedSource: null };
}
