// What was this token worth when each holder walked in?
//
// Helius prices what a wallet holds *now*. Nothing in it answers "and what was
// the market cap when they bought", which is the only number that turns an
// entry timestamp into a verdict — a dormant wallet that woke up at $40k and a
// dormant wallet that woke up at $4M are not the same wallet.
//
// GeckoTerminal's OHLCV endpoint answers it, free and keyless, and returns up
// to 1000 candles per call. So an entire scan's worth of entry prices costs two
// or three calls total rather than one per holder, and none of them are Helius
// credits.
//
// Everything here is best-effort and never throws. A token GeckoTerminal has
// never indexed, a pool with no candles, or an entry older than any pool we can
// see all report unknown, which the UI renders as a dash. A confident wrong
// entry price is worse than no entry price: it would show up as a precise,
// completely fictional multiple next to someone's wallet.

const HOST = "https://api.geckoterminal.com/api/v2/networks/solana/pools";
const LIMIT = 1000; // hard cap on candles per call, set by the API
const TIMEOUT = 10000;

// Resolution below which the early-entry pass is pointless. At five minutes a
// sniper and the buyer after them are already in different candles.
const FINE_ENOUGH = 300;

// How far back the free endpoint actually goes. Measured, not documented: the
// oldest BONK pool on DexScreener was created in December 2022 and its day
// candles still start 184 days ago, and two other pools of different ages
// stopped at the same wall. Anything older than this is unanswerable at every
// resolution, so asking for a range wider than it only buys coarser candles
// over the window that does exist — a year-old token would get day candles
// where 12-hour ones cover everything retained.
const RETENTION = 190 * 86400;

// Fine to coarse. The first step whose 1000 candles span the whole range wins,
// so a token minted this morning gets minute resolution and a year-old one gets
// days, both in a single call.
const STEPS = [
  { tf: "minute", aggregate: 1, width: 60 },
  { tf: "minute", aggregate: 5, width: 300 },
  { tf: "minute", aggregate: 15, width: 900 },
  { tf: "hour", aggregate: 1, width: 3600 },
  { tf: "hour", aggregate: 4, width: 14400 },
  { tf: "hour", aggregate: 12, width: 43200 },
  { tf: "day", aggregate: 1, width: 86400 },
];

const pickStep = (span) =>
  STEPS.find((s) => s.width * LIMIT >= span) ?? STEPS[STEPS.length - 1];

// One page of candles, oldest first. The API hands them back newest first,
// which is the wrong order for a binary search.
//
// The free tier allows 30 calls a minute. A scan spends two or three, so the
// only way to meet a 429 is to land on someone else's, and one short wait
// clears it — without the retry a single unlucky moment blanks the entry
// columns for the whole scan.
async function fetchCandles(pool, step, before, attempt = 0) {
  const qs = new URLSearchParams({
    aggregate: String(step.aggregate),
    limit: String(LIMIT),
    currency: "usd",
  });
  if (before) qs.set("before_timestamp", String(Math.floor(before)));

  const res = await fetch(`${HOST}/${pool}/ohlcv/${step.tf}?${qs}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT),
    cache: "no-store",
  });
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    return fetchCandles(pool, step, before, attempt + 1);
  }
  if (!res.ok) return [];

  const list = (await res.json())?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];

  return list
    .map((c) => ({ ts: Number(c[0]), open: Number(c[1]), close: Number(c[4]) }))
    .filter((c) => Number.isFinite(c.ts) && c.open > 0 && c.close > 0)
    .sort((a, b) => a.ts - b.ts);
}

// Price at t from one layer of candles, or null if t falls outside what this
// layer covers. Interpolating across the candle rather than taking an endpoint
// keeps the error under half a candle either way: on a launch-day candle that
// opened at $30k and closed at $900k, "open" and "close" are both wrong by 30x
// and the answer depends entirely on where in the candle the buy landed.
function priceFromLayer(layer, t) {
  const { rows, width } = layer;
  if (!rows.length || t < rows[0].ts || t > rows[rows.length - 1].ts + width) return null;

  let lo = 0;
  let hi = rows.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].ts <= t) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best === -1) return null;

  const c = rows[best];
  const dt = t - c.ts;
  // Past the end of its own candle means nothing traded in the gap, and a price
  // with no trades behind it has not moved. The last print stands.
  if (dt > width) return c.close;
  return c.open + (c.close - c.open) * (width ? dt / width : 1);
}

// Builds a price lookup covering every timestamp handed in. Returns null when
// there is nothing to look up against, so callers can skip the whole feature
// rather than branch on every holder.
export async function entryPrices(market, timestamps) {
  try {
    const pools = [...new Set([market?.pairAddress, market?.earliestPairAddress].filter(Boolean))];
    const stamps = timestamps.filter((t) => Number.isFinite(t) && t > 0);
    if (!pools.length || !stamps.length) return null;

    const now = Math.floor(Date.now() / 1000);
    const oldest = Math.min(...stamps);
    const span = Math.min(now - oldest, RETENTION);
    const step = pickStep(span + Math.max(3600, span * 0.02));

    const layers = [];
    let calls = 0;
    let base = null;

    // The deepest pool first, since that is where the price actually is. A
    // migrated token's deepest pool was created at migration though, so if its
    // history starts after the earliest entry we spend one more call on the
    // pool that existed at launch.
    for (const pool of pools) {
      const rows = await fetchCandles(pool, step, null);
      calls++;
      if (rows.length) {
        layers.push({ rows, width: step.width });
        base ??= pool;
        if (rows[0].ts <= oldest) break;
      }
    }
    if (!layers.length) return null;

    // Early entries are where price moves fastest and where a wide candle says
    // least. One extra call at minute resolution over the window the earliest
    // entries fall in, and only when the coarse pass is actually coarser.
    //
    // The window starts at the earliest entry the coarse pass could reach, not
    // at the earliest entry asked for. An entry from before any pool we can see
    // is unanswerable at every resolution, and aiming the fine call at it just
    // spends a request on empty candles.
    const reachable = layers.reduce((lo, l) => Math.min(lo, l.rows[0].ts), Infinity);
    const from = Math.max(oldest, reachable);
    if (step.width > FINE_ENOUGH && stamps.some((t) => t >= reachable)) {
      const fine = STEPS[0];
      const rows = await fetchCandles(base, fine, from + fine.width * LIMIT);
      calls++;
      if (rows.length) layers.unshift({ rows, width: fine.width });
    }

    const priceAt = (t) => {
      if (!Number.isFinite(t) || t <= 0) return null;
      for (const layer of layers) {
        const p = priceFromLayer(layer, t);
        if (p !== null && p > 0) return p;
      }
      return null;
    };

    return {
      priceAt,
      meta: {
        pool: base,
        // The resolution the finest layer answers at, which is what the UI
        // needs to say honestly how sharp these numbers are.
        resolutionSec: layers[0].width,
        coarseSec: step.width,
        coveredFrom: layers[layers.length - 1].rows[0].ts,
        calls,
      },
    };
  } catch {
    return null; // never fatal: entry pricing is context, not the audit
  }
}
