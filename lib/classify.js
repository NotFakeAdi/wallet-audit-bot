// Holder classification.
//
// Every threshold is a parameter the user sets in the UI. The defaults below are
// a starting point, not a recommendation: calibrate them against tokens where
// you already know the outcome before trusting the labels.
//
// Labels are not exclusive. A wallet can be fresh AND bundled AND
// insider-linked, which is the loudest signal there is. primaryLabel picks the
// most damning one for the table; the full set is shown on the row.

import { dormancyGap } from "./solana.js";

const DAY = 86400;

export const LABELS = [
  "team",
  "bundle",
  "sniper",
  "insider_linked",
  // Identity, from GMGN. Above the timing labels because who a wallet is
  // outranks when it arrived: a known KOL taking a position is a different
  // event from an anonymous one doing the same thing at the same minute.
  "kol",
  "smart_money",
  "bot",
  "fresh",
  "new_holder",
  // Two tiers, longest first so primaryLabel prefers the more notable one.
  "dormant_10d",
  "dormant_7d",
  "exchange",
  // Size tiers are descriptive, not accusations. They rank below the suspicion
  // labels so a bundled wallet still reads as bundled first. Only the top two
  // are whales; the rest exist to tell ordinary holders apart by scale.
  "whale",
  "rich",
  "fish",
  "shrimp",
  "normal",
];

// What each label is called on screen. The keys stay short and snake_cased
// because they are what the code, the CSS classes and the stored parameters
// key off; the names are for reading. Anything missing here falls back to the
// key with underscores knocked out, which is right for team, bundle, sniper
// and the rest.
export const LABEL_NAMES = {
  rich: "Rich holders",
  whale: "Whale holders",
  new_holder: "Just arrived",
  kol: "KOL",
  smart_money: "Smart money",
  bot: "Bot",
};

export const labelName = (l) => LABEL_NAMES[l] ?? l.replace(/_/g, " ");

export const FLAGGED = new Set(["team", "bundle", "sniper", "insider_linked"]);

export const SIZE_TIERS = new Set(["whale", "rich", "fish", "shrimp"]);

// The only labels that keep a wallet in the table regardless of size. Timing is
// the one thing worth as much as money here: a wallet created days before it
// bought, or one that sat silent for months and woke up for this token, is
// worth a look at any balance.
//
// Nothing else earns an exemption. The flagged labels were briefly in this set
// on the argument that a bundled or deployer-funded wallet is the most damning
// thing the scan can find at any size — the report is deliberately size-first
// instead, and those wallets appear only if they clear the floor.
// new_holder is deliberately NOT in here. On a token minted an hour ago every
// holder arrived inside the window, so exempting them from the reporting floor
// made all fifty "notable" — fifty wallets holding $1,700 each, which is the
// exact list the floor exists to suppress. It marks a wallet that turned up
// recently; it is not a reason to show a wallet that is otherwise too small.
export const NOTABLE_REGARDLESS = new Set(["fresh", "dormant_7d", "dormant_10d"]);

// Does this holder belong in the table at all? Everything scanned is still
// classified and still counted in the totals — this only decides what is shown.
//
// A wallet whose portfolio could not be priced has an unknown net worth, so it
// cannot be shown to clear the floor and is left out. That does hide holders
// for a reason that says nothing about them, so the count of them is reported
// rather than swallowed: see stats.unpriced.
export function isNotable(h, params = DEFAULTS) {
  if (h.labels.some((l) => NOTABLE_REGARDLESS.has(l))) return true;
  return h.usdKnown === true && h.usdTotal >= params.minNotableUsd;
}

// "Nothing notable here." Every scanned holder now picks up a whale tier, so
// absence of the `normal` label no longer means a wallet is interesting — this
// is the test that does.
export function isUnremarkable(h) {
  return !h.labels.some(
    (l) =>
      FLAGGED.has(l) ||
      l === "kol" ||
      l === "smart_money" ||
      l === "bot" ||
      l === "fresh" ||
      l === "exchange" ||
      l === "new_holder" ||
      l.startsWith("dormant")
  );
}

