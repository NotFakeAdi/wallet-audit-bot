// Closed-trade accounting, and a read on how much weight a holder deserves.
//
// SCOPE, because the number is worthless if it is read as something it is not:
// everything here is about THIS TOKEN. A wallet's win rate across everything it
// has ever traded is the number people actually want, and it is not obtainable
// for free — it needs every trade across every token the wallet has touched,
// which is thousands of signatures per wallet to parse and a price history per
// token to value them against. At twenty wallets that is several hundred extra
// Helius calls and hundreds of GeckoTerminal calls against a thirty-a-minute
// free limit. So this is the honest subset: their record in the token you are
// looking at, computed from history already fetched, at no extra cost.

const DAY = 86400;
const WINDOW = 30 * DAY;

// Realised profit per sell, on a moving average cost basis.
//
// Average cost rather than FIFO because a memecoin position is not a tax
// return: the question is whether a sell was above or below what the position
// had cost them by that point, and averaging answers it without pretending to
// know which particular tokens went out the door.
export function closedTrades(activity, priceAt, now = Math.floor(Date.now() / 1000)) {
  if (!activity || activity.partial || !priceAt) return null;

  let heldAmt = 0;
  let heldCost = 0;
  const closes = [];

  for (const e of activity.events) {
    const px = priceAt(e.ts);
    if (!px) continue;

    if (e.amount > 0) {
      heldAmt += e.amount;
      heldCost += e.amount * px;
      continue;
    }

    // Cannot sell what we never saw them acquire. A wallet whose first priced
    // event is a sell was given the tokens somewhere we could not read, and
    // counting that sell as pure profit would invent a win.
    const out = Math.min(-e.amount, heldAmt);
    if (out <= 0 || heldAmt <= 0) continue;

    const avg = heldCost / heldAmt;
    const basis = out * avg;
    closes.push({ ts: e.ts, pnl: out * px - basis, basis });
    heldAmt -= out;
    heldCost -= basis;
  }

  if (!closes.length) return { closes: 0, wins: 0, winRate: null, realisedUsd: 0, recent: null };

  const wins = closes.filter((c) => c.pnl > 0).length;
  const recent = closes.filter((c) => c.ts >= now - WINDOW);

  return {
    closes: closes.length,
    wins,
    winRate: (wins / closes.length) * 100,
    realisedUsd: closes.reduce((s, c) => s + c.pnl, 0),
    recent: recent.length
      ? {
          closes: recent.length,
          wins: recent.filter((c) => c.pnl > 0).length,
          winRate: (recent.filter((c) => c.pnl > 0).length / recent.length) * 100,
          realisedUsd: recent.reduce((s, c) => s + c.pnl, 0),
        }
      : null,
  };
}

