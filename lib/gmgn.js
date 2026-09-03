// GMGN, for the one question this codebase cannot answer on its own.
//
// Everything in lib/rating.js is scoped to the token being scanned, because a
// wallet's record across every token it has ever traded is not reachable from
// an RPC at any sane cost — it needs thousands of signatures per wallet parsed
// and a price history per token to value them against. GMGN has already done
// that work. One key, and a holder stops being "up 90x on this token" and
// starts being "13% win rate over 439 tokens, down $174k this month", which is
// a completely different read on the same wallet.
//
// Optional by design. With no GMGN_API_KEY the scan runs exactly as before and
// the UI falls back to the this-token record, so nothing here is load-bearing.
//
// Two endpoints, because they are shaped differently:
//   wallet_profits  POST, takes every address at once  — one call per scan
//   wallet_stats    GET, one address per call          — one call per holder
// The winrate only exists on the second, which is why it is worth the calls.

const HOST = "https://openapi.gmgn.ai";
const TIMEOUT = 12000;

// The free tier bans an IP for repeated violations rather than just refusing
// the call, so this is throttled deliberately hard and runs serially. Twenty-two
// wallets fired five at a time earned a RATE_LIMIT_BANNED within seconds, and
// the ban outlives the scan that caused it — the cost of being greedy here is
// paid by the next scan, not this one.
// Measured, not guessed: 1.3s earned a ban, 2s ran clean over repeated probes.
const MIN_INTERVAL_MS = 2000;
const MAX_BACKOFF_MS = 20000;

let nextAt = 0;

async function throttle() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_INTERVAL_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export const gmgnConfigured = () => Boolean(process.env.GMGN_API_KEY);

// Auth for read routes is the key plus a timestamp and a nonce. The server
// checks the timestamp within a few seconds and rejects replays, so these
// cannot be hoisted out and reused across a scan.
function authQuery(extra = {}) {
  return new URLSearchParams({
    ...extra,
    timestamp: String(Math.floor(Date.now() / 1000)),
    client_id: crypto.randomUUID(),
  });
}

const headers = () => ({
  "X-APIKEY": process.env.GMGN_API_KEY,
  "Content-Type": "application/json",
  "User-Agent": "holder-audit",
});

async function call(path, { method = "GET", query = {}, body = null, attempt = 0 } = {}) {
  await throttle();
  const qs = authQuery(query);
  for (const [k, list] of Object.entries(query)) {
    if (Array.isArray(list)) {
      qs.delete(k);
      for (const v of list) qs.append(k, v);
    }
  }
  const res = await fetch(`${HOST}${path}?${qs}`, {
    method,
    headers: headers(),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT),
    cache: "no-store",
  });
  // A 429 carries reset_at, so wait for what the server actually asked for
  // rather than guessing, and give up rather than hammering an IP that is
  // already banned.
  if (res.status === 429) {
    if (attempt >= 1) return null;
    let wait = 5000;
    try {
      const body429 = await res.json();
      const resetAt = Number(body429?.reset_at);
      if (Number.isFinite(resetAt) && resetAt > 0) {
        wait = Math.min(MAX_BACKOFF_MS, Math.max(1000, resetAt * 1000 - Date.now() + 500));
      }
    } catch {
      // fall through to the default wait
    }
    await new Promise((r) => setTimeout(r, wait));
    return call(path, { method, query, body, attempt: attempt + 1 });
  }
  if (!res.ok) return null;
  const json = await res.json();
  return json?.code === 0 ? json.data : null;
}

// Realised and unrealised profit over the window, for every wallet at once.
async function profits(addresses, period) {
  const data = await call("/v1/user/wallet_profits", {
    method: "POST",
    body: { chain: "sol", period, wallet_addresses: addresses },
  });
  const list = data?.list ?? (Array.isArray(data) ? data : []);
  return new Map(list.map((o) => [o.wallet_address, o]));
}

// Win rate and the shape of it: how many of their tokens were total losses,
// how many went 5x. A 13% win rate carried by four 5x winners is a different
// trader from a 13% win rate that never had one.
async function stats(address, period) {
  const data = await call("/v1/user/wallet_stats", {
    query: { chain: "sol", wallet_address: address, period },
  });
  return data?.wallet_address ? data : null;
}