export const DEFAULTS = {
  freshAgeDays: 7,
  freshMaxTx: 15,
  dormantShortDays: 7,
  dormantLongDays: 10,
  bundleSlotWindow: 2,
  bundleMinGroup: 3,
  bundleRequireShared: true,
  sniperMaxSlots: 60,
  insiderMaxHops: 3,
  // Size is measured in dollars held across the whole wallet, not in share of
  // this one token. Bands are contiguous and must ascend.
  //
  // Two bands matter: rich ($50k–$100k) and whale ($100k up). Whale is one
  // group rather than two — an ultra tier above $500k existed briefly and was
  // merged in, along with the stacked-position rule that was its other route
  // in. Shrimp and fish sit below the reporting floor, so they only ever
  // appear on a wallet kept for some other reason: a fresh wallet worth $3k
  // still says shrimp rather than going untiered.
  fishUsd: 20000,
  richUsd: 50000,
  whaleUsd: 100000,
  // A holder who was not here yesterday. On a list you re-run against the same
  // token, the useful question is what changed, and a wallet that first
  // received the token inside this window is the answer.
  newHolderHours: 24,
  // How many wallets get a GMGN win-rate lookup. One throttled call each
  // against a tier that bans an IP for overuse, so it buys the biggest holders
  // first; everyone else still gets the batched profit figures for free.
  gmgnStatsTop: 25,
  // The reporting floor. A wallet under this is dropped from the table unless
  // it earned a label that has nothing to do with size — see NOTABLE_REGARDLESS.
  minNotableUsd: 50000,
  // Exchange is now a pure size test. The activity half of the old rule leaned
  // on txCount, which saturates at the enrichment ceiling and made the label
  // unreliable in both directions: unreachable when the threshold sat above the
  // cap, and indiscriminate once a saturated count was accepted as "at least
  // the cap". Portfolio value does not saturate.
  exchangeMinUsd: 5000000,
  topN: 50,
};

// Bounds are enforced server-side too. The UI cannot send a value that makes the
// scan absurd (a 400-slot bundle window would flag an entire launch).
export const PARAM_SPEC = [
  { key: "topN", label: "Holders to scan", min: 10, max: 100, step: 5,
    help: "More holders means a longer scan and more API calls." },
  { key: "freshAgeDays", label: "Fresh wallet age", min: 1, max: 90, step: 1, unit: "days",
    help: "Wallet created within this long before it bought." },
  { key: "freshMaxTx", label: "Fresh wallet max txs", min: 1, max: 500, step: 1,
    help: "And has done no more than this many transactions ever." },
  { key: "dormantShortDays", label: "Dormancy, short tier", min: 1, max: 730, step: 1, unit: "days",
    help: "Silent at least this long before waking up to buy. Tags dormant_7d." },
  { key: "dormantLongDays", label: "Dormancy, long tier", min: 1, max: 730, step: 1, unit: "days",
    help: "Silent at least this long instead tags dormant_10d. Must exceed the short tier." },
  { key: "bundleSlotWindow", label: "Bundle slot window", min: 1, max: 20, step: 1, unit: "slots",
    help: "Entries this close together count as simultaneous." },
  { key: "bundleMinGroup", label: "Bundle minimum size", min: 2, max: 20, step: 1, unit: "wallets",
    help: "How many wallets in one window before it counts as a bundle." },
  { key: "sniperMaxSlots", label: "Sniper window", min: 1, max: 1000, step: 1, unit: "slots",
    help: "Bought within this many slots of the deploy transaction." },
  { key: "insiderMaxHops", label: "Insider trace depth", min: 1, max: 5, step: 1, unit: "hops",
    help: "How far down the funding chain from the deployer still counts." },
  { key: "newHolderHours", label: "Just arrived window", min: 1, max: 168, step: 1, unit: "hours",
    help: "A holder whose first receipt of this token was inside this window is tagged as just arrived, and is kept whatever it is worth." },
  { key: "gmgnStatsTop", label: "Win-rate lookups", min: 0, max: 25, step: 1, unit: "wallets",
    help: "How many of the biggest holders get a cross-token win rate from GMGN. Each is a rate-limited call, so this trades scan time for depth. Ignored without a GMGN key." },
  { key: "minNotableUsd", label: "Reporting floor", min: 0, max: 500000, step: 5000, unit: "USD",
    help: "Wallets worth less than this are left out of the table entirely, unless they are fresh, dormant, or carry an insider flag. Set it to 0 to get every scanned holder back." },
  { key: "fishUsd", label: "Fish floor", min: 1000, max: 200000, step: 1000, unit: "USD",
    help: "Below this a holder is a shrimp. At or above it, a fish. Both sit under the reporting floor by default." },
  { key: "richUsd", label: "Rich holder floor", min: 1000, max: 500000, step: 1000, unit: "USD",
    help: "Wallet worth this much is a rich holder. Must sit above the fish floor." },
  { key: "whaleUsd", label: "Whale floor", min: 1000, max: 1000000, step: 5000, unit: "USD",
    help: "Wallet worth this much or more is a whale. There is no tier above it. Must sit above the rich holder floor." },
  { key: "exchangeMinUsd", label: "Exchange floor", min: 1000000, max: 50000000, step: 500000, unit: "USD",
    help: "A wallet worth this much is flagged as possibly custodial. Nothing else is tested, so treat it as a prompt to check an explorer, not a finding." },
];