// How much weight this holder's position deserves.
//
// Not a reputation and not a score anyone else would recognise — it is a
// summary of what is already on the row, so that a wallet does not have to be
// read field by field to answer "is this a real holder or noise". Every point
// of it comes with the reason attached, so it can be argued with, which is the
// only way a number like this stays honest.
//
// Deliberately blunt: three bands, not a percentile. The inputs are heuristics
// tuned by whoever set the parameters, and reporting "68 out of 100" off that
// would be a precision the underlying data cannot support.
export function rateHolder(h, { record, params, gmgn }) {
  const notes = [];
  let score = 50;

  const add = (points, text) => {
    score += points;
    notes.push({ points, text });
  };

  // GMGN's cross-token record first, when there is one. It outranks everything
  // below it because it describes what the wallet has actually done with money
  // hundreds of times over, while the rest of this is inference from one token
  // and a portfolio snapshot.
  if (gmgn) {
    const tags = (gmgn.tags ?? []).map((t) => String(t).toLowerCase());
    if (tags.some((t) => t.includes("wash"))) {
      add(-45, "GMGN tags it as a wash trader");
    }
    if (tags.some((t) => t.includes("sandwich") || t.includes("mev"))) {
      add(-30, "GMGN tags it as an MEV or sandwich bot");
    }
    if (tags.includes("top_dev")) {
      add(-25, "GMGN tags it as a token deployer");
    }
    if (tags.some((t) => ["smart_money", "smart_degen", "pump_smart", "renowned", "app_smart_money", "launchpad_smart"].includes(t))) {
      add(15, "GMGN tags it as smart money");
    }
    // A KOL holding is worth knowing about and is not worth copying. Their
    // entry is public by the time you see it, and a position taken for an
    // audience is not the same as one taken with conviction — so it counts
    // against the wallet as a signal while still being flagged on the row.
    if (tags.includes("arbitrager")) {
      add(-18, "an arbitrageur, so the balance is inventory rather than a position");
    }
    if (tags.includes("bluechip_owner")) {
      add(6, "holds blue chips, so it is not only in memecoins");
    }
    const public_ = tags.includes("kol") || tags.includes("top_followed") ||
      tags.some((t) => t.includes("copy")) || (gmgn.twitter && gmgn.followers >= 10000);
    if (public_) {
      add(-8, "a public account, so the position may be paid for and the entry is crowded");
    }
    // A wallet that mostly trades tokens it deployed is not a trader with a
    // record, it is a launcher marking its own homework.
    if (gmgn.createdTokens > 0 && gmgn.tokens > 0 && gmgn.createdTokens > gmgn.tokens / 2) {
      add(-35, `deployed ${gmgn.createdTokens} of the ${gmgn.tokens} tokens it has traded`);
    }

    // Only when the stats call actually landed. Without the guard a
    // rate-limited lookup reads as "traded nothing", which is a finding about
    // a wallet invented from our own failure to ask.
    if (gmgn.statsKnown && gmgn.tokens < 5) {
      add(-10, `only ${gmgn.tokens} tokens traded, too few to read`);
    } else if (gmgn.winRate !== null) {
      if (gmgn.winRate >= 45) add(18, `${Math.round(gmgn.winRate)}% win rate across ${gmgn.tokens} tokens`);
      else if (gmgn.winRate >= 30) add(6, `${Math.round(gmgn.winRate)}% win rate across ${gmgn.tokens} tokens`);
      else add(-14, `${Math.round(gmgn.winRate)}% win rate across ${gmgn.tokens} tokens`);
    }

    if (gmgn.realisedUsd !== null && Number.isFinite(gmgn.realisedUsd)) {
      if (gmgn.realisedUsd > 50000) add(12, `up ${short(gmgn.realisedUsd)} realised this month`);
      else if (gmgn.realisedUsd < -50000) add(-12, `down ${short(-gmgn.realisedUsd)} realised this month`);
    }

    // Most of a portfolio going to near-zero is a style, and it is the style
    // that loses money slowly while a couple of winners hide it.
    const graded = gmgn.rugged + gmgn.losers + gmgn.small + gmgn.good + gmgn.moon;
    if (graded >= 20 && gmgn.rugged / graded >= 0.5) {
      add(-10, `half its positions went below −50%`);
    }
    if (gmgn.followers >= 5000) {
      add(-6, `${short(gmgn.followers, "")} followers, so its entries are crowded`);
    }
  }

  // Flags first, because nothing else outweighs them.
  const flagged = h.labels.filter((l) =>
    ["team", "bundle", "sniper", "insider_linked"].includes(l)
  );
  if (flagged.length) {
    add(-40, `carries ${flagged.join(" and ").replace(/_/g, " ")}`);
  }

  if (h.labels.includes("fresh")) {
    add(-20, "wallet was created just before it bought");
  }

  // Track record length. A wallet that has been trading for a year through
  // conditions it did not choose is a different proposition from one made last
  // week, whatever either of them is holding.
  const ageDays = h.firstTxTs ? (Date.now() / 1000 - h.firstTxTs) / DAY : null;
  if (ageDays !== null) {
    if (ageDays >= 365) add(12, `wallet is ${Math.floor(ageDays / 365)}y old`);
    else if (ageDays >= 180) add(7, "wallet is over six months old");
    else if (ageDays < 30) add(-12, `wallet is only ${Math.floor(ageDays)} days old`);
  }

  // Size and spread. Money that survived being spread across a portfolio is
  // money that has been managed; a single position is a bet.
  if (h.usdKnown) {
    if (h.usdTotal >= (params?.whaleUsd ?? 100000)) add(10, "carries whale-scale capital");
    if (h.positionCount >= 8) add(8, `holds ${h.positionCount} priced positions`);
    else if (h.positionCount <= 1) add(-8, "holds nothing but this token");

    const concentration = h.positionUsd && h.usdTotal ? h.positionUsd / h.usdTotal : null;
    if (concentration !== null && concentration > 0.9) {
      add(-10, "almost the whole wallet is in this one token");
    }
    if (h.stableUsd > h.usdTotal * 0.1) add(5, "keeps a stable reserve");
  }

  // What they did with this token. Conviction and distribution look nothing
  // alike, and both are visible in the trade history.
  // Only worth saying when there is no cross-token record to say it better.
  if (record && !gmgn) {
    if (record.closes === 0 && h.buys > 1) {
      add(10, `added ${h.buys} times and has never sold`);
    }
    if (record.winRate !== null && record.closes >= 3) {
      if (record.winRate >= 60) add(8, `${Math.round(record.winRate)}% of its sells here were up`);
      else if (record.winRate <= 25) add(-6, `only ${Math.round(record.winRate)}% of its sells here were up`);
    }
  }

  if (h.labels.includes("exchange")) {
    add(-15, "may be a custodial wallet, so the position is not one person's");
  }

  score = Math.max(0, Math.min(100, score));

  // Bands, not a number. The inputs do not support finer resolution.
  const band = score >= 65 ? "solid" : score >= 38 ? "mixed" : "thin";
  return { score, band, notes: notes.sort((a, b) => Math.abs(b.points) - Math.abs(a.points)) };
}

// Compact money for a reason string, which sits inline and cannot afford
// $173,644.95935 in the middle of a sentence.
function short(n, prefix = "$") {
  const v = Math.abs(Number(n) || 0);
  if (v >= 1e6) return `${prefix}${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${prefix}${(v / 1e3).toFixed(0)}k`;
  return `${prefix}${Math.round(v)}`;
}
