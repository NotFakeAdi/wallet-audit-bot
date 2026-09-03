// Turning a scan into messages.
//
// The web table is ten columns. A phone gives roughly forty monospace
// characters, so columns are not available and this is a redesign rather than a
// port: label-and-value pairs, one wallet per message, navigated by buttons.
//
// HTML parse mode, not MarkdownV2. MarkdownV2 requires escaping fifteen
// characters and wallet addresses, dollar amounts and percentages contain most
// of them — one miss and Telegram rejects the whole message. HTML needs three.

const CAP = 4096;

// The day-by-day trade list is off by default. It is the densest block in the
// card and the least glanceable, and on a phone it pushed everything else below
// the fold. Set BOT_SHOW_TRADES=1 to bring it back.
const SHOW_TRADES = process.env.BOT_SHOW_TRADES === "1";

// The only three characters that can break HTML mode. Everything user- or
// chain-derived goes through this.
export const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export function money(n) {
  const v = Number(n) || 0;
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k`;
  return `${sign}$${Math.round(a)}`;
}

export const signed = (n) => `${Number(n) >= 0 ? "+" : "−"}${money(Math.abs(n))}`;

// Past ten-fold a percentage stops being readable. 481x lands; +48,000% does not.
export function moved(pct) {
  if (pct === null || pct === undefined) return "—";
  const mult = 1 + pct / 100;
  if (mult >= 10) return `${mult >= 100 ? Math.round(mult) : mult.toFixed(1)}x`;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(Math.abs(pct) < 10 ? 1 : 0)}%`;
}

const day = (ts) => {
  const d = new Date(ts * 1000);
  const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${m[d.getUTCMonth()]} ${d.getUTCDate()}`;
};

// How long a wallet sat still. Reads down to minutes, because "idle 40 minutes
// before buying" and "idle 40 days before buying" are opposite findings and
// rounding the first to zero days hides it.
function idleFor(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const d = Math.floor(s / 86400);
  if (d >= 1) return `${d} day${d === 1 ? "" : "s"}`;
  const h = Math.floor(s / 3600);
  if (h >= 1) return `${h} hour${h === 1 ? "" : "s"}`;
  const m = Math.floor(s / 60);
  return `${Math.max(1, m)} minute${m === 1 ? "" : "s"}`;
}

const ago = (ts) => {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s >= 86400) return `${Math.floor(s / 86400)}d`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 60)}m`;
};

// Label-and-value on one line, padded so values align down the block. Twelve
// characters fits the longest label used here and still leaves room for the
// value on a narrow screen.
const row = (label, value) => `${label.padEnd(12)}${value}`;

const TIER = {
  whale: "WHALE", rich: "RICH", exchange: "EXCHANGE", kol: "KOL",
  smart_money: "SMART MONEY", bot: "BOT", fresh: "FRESH",
  dormant_7d: "DORMANT", dormant_10d: "DORMANT",
  // new_holder is computed and stored but not shown. Every holder of a token
  // minted this morning arrived recently, so the badge was on almost every card
  // and told you nothing. Add it back here when it earns its place.
  team: "TEAM", bundle: "BUNDLE", sniper: "SNIPER", insider_linked: "INSIDER",
  shrimp: "SHRIMP", fish: "FISH", normal: "—",
};

// Labels the bot does not badge. Removing one from TIER was not enough: the
// lookup falls back to the raw key, so new_holder came back as "NEW_HOLDER" on
// every card. Hidden means filtered out, not merely unmapped.
const HIDDEN = new Set(["new_holder", "normal"]);

// Idle time is only reported for the wallets it says something about. Every
// wallet has some gap before it buys — an hour, a day — and on an ordinary
// holder that is just the last time they did anything, not a finding. On a
// wallet that sat still for three months and woke up for this token, it is the
// whole reason the wallet is in the list.
const TIMING = new Set(["fresh", "dormant_7d", "dormant_10d"]);
const timingMatters = (h) => h.labels.some((l) => TIMING.has(l));

const badges = (labels) =>
  labels
    .filter((l) => !HIDDEN.has(l))
    .map((l) => TIER[l] ?? l.replace(/_/g, " ").toUpperCase())
    .filter((v, i, a) => a.indexOf(v) === i);