export function normaliseParams(input = {}) {
  const p = { ...DEFAULTS };
  for (const spec of PARAM_SPEC) {
    const raw = Number(input[spec.key]);
    if (Number.isFinite(raw)) p[spec.key] = Math.min(spec.max, Math.max(spec.min, raw));
  }
  p.bundleRequireShared = input.bundleRequireShared !== false;
  // The long tier must sit above the short one, otherwise the two buckets
  // overlap and every dormant wallet lands in whichever is tested first.
  if (p.dormantLongDays <= p.dormantShortDays) p.dormantLongDays = p.dormantShortDays + 1;

  // Size bands must ascend, or a wallet matches a higher tier before a lower one
  // can ever be reached and whole categories go silently unused. Each floor is
  // pushed above the one below it, in order.
  if (p.richUsd <= p.fishUsd) p.richUsd = p.fishUsd + 1;
  if (p.whaleUsd <= p.richUsd) p.whaleUsd = p.richUsd + 1;

  return p;
}

export function classifyAll(holders, token, params = DEFAULTS, insiderHops = {}) {
  const p = params;
  const launchTs = token.launchTs ?? 0;
  const launchSlot = token.launchSlot ?? 0;
  const deployer = token.deployer;
  const now = Math.floor(Date.now() / 1000);

  flagBundles(holders, p);

  for (const h of holders) {
    if (deployer && h.owner === deployer) {
      add(h, "team", "this wallet deployed the token");
    }

    // Exchange: portfolio value alone. Transaction count is deliberately not
    // consulted — enrichment stops walking at MAX_SIG_PAGES * SIG_PAGE, so
    // txCount saturates at 3,000, and a test built on it is either unreachable
    // (threshold above the cap) or fires on every busy trader (saturated count
    // read as "at least the cap"). Neither is a custody signal. Size is: a
    // wallet holding eight figures across everything is not somebody's
    // position, and the number does not saturate.
    //
    // This is a prompt to go look, not a finding. It carries real false
    // positives — a genuine eight-figure whale trips it — which is why the size
    // tier below is still assigned rather than suppressed.
    if (h.usdKnown && h.usdTotal >= p.exchangeMinUsd) {
      const spread = h.positionCount >= 100 ? `, ${fmt(h.positionCount)} distinct holdings` : "";
      add(
        h,
        "exchange",
        `${money(h.usdTotal)} across everything it holds${spread}` +
          " — could be custodial, confirm on an explorer"
      );
    }

    // Just arrived: first received this token inside the window. Nothing to do
    // with how old the wallet is — a two-year-old whale that bought an hour ago
    // is exactly who this is for. Measured against scan time rather than
    // against the launch, so re-running a token surfaces what changed.
    if (h.entryTs && now - h.entryTs <= p.newHolderHours * 3600) {
      add(h, "new_holder", `first bought ${ago(now - h.entryTs)} ago`);
    }

    // Fresh: created just before the launch and barely used since.
    if (h.firstTxTs && (h.entryTs || launchTs)) {
      const ageAtEntry = (h.entryTs || launchTs) - h.firstTxTs;
      if (ageAtEntry >= 0 && ageAtEntry <= p.freshAgeDays * DAY && h.txCount < p.freshMaxTx) {
        add(h, "fresh", `wallet was ${days(ageAtEntry)} old when it bought, ${h.txCount} txs total`);
      }
    }

    // Dormant: silence, then it woke up for this specific token. Split into two
    // exclusive tiers so a wallet that sat out a week reads differently from one
    // that sat out longer. A gap below the short tier is not dormancy at all.
    const gap = dormancyGap(h.recentTs, h.entryTs);
    // Both: days for the labels and the thresholds, seconds for anything that
    // wants to say "idle 6 hours" rather than rounding it to nothing. A wallet
    // that sat still for most of a day before buying is worth reporting, and
    // Math.floor(gap / DAY) calls that zero.
    h.dormantGapSec = gap ?? null;
    h.dormantGapDays = gap ? Math.floor(gap / DAY) : null;
    // When that last activity actually was. The gap answers "how long" and this
    // answers "since when", and on a wallet that woke up for one token the date
    // is the part you go and check against the chart.
    h.lastActiveBeforeTs = gap ? h.entryTs - gap : null;
    if (gap && gap >= p.dormantLongDays * DAY) {
      add(h, "dormant_10d", `inactive for ${days(gap)} before buying, over the ${p.dormantLongDays}d tier`);
    } else if (gap && gap >= p.dormantShortDays * DAY) {
      add(h, "dormant_7d", `inactive for ${days(gap)} before buying, over the ${p.dormantShortDays}d tier`);
    }

    // Sniper: in early, with no traceable link to the deployer.
    if (launchSlot && h.entrySlot) {
      const delta = h.entrySlot - launchSlot;
      if (delta >= 0 && delta <= p.sniperMaxSlots && !h.labels.includes("bundle")) {
        add(h, "sniper", `entered ${delta} slot${delta === 1 ? "" : "s"} after deploy`);
      }
    }

    // Insider: the funding graph reaches the deployer in a few hops.
    const hops = insiderHops[h.owner];
    if (hops !== undefined && hops > 0 && hops <= p.insiderMaxHops) {
      add(
        h,
        hops === 1 ? "team" : "insider_linked",
        hops === 1 ? "funded directly by the deployer" : `${hops} funding hops from the deployer`
      );
    }

    if (h.entryType === "transfer") {
      add(h, "insider_linked", "received tokens by transfer rather than buying");
    }

    // Size tier, by what the wallet is worth rather than by share of this one
    // token. Holding 3% of a $40k launch is $1,200 and means nothing. A wallet
    // whose portfolio could not be priced gets no tier at all, rather than a
    // small-fry tag that only reflects a failed lookup.
    // An exchange's float is customer money, not a holder's conviction, so
    // counting it as a whale overstates concentration. That is handled
    // by rank, not by withholding the tier: `exchange` outranks every size tier
    // in LABELS, so it stays the primary label and every aggregate on the page
    // — the supply bar, the counts, the verdict — reads it as an exchange. The
    // tier is still assigned so the row itself says how big the wallet is,
    // which matters now that the exchange test is size alone and will sometimes
    // be wrong about a real whale.
    if (h.usdKnown) {
      const worth = money(h.usdTotal);
      const inStables = h.stableUsd >= p.whaleUsd ? `, ${money(h.stableUsd)} of it in stables` : "";

      if (h.usdTotal >= p.whaleUsd) {
        add(h, "whale", `${worth} across all holdings${inStables}`);
      } else if (h.usdTotal >= p.richUsd) {
        add(h, "rich", `${worth} across all holdings`);
      } else if (h.usdTotal >= p.fishUsd) {
        add(h, "fish", `${worth} across all holdings`);
      } else {
        add(h, "shrimp", `${worth} across all holdings`);
      }
    }

    if (!h.labels.length) add(h, "normal", "nothing unusual");
  }

  for (const h of holders) {
    h.primaryLabel = h.labels.reduce((best, l) => (rank(l) < rank(best) ? l : best), h.labels[0]);
  }
  return holders;
}

