// Scan orchestrator.
//
// Call budget for a 50-holder scan on a token with ~8k holders:
//   holder pages           ~8
//   batched owner lookups   1
//   entry tx per holder    50
//   wallet enrichment      50-150   (cached after the first time you see a wallet)
//   parsed txs              2-3
//   -----------------------------
//   roughly 110-210 calls. On the Helius free tier that is a few hundred scans a
//   month, provided the wallet cache is doing its job.

import { Helius } from "./helius.js";
import { SolanaAdapter } from "./solana.js";
import { classifyAll, normaliseParams, FLAGGED, isNotable, applyTraderTags } from "./classify.js";
import { deployerHops } from "./funding.js";
import { getWallet, putWallet, cacheSize, getGmgn, putGmgn } from "./store.js";
import { getMarket } from "./dexscreener.js";
import { getCreation } from "./creation.js";
import { entryPrices } from "./prices.js";
import { tokenActivity, valueActivity } from "./activity.js";
import { closedTrades, rateHolder } from "./rating.js";
import { walletRecords, gmgnConfigured } from "./gmgn.js";

const LAMPORTS = 1e9;

export async function runScan(mint, rawParams = {}, onProgress = () => {}) {
  const params = normaliseParams(rawParams);
  const started = Date.now();
  const h = new Helius();
  const sol = new SolanaAdapter(h);
  let cacheHits = 0;

  onProgress({ stage: "Reading the mint account" });
  const token = await sol.getToken(mint);

  onProgress({ stage: "Finding the deploy transaction" });
  Object.assign(token, await sol.getLaunch(mint));

  onProgress({ stage: "Paging every token account" });
  const { holders: raw, excluded, totals } = await sol.getHolders(mint, { topN: params.topN });
  if (!raw.length) throw new Error("No holders found. Check the mint address.");

  const circulating = positive(token.supply - totals.excludedAmount);

  const market = await getMarket(mint);

  // Creation time comes from an index, not from paging the mint's signatures.
  // Needs market for its fallback, so it has to run after getMarket.
  onProgress({ stage: "Resolving the mint date" });
  Object.assign(token, await getCreation(mint, market));

  onProgress({ stage: `Enriching ${raw.length} wallets`, total: raw.length, done: 0 });
  let done = 0;

  const built = await mapLimit(raw, 5, async (hd) => {
    // Entry first: enrichment needs entryTs to measure the dormancy gap.
    const entry = await sol.entryTx(hd.tokenAccount);

    let wallet = getWallet(hd.owner);
    if (wallet) cacheHits++;
    else {
      wallet = await sol.enrich(hd.owner);
      putWallet(wallet);
    }

    // Portfolio value rides in the same cache entry. It is the second call per
    // wallet, and the reason a cold scan costs about 50 more than it did before
    // whale tiers were priced in dollars. Backfilled separately so entries
    // cached before pricing existed are not all reported as unpriced.
    if (wallet.usdKnown === undefined) {
      Object.assign(wallet, await sol.portfolio(hd.owner));
      putWallet(wallet);
    }

    done++;
    if (done % 5 === 0 || done === raw.length) {
      onProgress({ stage: `Enriching ${raw.length} wallets`, total: raw.length, done });
    }

    return {
      owner: hd.owner,
      amount: hd.amount,
      pctSupply: pct(hd.amount, positive(token.supply)),
      pctCirculating: pct(hd.amount, circulating),
      nativeSol: Number(hd.nativeBalance ?? 0n) / LAMPORTS,
      nAccounts: hd.nAccounts,
      entrySlot: entry.entrySlot ?? 0,
      entryTs: entry.entryTs ?? 0,
      // Kept for the activity pass below, which runs after classification so it
      // only pays for the holders that will be shown.
      sigs: entry.sigs ?? null,
      activity: null,
      entryType: "unknown",
      firstTxTs: wallet.firstTxTs ?? 0,
      lastTxTs: wallet.lastTxTs ?? 0,
      txCount: wallet.txCount ?? 0,
      txCountExact: wallet.txCountExact !== false,
      funder: wallet.funder ?? null,
      recentTs: wallet.recentTs ?? [],
      usdKnown: wallet.usdKnown === true,
      usdTotal: wallet.usdTotal ?? 0,
      stableUsd: wallet.stableUsd ?? 0,
      positions: wallet.positions ?? [],
      positionCount: wallet.positionCount ?? 0,
      labels: [],
      reasons: [],
    };
  });

  onProgress({ stage: "Tracing funding graph" });
  const funderMap = Object.fromEntries(built.map((x) => [x.owner, x.funder]));
  const hops = token.deployer ? deployerHops(token.deployer, funderMap, params.insiderMaxHops) : {};

  onProgress({ stage: "Classifying" });
  classifyAll(built, token, params, hops);

  // Trade history costs a call per holder, so it runs after classification and
  // only for the holders the table will show — on a typical token that is
  // twenty wallets rather than fifty, and the rest were never going to have
  // their history read.
  const shown = built.filter((x) => isNotable(x, params));
  // Says "of the N scanned" on purpose. Every holder above was enriched and
  // classified; this stage is the subset that survived the reporting floor, and
  // a bare "reading 21 trade histories" after "enriching 50 wallets" reads like
  // the scan quietly gave up on the other 29.
  const tracing = `Reading trades for ${shown.length} notable wallets of ${built.length} scanned`;
  onProgress({ stage: tracing, total: shown.length, done: 0 });
  let traced = 0;
  await mapLimit(shown, 5, async (x) => {
    x.activity = await tokenActivity(h, { sigs: x.sigs, owner: x.owner, mint });
    traced++;
    if (traced % 5 === 0 || traced === shown.length) {
      onProgress({ stage: tracing, total: shown.length, done: traced });
    }
  });

  // The one thing this codebase cannot work out for itself: how these wallets
  // have done across every token they have ever traded. Optional — with no key
  // the map is empty and the UI falls back to the this-token record.
  let gmgnError = null;
  if (gmgnConfigured()) {
    // Cached records first. GMGN's free tier bans an IP that asks too often, so
    // the wallet cache is what makes this survive repeated scans at all.
    const missing = [];
    for (const x of shown) {
      const hit = getGmgn(x.owner);
      if (hit) x.gmgn = hit;
      else missing.push(x);
    }

    if (missing.length) {
      // Win rate costs one throttled call each. The batch profits call covers
      // everyone for free, so the per-wallet spend goes to the biggest holders,
      // where knowing whether the money is smart actually changes the read.
      const statsFor = missing
        .slice()
        .sort((a, b) => (b.usdTotal ?? 0) - (a.usdTotal ?? 0))
        .slice(0, params.gmgnStatsTop)
        .map((x) => x.owner);

      onProgress({
        stage: `Looking up trader records: ${statsFor.length} win rates, ${missing.length} profit records`,
      });
      try {
        const { records, error } = await walletRecords(missing.map((x) => x.owner), {
          statsFor: new Set(statsFor),
        });
        gmgnError = error;
        for (const x of missing) {
          const rec = records.get(x.owner) ?? null;
          x.gmgn = rec;
          if (rec) putGmgn(x.owner, rec);
        }
      } catch {
        gmgnError = "unreachable";
      }
    }
  }

  // Who these wallets are, now that GMGN has answered. Has to run after the
  // lookup and therefore after classifyAll, which is why it is a separate pass
  // that also recomputes the primary label.
  applyTraderTags(shown);

  // What the token was worth when each of them entered, and what every trade
  // above was worth when it happened. Free and keyless, off GeckoTerminal
  // rather than Helius, and two or three calls for the whole scan.
  onProgress({ stage: "Pricing entries" });
  const pricing = await priceEntries(built, token, market);

  built.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));

  return serialise({
    token, market, holders: built, excluded, totals, circulating, params, pricing,
    gmgnStatus: gmgnConfigured() ? gmgnError : "no key",
    apiCalls: h.calls,
    cacheHits,
    cacheSize: cacheSize(),
    elapsed: Math.round((Date.now() - started) / 1000),
  });
}

