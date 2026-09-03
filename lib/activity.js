// What a wallet actually did with this token.
//
// An entry timestamp says when someone first received the token and nothing
// else. It cannot separate a wallet that bought once and held from one that has
// been adding all week, or from one that quietly sold most of it yesterday —
// and those are three different wallets. Nor can it give a cost basis: "the
// price has moved 90x since they first appeared" is not the same claim as "they
// are up 90x", and the second one is what anyone reading this actually wants.
//
// An associated token account exists for exactly one mint, so its signature
// list is the complete record of that wallet's dealings in this token. Parsing
// it gives every buy and every sell, with amounts and timestamps.
//
// Cost is one enhanced-transactions call per hundred signatures, and only for
// the holders the table will actually show. The cap exists for accounts past
// it, where the record is incomplete — that is reported rather than papered
// over, because a cost basis computed from half the buys is worse than no cost
// basis at all.

// Two enhanced-transaction calls. It was one, which put the cap at exactly the
// point where an actively traded position stops being readable — a wallet with
// 36 buys is common and one with 120 is not rare. Affordable now that only the
// shown holders are read at all.
const MAX_PARSE = 200;

// Net movement of one mint in and out of one wallet, per transaction.
//
// A single swap can carry several transfers of the same mint — routed through
// two pools, or split across accounts the wallet owns — so the transfers are
// netted per transaction rather than treated as separate trades. Netting also
// makes a wallet shuffling tokens between its own accounts a non-event, which
// is right: it did not buy or sell anything.
export function netEvents(parsed, owner, mint) {
  const events = [];

  for (const tx of parsed) {
    const ts = tx?.timestamp;
    if (!Number.isFinite(ts) || ts <= 0) continue;

    let delta = 0;
    for (const t of tx.tokenTransfers ?? []) {
      if (t.mint !== mint) continue;
      const amt = Number(t.tokenAmount);
      if (!Number.isFinite(amt) || amt === 0) continue;
      if (t.toUserAccount === owner) delta += amt;
      if (t.fromUserAccount === owner) delta -= amt;
    }
    if (delta === 0) continue;

    events.push({
      ts,
      slot: tx.slot ?? 0,
      amount: delta,
      // A swap is a trade. A bare transfer in is an acquisition at that day's
      // price, which is still a cost basis, but it is not someone buying and
      // the UI should be able to say so.
      swap: tx.type === "SWAP",
    });
  }

  events.sort((a, b) => a.ts - b.ts);
  return events;
}

// Never throws. Activity is context on top of the audit, so a holder whose
// history cannot be read reports an unknown history and the rest of the row
// still works.
export async function tokenActivity(helius, { sigs, owner, mint }) {
  const list = (sigs ?? []).map((s) => s.signature).filter(Boolean);
  if (!list.length) return null;

  // Oldest first, so a truncated read keeps the buys that establish the basis
  // rather than a tail of recent noise with no purchase behind it.
  const ordered = [...list].reverse();
  const partial = ordered.length > MAX_PARSE;

  try {
    const parsed = await helius.parseTransactions(ordered.slice(0, MAX_PARSE));
    const events = netEvents(parsed, owner, mint);
    if (!events.length) return null;

    const buys = events.filter((e) => e.amount > 0);
    const sells = events.filter((e) => e.amount < 0);

    return {
      events,
      buyCount: buys.length,
      sellCount: sells.length,
      bought: buys.reduce((s, e) => s + e.amount, 0),
      sold: sells.reduce((s, e) => s - e.amount, 0),
      partial,
    };
  } catch {
    return null;
  }
}

// Cost basis, proceeds and the resulting profit, in dollars.
//
// Each event is valued at the price when it happened, so a wallet that added at
// $40k and again at $2M has a basis between the two rather than at whichever
// one we happened to look at. Returns null when the history is incomplete or
// the prices are not there, because a confident wrong P&L next to someone's
// wallet is the worst thing on the page.
export function valueActivity(activity, priceAt, { balance, spot }) {
  if (!activity || activity.partial || !priceAt) return null;

  let cost = 0;
  let proceeds = 0;
  let pricedIn = 0;

  // The position is tracked as well as the totals, because floating profit is
  // about what they still hold, not everything they ever bought. A wallet that
  // bought $100k, sold $90k of it and is sitting on the rest has a floating
  // number measured against the rest — charging it the whole original cost
  // would show a loss that was banked as a profit weeks ago.
  let heldAmt = 0;
  let heldCost = 0;

  for (const e of activity.events) {
    const px = priceAt(e.ts);
    if (!px) continue;
    if (e.amount > 0) {
      cost += e.amount * px;
      pricedIn += e.amount;
      heldAmt += e.amount;
      heldCost += e.amount * px;
    } else {
      proceeds += -e.amount * px;
      // Average cost out, so a sell reduces the remaining basis proportionally.
      const out = Math.min(-e.amount, heldAmt);
      if (heldAmt > 0 && out > 0) {
        heldCost -= (heldCost / heldAmt) * out;
        heldAmt -= out;
      }
    }
  }

  // Most of what they acquired has to be priced for the basis to mean anything.
  if (cost <= 0 || pricedIn < activity.bought * 0.9) return null;

  const holdingUsd = Number.isFinite(spot) && spot > 0 ? balance * spot : null;
  if (holdingUsd === null) return null;

  const net = proceeds + holdingUsd - cost;

  // What the tokens still in the wallet cost. Priced off the average cost of
  // the remaining position rather than the walk's own leftover amount, because
  // the two drift: an unpriceable transfer or a truncated read leaves the walk
  // holding a different number of tokens than the chain says they have, and the
  // chain is right about the balance.
  const avgOpen = heldAmt > 0 ? heldCost / heldAmt : cost / pricedIn;
  const openCost = avgOpen * balance;
  const floating = holdingUsd - openCost;

  return {
    costUsd: cost,
    proceedsUsd: proceeds,
    holdingUsd,
    // Floating, or unrealised: what the position is up or down right now, on
    // paper, at the price this scan ran at.
    openCostUsd: openCost,
    floatingUsd: floating,
    floatingPct: openCost > 0 ? (floating / openCost) * 100 : null,
    netUsd: net,
    netPct: (net / cost) * 100,
    // What they paid on average, per token. Divided by the amount actually
    // priced, not by everything they received, or an unpriced airdrop would
    // drag the average toward zero and read as a free position.
    avgPrice: cost / pricedIn,
    realisedUsd: proceeds,
    hasSold: activity.sellCount > 0,
  };
}