// Wallets whose entries land in the same slot, or adjacent slots, as several
// others were almost certainly submitted together. With bundleRequireShared on,
// a shared funder is also required, which kills the false positives you get on a
// busy launch where unrelated buyers collide in one slot.
function flagBundles(holders, p) {
  const buckets = new Map();
  for (const h of holders) {
    if (!h.entrySlot) continue;
    const key = Math.floor(h.entrySlot / Math.max(p.bundleSlotWindow, 1));
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(h);
  }

  for (const group of buckets.values()) {
    if (group.length < p.bundleMinGroup) continue;

    const funders = group.map((h) => h.funder).filter(Boolean);
    const uniqueFunders = new Set(funders);
    const shared = funders.length > 0 && funders.length > uniqueFunders.size;

    if (p.bundleRequireShared && !shared) continue;

    for (const h of group) {
      let reason = `${group.length} wallets entered within ${p.bundleSlotWindow} slot${p.bundleSlotWindow === 1 ? "" : "s"}`;
      if (shared) reason += " sharing a funder";
      add(h, "bundle", reason);
    }
  }
}

function rank(l) {
  const i = LABELS.indexOf(l);
  return i === -1 ? 99 : i;
}

function add(h, label, reason) {
  if (!h.labels.includes(label)) h.labels.push(label);
  h.reasons.push({ label, text: reason });
}