// Never throws and never blocks the scan. A wallet GMGN has no record of comes
// back null, and the UI shows the this-token record instead.
export async function walletRecords(addresses, { period = "30d", statsFor = null } = {}) {
  if (!gmgnConfigured() || !addresses.length) return { records: new Map(), error: null };

  let byProfit = new Map();
  let error = null;
  try {
    byProfit = await profits(addresses, period);
    if (!byProfit.size) error = "rate-limited";
  } catch {
    error = "unreachable";
  }

  const out = new Map();
  // Win rate costs a call per wallet against a tier that bans on overuse, so
  // only the wallets worth the spend get one. Everyone else keeps the profit
  // numbers from the batch call above, which cost nothing extra.
  const wantStats = new Set(statsFor ?? addresses);

  for (const address of addresses) {
    let s = null;
    if (wantStats.has(address)) {
      try {
        s = await stats(address, period);
      } catch {
        // leave it null; a missing record is reported as missing, never as a finding
      }
    }
    {
        const p = byProfit.get(address);
        if (!s && !p) continue;

        const pnl = s?.pnl_stat ?? {};
        const common = s?.common ?? {};
        const tokens = pnl.token_num ?? 0;

        out.set(address, {
          period,
          // Whether the per-wallet stats call actually landed. Without this a
          // rate-limited lookup is indistinguishable from a wallet that has
          // genuinely traded nothing, and the rating happily printed "only 0
          // tokens traded" about a wallet it had simply failed to ask about.
          statsKnown: Boolean(s),
          // Win rate arrives as a fraction and is meaningless on a handful of
          // tokens, so it is withheld under five rather than shown as 0% or
          // 100% off a sample that cannot support either.
          winRate: tokens >= 5 && Number.isFinite(pnl.winrate) ? pnl.winrate * 100 : null,
          tokens,
          // All three, because "up $65k realised" and "up $65k realised with
          // $200k still open and underwater" are different positions. The batch
          // call carries every one of these for every wallet at no extra cost,
          // so nobody is missing them for want of a per-wallet lookup.
          realisedUsd: num(p?.realized_profit ?? s?.realized_profit),
          unrealisedUsd: num(p?.unrealized_profit),
          costUsd: num(p?.realized_profit_cost),
          // Summed here rather than taken from the API's total_profit, which is
          // all-time and not the period. Printed under a "last 30 days" heading
          // it produced $232bn for an exchange wallet whose realised figure for
          // the period was $265m — a number nobody can read as anything but a
          // bug, sitting next to numbers that were correct.
          netUsd: sum(p?.realized_profit, p?.unrealized_profit),
          // All-time, kept and labelled as such. It is the difference between a
          // trader having a bad month and a trader who has never had a good one.
          //
          // Bounded, because the upstream figure is an aggregate that does not
          // hold up on custodial wallets: one exchange hot wallet came back
          // with $232bn all-time next to $265m for the period. No individual
          // trading record reaches ten figures, so past that the number is
          // measuring something else and is withheld rather than printed.
          allTimeRealisedUsd: sane(p?.total_realized_profit, 1e9),
          buys: p?.buy ?? s?.buy ?? null,
          sells: p?.sell ?? s?.sell ?? null,
          // Distribution of outcomes across their tokens.
          rugged: pnl.pnl_lt_nd5_num ?? 0, // down more than 50%
          losers: pnl.pnl_nd5_0x_num ?? 0,
          small: pnl.pnl_0x_2x_num ?? 0,
          good: pnl.pnl_2x_5x_num ?? 0,
          moon: pnl.pnl_gt_5x_num ?? 0,
          avgHoldSec: pnl.avg_holding_period ?? null,
          // Who this is, when GMGN knows. A launcher trading its own tokens and
          // a wallet tagged for wash trading are both disqualifying, and
          // neither is visible from the chain data this app fetches.
          tags: common.tags ?? [],
          createdTokens: common.created_token_count ?? 0,
          twitter: common.twitter_username || null,
          followers: common.followers_count ?? 0,
          firstSeen: common.created_at || null,
        });
    }
  }

  if (!out.size && !error) error = "no record";
  return { records: out, error };
}

// A value only if it is inside what the quantity can plausibly be.
function sane(v, limit) {
  const n = num(v);
  return n !== null && Math.abs(n) <= limit ? n : null;
}

// Null unless both sides are real. A sum where one term silently became zero
// is a wrong number that looks like a right one.
function sum(a, b) {
  const x = num(a);
  const y = num(b);
  if (x === null && y === null) return null;
  return (x ?? 0) + (y ?? 0);
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