// Entry price, and the market cap it implies, onto every holder that has an
// entry timestamp. Mutates in place and returns what the footer needs to say
// how the numbers were arrived at.
//
// The supply the market cap is multiplied by is whatever DexScreener itself
// divided by to reach the market cap it reports. Using total supply instead
// would quietly switch to FDV, so a holder's "entry at $2M" would not be
// comparable to the $2M market cap shown three rows above it on the same page.
async function priceEntries(holders, token, market) {
  const index = await entryPrices(
    market,
    holders.map((h) => h.entryTs)
  );
  if (!index) return null;

  const basis =
    market?.marketCap > 0 && market?.priceUsd > 0
      ? market.marketCap / market.priceUsd
      : token.uiSupply || null;

  const spot = market?.priceUsd > 0 ? market.priceUsd : null;
  let priced = 0;
  for (const h of holders) {
    // Every trade, valued at the price when it happened, so a wallet that
    // added at $40k and again at $2M gets a basis between the two rather than
    // whichever one we happened to look at.
    h.pnl = valueActivity(h.activity, index.priceAt, {
      balance: Number(h.amount) / 10 ** (token.decimals || 0),
      spot,
    });
    // Closed-trade record on this token: which sells were above the cost the
    // position had reached by then, and what came out in the last 30 days.
    h.record = closedTrades(h.activity, index.priceAt);
    h.trades = (h.activity?.events ?? []).map((e) => {
      const px = index.priceAt(e.ts);
      return {
        ts: e.ts,
        amount: e.amount,
        swap: e.swap,
        mcap: px && basis ? px * basis : null,
        usd: px ? Math.abs(e.amount) * px : null,
      };
    });

    const entry = index.priceAt(h.entryTs);
    if (!entry) continue;
    priced++;
    h.entryPriceUsd = entry;
    h.entryMcap = basis ? entry * basis : null;
    // Change in the token's price since they walked in. Not their realised PnL:
    // we cannot see what they bought at, only when, and anyone who has added or
    // trimmed since has a different cost basis. It is the honest version of the
    // question, and it is the one that says whether a dormant wallet woke up
    // early or late.
    h.pnlPct = market?.priceUsd > 0 ? (market.priceUsd / entry - 1) * 100 : null;
  }

  return {
    ...index.meta,
    priced,
    basis: basis && market?.marketCap > 0 ? "marketcap" : "supply",
  };
}