const fmt = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 });

// Short dollar amounts. Reasons sit inline in a table cell, so $1.2M beats
// $1,203,847 even though it loses precision. Keeps a decimal below $100k so a
// wallet just under a threshold does not render as the threshold itself: $49.9k
// tagged mini whale reads as a contradiction when rounded to $50k.
function money(usd) {
  const n = Number(usd) || 0;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return `$${Math.round(n)}`;
}

// Same shape as days(), but for spans measured in hours rather than in weeks.
function ago(seconds) {
  const h = Math.floor(seconds / 3600);
  if (h >= 24) return days(seconds);
  if (h >= 1) return `${h} hour${h === 1 ? "" : "s"}`;
  return `${Math.max(1, Math.floor(seconds / 60))} min`;
}

function days(seconds) {
  const d = Math.floor(seconds / DAY);
  if (d >= 1) return `${d} day${d === 1 ? "" : "s"}`;
  const h = Math.floor(seconds / 3600);
  if (h >= 1) return `${h} hour${h === 1 ? "" : "s"}`;
  return `${Math.max(1, Math.floor(seconds / 60))} min`;
}


// Identity labels from GMGN, applied after the trader records land.
//
// These cannot come from classifyAll: it runs before the GMGN pass, because
// that pass only looks up the holders classification decided were worth
// showing. So the labels are added here and the primary label recomputed, which
// is why rank() and add() are shared rather than local to the classifier.
//
// GMGN's own vocabulary, mapped rather than copied through. Their `renowned`
// and `pump_smart` describe the same thing this table already calls smart
// money, and a row carrying three near-synonyms says less than one carrying
// the word people use.
// Which frontend a wallet trades through — padre, axiom, photon, bullx, gmgn
// itself. GMGN returns these alongside the behavioural tags and they look
// identical in a list, but they describe the tool, not the trader, and printing
// "Tagged: padre, axiom" next to a holding invites a reader to take it for a
// finding. Filtered from display rather than mapped to anything.
export const NOISE_TAGS = new Set([
  "padre", "axiom", "photon", "bullx", "gmgn", "fomo", "bloom", "trojan",
  "top_renamed", "fresh_wallet",
]);