// GMGN returns which trading terminal a wallet uses in the same list as its
// behavioural tags. "padre, axiom" beside a holding reads as a finding and is
// not one, so the frontends are dropped and the underscores knocked out.
const NOISE_TAGS = new Set([
  "padre", "axiom", "photon", "bullx", "gmgn", "fomo", "bloom", "trojan",
  "top_renamed", "fresh_wallet",
]);

const shownTags = (g) =>
  (g.tags ?? [])
    .filter((t) => !NOISE_TAGS.has(String(t).toLowerCase()))
    .map((t) => t.replace(/_/g, " "));

const BAND = { solid: "✅ Worth weighing", mixed: "🟡 Read with care", thin: "🔴 Do not lean on it" };

// Date and time of a chain event, in UTC. Everything else on a card is a chain
// timestamp, and a local-time reading invites comparison against block
// explorers that are all showing UTC.
function stamp(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${m[d.getUTCMonth()]} ${d.getUTCDate()} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

/* ---------------- the scan summary ---------------- */

// No <pre> anywhere below this line.
//
// Telegram renders a <pre> block as a full code widget — a dark panel with a
// copy button and a guessed language label, so a six-line table of holder facts
// arrived captioned "powershell". It dominated the message and made a summary
// look like a stack trace.
//
// Without <pre> there is no monospace, so columns cannot be aligned and are not
// attempted. Bold label, value after it, one fact per line, middots between
// things that belong together. That reads correctly in a proportional font,
// which is what Telegram actually uses.

export function summary(data) {
  const t = data.token;
  const m = data.market;
  const s = data.stats;
  const L = [];

  L.push(`<b>${esc(t.symbol || "unknown")}</b> · ${m?.marketCap ? money(m.marketCap) : "no market"} mc`);
  L.push(`<code>${esc(t.mint)}</code>`);
  L.push("");

  const facts = [
    t.mintedTs ? `${ago(t.mintedTs)} old` : null,
    `${s.uniqueOwners.toLocaleString()} holders`,
    `${s.pooledPct.toFixed(1)}% pooled or burned`,
  ].filter(Boolean);
  L.push(facts.join(" · "));

  if (m?.liquidityUsd || m?.volume24h) {
    const mk = [];
    if (m.liquidityUsd) mk.push(`${money(m.liquidityUsd)} liquidity`);
    if (m.volume24h) mk.push(`${money(m.volume24h)} 24h volume`);
    L.push(mk.join(" · "));
  }

  // The two authorities are the first thing to check on any token, so they get
  // a line to themselves and a mark when either is still live.
  const live = [];
  if (t.mintAuthority) live.push("mint");
  if (t.freezeAuthority) live.push("freeze");
  L.push(
    live.length
      ? `⚠️ <b>${live.join(" and ")} authority still live</b>`
      : "Mint and freeze authority both revoked"
  );

  L.push("");
  L.push(`<b>${s.notable}</b> notable of ${s.scanned} scanned, holding <b>${s.notablePct}%</b> of circulating supply.`);
  L.push("");

  if (s.flaggedPct > 0) {
    const tone = s.flaggedPct >= 20 ? "🔴" : s.flaggedPct >= 7 ? "🟡" : "🟢";
    L.push(`${tone} Insider or bundled wallets hold <b>${s.flaggedPct}%</b> of circulating supply.`);
  } else {
    L.push("🟢 No wallets matched the insider or bundle flags.");
  }

  if (data.gmgnStatus) {
    L.push("");
    L.push(`<i>Trader records unavailable: ${esc(data.gmgnStatus)}.</i>`);
  }

  return L.join("\n").slice(0, CAP);
}

/* ---------------- one wallet ---------------- */

export function wallet(h, index, total) {
  const L = [];
  const tiers = badges(h.labels);

  // The full address, alone, in a code span. Telegram makes those tap-to-copy,
  // and a truncated one copies as "FZ8p…eBeZ" — which looks fine and is useless
  // the moment you paste it anywhere.
  L.push(`<b>#${h.rank}</b> · ${esc(tiers.join(" · "))}`);
  L.push(`<code>${esc(h.owner)}</code>`);
  L.push("");

  const holds = h.positionUsd === null ? "—" : money(h.positionUsd);
  const share = pctOfWallet(h);
  L.push(`<b>Holds</b> ${holds}${share ? ` — ${share}` : ""}`);
  L.push(`<b>Float</b> ${h.pct.toFixed(2)}% of circulating supply`);
  L.push(
    h.entryMcap
      ? `<b>Entry</b> ${money(h.entryMcap)} mc, ${moved(h.pnlPct)} since`
      : "<b>Entry</b> not priced"
  );

  if (h.buys !== null) {
    const bought = h.buys === 1 ? "Bought once" : `Bought ${h.buys} times`;
    const sold = h.sells === 0 ? "never sold" : `sold ${h.sells} times`;
    L.push(`${bought}, ${sold}`);
  }

  // How long the wallet had been quiet before it touched this token. Shown for
  // every holder, not only the ones over the dormancy threshold: the number is
  // the finding, and the label is just where the number crossed a line someone
  // chose.
  if (timingMatters(h)) {
    if (h.dormantGapSec > 0) {
      L.push(`<b>Idle</b> ${idleFor(h.dormantGapSec)} before buying`);
      if (h.lastActiveBeforeTs) L.push(`Last active before that: ${stamp(h.lastActiveBeforeTs)}`);
    } else if (h.firstEverAction) {
      L.push("<b>Idle</b> this token was the first thing the wallet ever did");
    }
  }

  // Floating profit on this token, at the price this scan ran at. Separate from
  // the trader record below, which is every other token they hold — this one is
  // the position in front of you.
  const p = h.pnl;
  if (p) {
    L.push("");
    const move = p.floatingPct === null ? "" : ` (${moved(p.floatingPct)})`;
    L.push(`<b>Floating</b> ${signed(p.floatingUsd)}${move} on this token`);
    L.push(`Paid ${money(p.openCostUsd)} for what it still holds`);
    if (p.hasSold) L.push(`Already banked ${money(p.realisedUsd)}`);
  }

  const g = h.gmgn;
  L.push("");
  L.push("<b>TRADER RECORD</b> <i>— all tokens, last 30 days</i>");
  if (g) {
    L.push(
      g.winRate === null
        ? `Win rate ${g.statsKnown ? "not enough trades to score" : "not looked up"}`
        : `Win rate <b>${Math.round(g.winRate)}%</b> over ${g.tokens} tokens`
    );

    const parts = [];
    if (g.realisedUsd !== null) parts.push(`Realised ${signed(g.realisedUsd)}`);
    if (g.unrealisedUsd !== null) parts.push(`unrealised ${signed(g.unrealisedUsd)}`);
    if (parts.length) L.push(parts.join(" · "));

    if (g.netUsd !== null) {
      const pct = g.costUsd > 0 ? ` (${moved((g.netUsd / g.costUsd) * 100)})` : "";
      L.push(`Net <b>${signed(g.netUsd)}</b>${pct}`);
    }
    if (g.statsKnown && g.avgHoldSec) L.push(`Holds for ${hold(g.avgHoldSec)} on average`);
    if (g.twitter) {
      L.push(`<a href="https://x.com/${esc(g.twitter)}">@${esc(g.twitter)}</a> · ${g.followers.toLocaleString()} followers`);
    }
  } else {
    L.push("<i>No cross-token record for this wallet.</i>");
  }

  const days = SHOW_TRADES ? (h.tradeDays ?? []) : [];
  if (days.length) {
    L.push("");
    L.push("<b>WHAT THEY DID</b>");
    for (const d of days.slice(0, 5)) {
      const what = [
        d.boughtUsd > 0 ? `bought ${money(d.boughtUsd)}` : "",
        d.soldUsd > 0 ? `sold ${money(d.soldUsd)}` : "",
      ].filter(Boolean).join(", ");
      L.push(`${day(d.day)} — ${what}${d.mcap ? ` at ${money(d.mcap)} mc` : ""}`);
    }
  }

  if (h.rating) {
    L.push("");
    L.push(BAND[h.rating.band] ?? h.rating.band);
    for (const n of h.rating.notes.slice(0, 4)) {
      L.push(`${n.points >= 0 ? "+" : "−"} ${esc(n.text)}`);
    }
  }

  L.push("");
  L.push(`<a href="https://solscan.io/account/${esc(h.owner)}">Open in Solscan</a> · wallet ${index + 1} of ${total}`);

  return L.join("\n").slice(0, CAP);
}

const pctOfWallet = (h) =>
  h.usdTotal > 0 && h.positionUsd !== null
    ? `${Math.min(100, (h.positionUsd / h.usdTotal) * 100).toFixed(0)}% of wallet`
    : "";

function hold(sec) {
  if (sec >= 86400) return `${Math.round(sec / 86400)}d`;
  if (sec >= 3600) return `${Math.round(sec / 3600)}h`;
  return `${Math.max(1, Math.round(sec / 60))}m`;
}

/* ---------------- progress ---------------- */

export function progress(mint, stage, done, total) {
  // Full address, not a truncated one. This message is on screen for the two or
  // three minutes a scan takes — longer than anything else the bot sends — so
  // it is the most likely thing anyone tries to copy the address out of, and
  // "5jNB…pump" copies as exactly that.
  const L = [`<code>${esc(mint)}</code>`, ""];
  L.push(`⏳ ${esc(stage)}`);
  if (total) {
    const filled = Math.round((done / total) * 16);
    L.push(`<code>${"█".repeat(filled)}${"░".repeat(16 - filled)}  ${done}/${total}</code>`);
  }
  return L.join("\n");
}

/* ---------------- the full dump ---------------- */

// Every notable wallet, condensed to a few lines each, split into as many
// messages as it takes.
//
// The button navigation is still there for reading one wallet properly, but it
// is no longer the only way to see the results: a scan that costs three minutes
// should leave the whole answer in the chat, not a menu. In a group that also
// means people who were not watching can scroll back to it.
const CHUNK = 3400;

function condensed(h) {
  const L = [];
  const tiers = badges(h.labels);
  L.push(`<b>#${h.rank}</b>  ${esc(tiers.join(" · "))}`);
  L.push(`<code>${esc(h.owner)}</code>`);

  const held = h.positionUsd === null ? "—" : money(h.positionUsd);
  const wallet = pctOfWallet(h);
  L.push(`holds ${held}${wallet ? ` (${wallet.replace(" of wallet", "")})` : ""} · ${h.pct.toFixed(2)}% of float`);

  const entry = h.entryMcap ? `in at ${money(h.entryMcap)} mc` : "entry unknown";
  L.push(`${entry} · ${moved(h.pnlPct)} since`);

  if (h.buys !== null) {
    L.push(`${h.buys} buy${h.buys === 1 ? "" : "s"}, ${h.sells === 0 ? "never sold" : `${h.sells} sells`}`);
  }
  // Only when it is long enough to be a signal. Every wallet has some gap, and
  // "idle 3 minutes" in a condensed list is noise.
  if (timingMatters(h)) {
    if (h.dormantGapSec >= 86400) L.push(`idle ${idleFor(h.dormantGapSec)} first`);
    else if (h.firstEverAction) L.push("first thing this wallet ever did");
  }

  if (h.pnl) {
    const m = h.pnl.floatingPct === null ? "" : ` (${moved(h.pnl.floatingPct)})`;
    L.push(`floating ${signed(h.pnl.floatingUsd)}${m}`);
  }

  const g = h.gmgn;
  if (g) {
    const wr = g.winRate === null ? "win rate n/a" : `${Math.round(g.winRate)}% wr over ${g.tokens} tokens`;
    const net = g.netUsd === null ? "" : ` · net ${signed(g.netUsd)}`;
    L.push(`<i>30d: ${wr}${net}</i>`);
  }

  if (h.rating) L.push(BAND[h.rating.band] ?? "");
  return L.filter(Boolean).join("\n");
}

export function fullList(data) {
  const shown = data.holders.filter((h) => h.notable);
  if (!shown.length) return ["No holder cleared the reporting floor."];

  const blocks = shown.map(condensed);
  const out = [];
  let buf = `<b>${shown.length} notable wallets</b>  ·  ${esc(data.token.symbol || "token")}\n`;

  for (const b of blocks) {
    if (buf.length + b.length + 2 > CHUNK) {
      out.push(buf.trimEnd());
      buf = "";
    }
    buf += `\n${b}\n`;
  }
  if (buf.trim()) out.push(buf.trimEnd());
  return out;
}

/* ---------------- one wallet, with no token attached ---------------- */

// The /wallet card. Same vocabulary as a holder card so the two read as the
// same tool, minus everything that only exists relative to a token — no entry
// market cap, no floating profit, no share of float.
export function walletReport(r) {
  const w = r.wallet;
  const g = w.gmgn;
  const L = [];

  const tiers = badges(w.labels);
  L.push(tiers.length ? `<b>WALLET</b> · ${esc(tiers.join(" · "))}` : "<b>WALLET</b>");
  L.push(`<code>${esc(r.address)}</code>`);
  L.push("");

  if (w.usdKnown) {
    L.push(`<b>Worth</b> ${money(w.usdTotal)} across ${w.positionCount} priced position${w.positionCount === 1 ? "" : "s"}`);
    if (w.stableUsd > 0) {
      const pct = w.usdTotal > 0 ? Math.round((w.stableUsd / w.usdTotal) * 100) : 0;
      L.push(`<b>Stables</b> ${money(w.stableUsd)}${pct > 0 ? ` — ${pct}% of the wallet` : ""}`);
    }
  } else {
    L.push("<b>Worth</b> could not be priced");
  }

  if (w.firstTxTs) L.push(`<b>First seen</b> ${stamp(w.firstTxTs)}`);
  if (w.lastTxTs) L.push(`<b>Last active</b> ${stamp(w.lastTxTs)}`);
  L.push(`<b>Transactions</b> ${w.txCount.toLocaleString()}${w.txExact ? "" : "+"}`);

  L.push("");
  L.push("<b>TRADER RECORD</b> <i>— all tokens, last 30 days</i>");
  if (g) {
    L.push(
      g.winRate === null
        ? `Win rate ${g.statsKnown ? "not enough trades to score" : "not looked up"}`
        : `Win rate <b>${Math.round(g.winRate)}%</b> over ${g.tokens} tokens`
    );
    const parts = [];
    if (g.realisedUsd !== null) parts.push(`Realised ${signed(g.realisedUsd)}`);
    if (g.unrealisedUsd !== null) parts.push(`unrealised ${signed(g.unrealisedUsd)}`);
    if (parts.length) L.push(parts.join(" · "));
    if (g.netUsd !== null) {
      const pct = g.costUsd > 0 ? ` (${moved((g.netUsd / g.costUsd) * 100)})` : "";
      L.push(`Net <b>${signed(g.netUsd)}</b>${pct}`);
    }
    if (g.statsKnown) {
      if (g.avgHoldSec) L.push(`Holds for ${hold(g.avgHoldSec)} on average`);
      const graded = g.rugged + g.losers + g.small + g.good + g.moon;
      if (graded > 0) L.push(`${g.moon + g.good} positions over 2x · ${g.rugged} below −50%`);
    }
    if (g.allTimeRealisedUsd !== null) L.push(`All time ${signed(g.allTimeRealisedUsd)} realised`);
    if (shownTags(g).length) L.push(`Tagged: ${esc(shownTags(g).join(", "))}`);
    if (g.twitter) {
      L.push(`<a href="https://x.com/${esc(g.twitter)}">@${esc(g.twitter)}</a> · ${g.followers.toLocaleString()} followers`);
    }
  } else {
    L.push(`<i>${esc(MISSING_RECORD[r.gmgnStatus] ?? MISSING_RECORD.default)}</i>`);
  }

  const held = (w.positions ?? []).filter((p) => p.usd >= Math.max(50, w.usdTotal * 0.001));
  if (held.length) {
    L.push("");
    L.push("<b>BIGGEST HOLDINGS</b>");
    for (const p of held.slice(0, 10)) L.push(`${esc(p.symbol)} — ${money(p.usd)}`);
    const hidden = w.positionCount - held.length;
    if (hidden > 0) L.push(`<i>and ${hidden} smaller</i>`);
  }

  if (w.rating) {
    L.push("");
    L.push(BAND[w.rating.band] ?? w.rating.band);
    for (const n of w.rating.notes.slice(0, 5)) {
      L.push(`${n.points >= 0 ? "+" : "−"} ${esc(n.text)}`);
    }
  }

  L.push("");
  L.push(`<a href="https://solscan.io/account/${esc(r.address)}">Open in Solscan</a>`);
  return L.join("\n").slice(0, CAP);
}

const MISSING_RECORD = {
  "no key": "No GMGN key on this server, so there is no cross-token record.",
  "rate-limited": "GMGN rate-limited this lookup. Records cache for six hours, so try again shortly.",
  unreachable: "GMGN could not be reached.",
  "no record": "GMGN has no record of this wallet.",
  default: "No cross-token record for this wallet.",
};
