// Per-IP scan limit.
//
// A scan costs roughly 260 Helius calls, and /api/scan is public. Without this,
// one stranger with a loop drains a month of credits in an afternoon.
//
// Best-effort by design: the counter lives in instance memory, so on serverless
// each cold instance starts fresh and a determined attacker gets a multiple of
// the limit rather than exactly it. That still turns "unlimited" into "bounded
// per instance", which is the difference that matters. A shared store (the same
// one lib/store.js should move to) makes it exact.

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 20;

const hits = (globalThis.__scanHits ??= new Map());

export function clientIp(req) {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

// Returns null when allowed, or seconds to wait when over the limit.
export function rateLimit(ip, max = MAX_PER_WINDOW) {
  const now = Date.now();

  // Opportunistic sweep: no timers on serverless, so expire on access.
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (now - v[0] > WINDOW_MS) hits.delete(k);
  }

  const seen = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (seen.length >= max) {
    return Math.ceil((WINDOW_MS - (now - seen[0])) / 1000);
  }

  seen.push(now);
  hits.set(ip, seen);
  return null;
}