const IDENTITY = [
  { tag: "kol", label: "kol", reason: "GMGN lists this wallet as a KOL" },
  // Being among the most followed or most copied is the same fact as being a
  // KOL for every purpose this table has: the entry is public, other people are
  // trading behind it, and the position may have been taken for an audience.
  { tag: "top_followed", label: "kol", reason: "GMGN lists it among the most followed wallets" },
  { tag: "top_copytraded", label: "kol", reason: "GMGN lists it among the most copy-traded wallets" },
  { tag: "smart_money", label: "smart_money", reason: "GMGN tags it as smart money" },
  { tag: "smart_degen", label: "smart_money", reason: "GMGN tags it as a smart degen" },
  { tag: "pump_smart", label: "smart_money", reason: "GMGN tags it as smart on pump.fun" },
  { tag: "renowned", label: "smart_money", reason: "GMGN tags it as a renowned trader" },
  { tag: "app_smart_money", label: "smart_money", reason: "GMGN tags it as app smart money" },
  { tag: "launchpad_smart", label: "smart_money", reason: "GMGN tags it as smart on launchpads" },
  // A bot's balance is inventory, not conviction. Worth a label of its own
  // because it changes what the position means rather than how much to like it:
  // an arbitrageur holding 2% of the supply is not two percent of belief.
  { tag: "sandwich_bot", label: "bot", reason: "GMGN tags it as a sandwich bot" },
  { tag: "mev_bot", label: "bot", reason: "GMGN tags it as an MEV bot" },
  { tag: "arbitrager", label: "bot", reason: "GMGN tags it as an arbitrageur, so the balance is inventory" },
];

// Enough of an audience that the entry is public. GMGN's own `kol` tag is
// narrower than the thing that matters here — a wallet with a bound account and
// six figures of followers moves a memecoin whether or not anyone registered it
// as a KOL, and the reason line says which basis fired.
const KOL_FOLLOWERS = 10000;

export function applyTraderTags(holders) {
  for (const h of holders) {
    const tags = (h.gmgn?.tags ?? []).map((t) => String(t).toLowerCase());
    const followers = h.gmgn?.followers ?? 0;
    const handle = h.gmgn?.twitter;

    // Named tags first, so the specific reason wins. The follower rule below is
    // a fallback for wallets GMGN has not labelled, and running it first put
    // two reasons for the same label on every wallet that had both.
    for (const { tag, label, reason } of IDENTITY) {
      if (!tags.includes(tag)) continue;
      const who = handle
        ? `${reason} (@${handle}${followers ? `, ${fmt(followers)} followers` : ""})`
        : reason;
      add(h, label, who);
    }

    // Copy-trading tags are versioned in GMGN's vocabulary and the exact string
    // has changed before, so this matches on the concept rather than on a name
    // that will quietly stop firing.
    const copied = tags.find((t) => t.includes("copy"));
    if (copied && !h.labels.includes("kol")) {
      add(h, "kol", `GMGN tags it "${copied.replace(/_/g, " ")}", so others trade behind it`);
    }

    // Unlabelled but plainly public. A wallet with a bound account and six
    // figures of followers moves a memecoin whether or not GMGN registered it.
    if (handle && followers >= KOL_FOLLOWERS && !h.labels.includes("kol")) {
      add(h, "kol", `@${handle} has ${fmt(followers)} followers, so the entry is public`);
    }

    if (h.labels.length) {
      h.primaryLabel = h.labels.reduce((best, l) => (rank(l) < rank(best) ? l : best), h.labels[0]);
    }
  }
  return holders;
}