// Trades collapsed into days, newest first. Market cap is averaged over the
// day's trades weighted by nothing in particular — it is there to say roughly
// where the token was while they were trading, not to price any one fill.
function byDay(trades) {
  const days = new Map();
  for (const t of trades) {
    const key = Math.floor(t.ts / 86400) * 86400;
    const d = days.get(key) ?? {
      day: key, boughtUsd: 0, soldUsd: 0, boughtAmt: 0, soldAmt: 0, mcSum: 0, mcN: 0, n: 0,
    };
    if (t.amount > 0) {
      d.boughtUsd += t.usd ?? 0;
      d.boughtAmt += t.amount;
    } else {
      d.soldUsd += t.usd ?? 0;
      d.soldAmt += -t.amount;
    }
    if (t.mcap) {
      d.mcSum += t.mcap;
      d.mcN++;
    }
    d.n++;
    days.set(key, d);
  }
  return [...days.values()]
    .sort((a, b) => b.day - a.day)
    .map((d) => ({
      day: d.day,
      trades: d.n,
      boughtUsd: Math.round(d.boughtUsd),
      soldUsd: Math.round(d.soldUsd),
      boughtAmt: d.boughtAmt,
      soldAmt: d.soldAmt,
      mcap: d.mcN ? Math.round(d.mcSum / d.mcN) : null,
    }));
}

// The supply the market cap divides by, recovered the same way priceEntries
// works it out, so an average entry price converts to a market cap on the same
// scale as every other market cap on the page.
const basisFor = (r) =>
  r.market?.marketCap > 0 && r.market?.priceUsd > 0
    ? r.market.marketCap / r.market.priceUsd
    : r.token.uiSupply || null;

