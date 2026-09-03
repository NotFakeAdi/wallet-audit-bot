// One wallet, on its own.
//
// The scanner answers "who holds this token". This answers "who is this", which
// is the other half of the same question and was previously only reachable by
// scanning a token the wallet happened to hold and finding it in the list.
//
// Everything here already existed for the holder path — enrichment, portfolio
// pricing, the GMGN record, the rating. This assembles them for an address with
// no token attached, and costs four calls: two Helius, two GMGN.

import { Helius } from "./helius.js";
import { SolanaAdapter } from "./solana.js";
import { walletRecords, gmgnConfigured } from "./gmgn.js";
import { rateHolder } from "./rating.js";
import { normaliseParams, applyTraderTags } from "./classify.js";
import { getWallet, putWallet, getGmgn, putGmgn } from "./store.js";

export async function auditWallet(address, rawParams = {}, onProgress = () => {}) {
  const params = normaliseParams(rawParams);
  const started = Date.now();
  const h = new Helius();
  const sol = new SolanaAdapter(h);

  onProgress({ stage: "Reading the wallet" });

  // The same cache the holder path fills. A wallet looked up here is warm for
  // the next token scan that contains it, and vice versa — which is most of the
  // reason this is worth having in the same process at all.
  let w = getWallet(address);
  if (!w) {
    w = await sol.enrich(address);
    putWallet(w);
  }
  if (w.usdKnown === undefined) {
    Object.assign(w, await sol.portfolio(address));
    putWallet(w);
  }

  let gmgn = getGmgn(address);
  let gmgnStatus = gmgnConfigured() ? null : "no key";
  if (!gmgn && gmgnConfigured()) {
    onProgress({ stage: "Looking up the trading record" });
    try {
      const { records, error } = await walletRecords([address]);
      gmgn = records.get(address) ?? null;
      gmgnStatus = error;
      if (gmgn) putGmgn(address, gmgn);
    } catch {
      gmgnStatus = "unreachable";
    }
  }

  // Shaped like a holder so the rating and the tag pass work unchanged. There
  // is no token position here, so the fields that describe one are null and the
  // rating falls through to what it knows: age, spread, stables, and whatever
  // GMGN says about how this wallet trades.
  const subject = {
    owner: address,
    labels: [],
    reasons: [],
    firstTxTs: w.firstTxTs ?? 0,
    lastTxTs: w.lastTxTs ?? 0,
    txCount: w.txCount ?? 0,
    txCountExact: w.txCountExact !== false,
    funder: w.funder ?? null,
    usdKnown: w.usdKnown === true,
    usdTotal: w.usdTotal ?? 0,
    stableUsd: w.stableUsd ?? 0,
    positionCount: w.positionCount ?? 0,
    positions: w.positions ?? [],
    positionUsd: null,
    buys: null,
    gmgn,
  };

  applyTraderTags([subject]);
  subject.rating = rateHolder(subject, { record: null, params, gmgn });

  return {
    address,
    scannedAt: Date.now(),
    elapsed: Math.round((Date.now() - started) / 1000),
    apiCalls: h.calls,
    gmgnStatus,
    wallet: {
      labels: subject.labels,
      reasons: subject.reasons,
      firstTxTs: subject.firstTxTs,
      lastTxTs: subject.lastTxTs,
      txCount: subject.txCount,
      txExact: subject.txCountExact,
      funder: subject.funder,
      usdKnown: subject.usdKnown,
      usdTotal: Math.round(subject.usdTotal),
      stableUsd: Math.round(subject.stableUsd),
      positionCount: subject.positionCount,
      positions: subject.positions.map((p) => ({ symbol: p.symbol, usd: Math.round(p.usd) })),
      gmgn,
      rating: subject.rating,
    },
  };
}