// BigInt does not survive JSON, so everything crossing the wire is converted
// here in one place rather than scattered through the UI.
function serialise(r) {
  const { token, holders, totals } = r;
  const dec = token.decimals || 0;
  const spot = r.market?.priceUsd > 0 ? r.market.priceUsd : null;

  const counts = {};
  for (const h of holders) counts[h.primaryLabel] = (counts[h.primaryLabel] ?? 0) + 1;

  const flaggedPct = holders
    .filter((h) => FLAGGED.has(h.primaryLabel))
    .reduce((s, h) => s + h.pctCirculating, 0);

  return {
    scannedAt: Date.now(),
    params: r.params,
    token: {
      mint: token.mint,
      name: token.name ?? null,
      symbol: token.symbol ?? null,
      decimals: dec,
      supply: token.supply.toString(),
      uiSupply: token.uiSupply,
      mintAuthority: token.mintAuthority,
      freezeAuthority: token.freezeAuthority,
      updateAuthority: token.updateAuthority ?? null,
      mutable: token.mutable ?? null,
      deployer: token.deployer ?? null,
      launchTs: token.launchTs ?? null,
      launchSlot: token.launchSlot ?? null,
      launchTruncated: token.launchTruncated ?? false,
      mintedTs: token.mintedTs ?? null,
      mintedSource: token.mintedSource ?? null,
      launchpad: token.launchpad ?? null,
    },
    market: r.market,
    // Why the trader record is missing, when it is. The block that shows it
    // must never quietly substitute a different measurement under the same
    // heading, so the UI needs to be able to say what went wrong instead.
    gmgnStatus: r.gmgnStatus,
    // Null when the token has no pool GeckoTerminal indexes. The UI reads this
    // to say which resolution the entry numbers are good to, rather than
    // printing a day-wide candle as if it were the price at a given second.
    pricing: r.pricing,
    stats: {
      uniqueOwners: totals.uniqueOwners,
      totalTokenAccounts: totals.totalTokenAccounts,
      pooledPct: pct(totals.excludedAmount, positive(token.supply)),
      circulating: r.circulating.toString(),
      topNPct: round(holders.reduce((s, h) => s + h.pctCirculating, 0)),
      flaggedPct: round(flaggedPct),
      counts,
      apiCalls: r.apiCalls,
      cacheHits: r.cacheHits,
      cacheSize: r.cacheSize,
      elapsed: r.elapsed,
      scanned: holders.length,
      notable: holders.filter((h) => isNotable(h, r.params)).length,
      // Left out because their net worth is unknown, not because it is small.
      // Surfaced so the omission is visible rather than silent.
      unpriced: holders.filter((h) => !h.usdKnown && !isNotable(h, r.params)).length,
      // Share of circulating supply the shown holders account for, so a short
      // table still says how much of the token it is describing.
      notablePct: round(
        holders.filter((h) => isNotable(h, r.params)).reduce((s, h) => s + h.pctCirculating, 0)
      ),
    },
    excluded: r.excluded.map((e) => ({
      owner: e.owner,
      kind: e.kind,
      pct: round(pct(BigInt(e.amount), positive(token.supply))),
    })),
    holders: holders.map((h, i) => {
      const uiAmount = Number(h.amount) / 10 ** dec;
      return {
      rank: i + 1,
      owner: h.owner,
      uiAmount,
      pct: round(h.pctCirculating, 3),
      pctSupply: round(h.pctSupply, 3),
      label: h.primaryLabel,
      labels: h.labels,
      reasons: h.reasons,
      txCount: h.txCount,
      txExact: h.txCountExact,
      nativeSol: round(h.nativeSol, 3),
      funder: h.funder,
      firstTxTs: h.firstTxTs,
      lastTxTs: h.lastTxTs,
      entryTs: h.entryTs,
      entrySlot: h.entrySlot,
      dormantGapDays: h.dormantGapDays ?? null,
      dormantGapSec: h.dormantGapSec ?? null,
      lastActiveBeforeTs: h.lastActiveBeforeTs ?? null,
      // Whether this token was the first thing the wallet ever did. Distinct
      // from an unknown gap: one says "brand new", the other says "we could not
      // see far enough back", and they must not render the same.
      firstEverAction: h.dormantGapSec === null && h.firstTxTs > 0 && h.entryTs > 0
        ? h.firstTxTs >= h.entryTs
        : false,
      usdKnown: h.usdKnown === true,
      usdTotal: Math.round(h.usdTotal ?? 0),
      stableUsd: Math.round(h.stableUsd ?? 0),
      positionCount: h.positionCount ?? 0,
      // Whether the table shows this holder. Every scanned holder still ships,
      // because the supply bar, the percentages and the counts all describe the
      // full scanned set and would be wrong computed over a filtered one — the
      // top holder being left out does not make the rest add up differently.
      notable: isNotable(h, r.params),
      // The whole kept list, not the top five. The filtered tier views break a
      // whale's portfolio out position by position, and five entries is not a
      // portfolio — a wallet with $3M of its $4M in USDC reads completely
      // differently from one holding twelve memecoins, and that is the
      // difference the breakdown exists to show.
      positions: (h.positions ?? []).map((z) => ({
        symbol: z.symbol,
        usd: Math.round(z.usd),
      })),
      // Entry context. All null together when the entry could not be priced,
      // so the UI has one thing to test rather than four.
      entryPriceUsd: h.entryPriceUsd ?? null,
      entryMcap: h.entryMcap ? Math.round(h.entryMcap) : null,
      pnlPct: Number.isFinite(h.pnlPct) ? round(h.pnlPct, 1) : null,
      // This balance valued then, and the same balance valued now. Not cost and
      // proceeds: it is today's position rewound to the entry price, which is
      // the real number only for a holder who has neither added nor trimmed.
      // `pnl` below is the real one when the history could be read.
      entryValueUsd: h.entryPriceUsd ? Math.round(uiAmount * h.entryPriceUsd) : null,
      positionUsd: spot ? Math.round(uiAmount * spot) : null,
      buys: h.activity?.buyCount ?? null,
      sells: h.activity?.sellCount ?? null,
      record: h.record
        ? {
            closes: h.record.closes,
            wins: h.record.wins,
            winRate: h.record.winRate === null ? null : round(h.record.winRate),
            realisedUsd: Math.round(h.record.realisedUsd),
            recent: h.record.recent
              ? {
                  closes: h.record.recent.closes,
                  wins: h.record.recent.wins,
                  winRate: round(h.record.recent.winRate),
                  realisedUsd: Math.round(h.record.recent.realisedUsd),
                }
              : null,
          }
        : null,
      // Cross-token and time-boxed: this is the wallet's record across
      // everything it traded in the period, and has nothing to do with the
      // token being scanned. The this-token numbers are `record` and `pnl`.
      gmgn: h.gmgn ?? null,
      rating: rateHolder(
        { ...h, positionUsd: spot ? uiAmount * spot : null, buys: h.activity?.buyCount ?? 0 },
        { record: h.record, params: r.params, gmgn: h.gmgn }
      ),
      soldAll: h.activity ? h.activity.sold : null,
      historyPartial: h.activity?.partial ?? false,
      pnl: h.pnl
        ? {
            costUsd: Math.round(h.pnl.costUsd),
            openCostUsd: Math.round(h.pnl.openCostUsd),
            floatingUsd: Math.round(h.pnl.floatingUsd),
            floatingPct: h.pnl.floatingPct === null ? null : round(h.pnl.floatingPct, 1),
            realisedUsd: Math.round(h.pnl.realisedUsd),
            holdingUsd: Math.round(h.pnl.holdingUsd),
            netUsd: Math.round(h.pnl.netUsd),
            netPct: round(h.pnl.netPct, 1),
            avgMcap: h.pnl.avgPrice && basisFor(r) ? Math.round(h.pnl.avgPrice * basisFor(r)) : null,
            hasSold: h.pnl.hasSold,
          }
        : null,
      // Rolled up by day rather than shipped as raw transactions. A wallet
      // that round-trips the same $35 four times in an afternoon produced
      // eight near-identical rows that said nothing, and buried the $58k buy
      // that actually mattered three days earlier. A day is the unit someone
      // reads a position in.
      tradeDays: byDay(h.trades ?? []).slice(0, 6),
      firstTradeTs: h.trades?.length ? h.trades[0].ts : null,
      lastTradeTs: h.trades?.length ? h.trades[h.trades.length - 1].ts : null,
      };
    }),
  };
}

// Bounded concurrency. Promise.all over 50 wallets fires everything at once,
// trips the rate limiter into constant backoff, and finishes slower than this.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const i = cursor++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

// BigInt ratio to a float percentage, via basis points so nothing overflows.
const pct = (amount, total) => Number((amount * 1000000n) / total) / 10000;
const positive = (v) => (v > 0n ? v : 1n);
const round = (n, d = 2) => Number(n.toFixed(d));
