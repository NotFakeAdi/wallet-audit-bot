// Solana data layer. Everything chain-specific lives here, behind three methods
// (getToken, getHolders, enrich) so an EVM adapter can drop in later.
//
// Token amounts are u64 and overflow a JS Number, so balances are BigInt
// throughout. Rounding a whale's balance quietly corrupts every percentage.

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const INCINERATOR = "1nc1nerator11111111111111111111111111111111";

// Seed list only. The reliable check is the program-owner test in exclusionKind;
// hardcoded address lists go stale the moment a new AMM ships.
const SEED_EXCLUSIONS = new Map([
  [SYSTEM_PROGRAM, "burn"],
  [INCINERATOR, "burn"],
]);

// Add exchange hot wallets here as you identify them. Left empty deliberately:
// a wrong address in this list is worse than no list, since the heuristic in
// classify.js already catches exchanges.
export const KNOWN_CEX = new Map();

const POSITIONS_KEPT = 12;

// Dollar-pegged symbols, used only to say how much of a wallet is sitting in
// stables rather than in something that can go to zero overnight.
const STABLES = new Set([
  "USDC", "USDT", "USDS", "USDE", "USDY", "PYUSD", "DAI", "FDUSD", "USDH", "UXD",
]);

const MAX_SIG_PAGES = 3;
const SIG_PAGE = 1000;
const RECENT_TS_KEEP = 300;

export class SolanaAdapter {
  constructor(client) {
    this.h = client;
  }

  /* ---------------- token ---------------- */

  async getToken(mint) {
    const [info, supply] = await Promise.all([
      this.h.getAccountInfo(mint),
      this.h.getSupply(mint),
    ]);
    if (!info) throw new Error("That mint does not exist on Solana mainnet.");

    const parsed = info?.data?.parsed?.info ?? {};

    let meta = {};
    try {
      const asset = await this.h.getAsset(mint);
      const content = asset?.content?.metadata ?? {};
      meta = {
        name: content.name ?? null,
        symbol: content.symbol ?? null,
        updateAuthority: asset?.authorities?.[0]?.address ?? null,
        creator: (asset?.creators ?? []).find((c) => c.verified)?.address ?? null,
        mutable: asset?.mutable ?? null,
      };
    } catch {
      // DAS metadata is optional; a token without it is still auditable.
    }

    return {
      mint,
      decimals: parsed.decimals ?? 0,
      supply: BigInt(supply.amount ?? 0),
      uiSupply: supply.uiAmount ?? null,
      // The first two things to look at. A live mint authority means supply can
      // still be inflated under you; a live freeze authority means your tokens
      // can be frozen in place.
      mintAuthority: parsed.mintAuthority ?? null,
      freezeAuthority: parsed.freezeAuthority ?? null,
      ...meta,
    };
  }

  // Oldest signature on the mint account is the deploy transaction — but only if
  // we actually reached it. On a mint that trades, the signature history is far
  // deeper than MAX_SIG_PAGES, and the oldest signature we reach is just some
  // recent swap. Taking its feePayer as the deployer and its blockTime as the
  // launch produced a 24-day-old token reported as 21 minutes old, with a random
  // trader labelled "team". When the walk is truncated, report nothing instead.
  async getLaunch(mint) {
    const { sigs, truncated } = await this.#walkBack(mint);
    if (!sigs.length) return {};
    if (truncated) return { launchTruncated: true };
    const oldest = sigs[sigs.length - 1];
    let deployer = null;
    try {
      deployer = (await this.h.parseTransactions([oldest.signature]))[0]?.feePayer ?? null;
    } catch {
      // non-fatal, deployer stays unknown and insider tracing is skipped
    }
    return {
      launchSig: oldest.signature,
      launchSlot: oldest.slot ?? null,
      launchTs: oldest.blockTime ?? null,
      deployer,
    };
  }

  /* ---------------- holders ---------------- */

  // Page every token account, aggregate to owners, sort by balance.
  // A memecoin with ~8k holders costs about 8 calls here.
  async getHolders(mint, { topN = 50, maxPages = 30 } = {}) {
    const byOwner = new Map();
    let totalAccounts = 0;

    for (let page = 1; page <= maxPages; page++) {
      const res = await this.h.getTokenAccounts(mint, { page });
      const accounts = res.token_accounts ?? [];
      if (!accounts.length) break;

      for (const acc of accounts) {
        const amt = BigInt(acc.amount ?? 0);
        if (amt <= 0n) continue;
        const entry = byOwner.get(acc.owner) ?? { amount: 0n, accounts: [] };
        entry.amount += amt;
        entry.accounts.push(acc.address);
        byOwner.set(acc.owner, entry);
        totalAccounts++;
      }
      if (accounts.length < 1000) break;
    }

    const ranked = [...byOwner.entries()].sort((a, b) =>
      b[1].amount > a[1].amount ? 1 : b[1].amount < a[1].amount ? -1 : 0
    );

    // One batched call resolves both the exclusion test and the SOL balance we
    // need for exchange detection.
    const infos = await this.h.getMultipleAccounts(
      ranked.slice(0, topN * 3).map(([addr]) => addr)
    );

    const holders = [];
    const excluded = [];
    let excludedAmount = 0n;

    for (const [addr, data] of ranked) {
      const info = infos.get(addr);
      const kind = exclusionKind(addr, info);
      if (kind) {
        excludedAmount += data.amount;
        if (excluded.length < 12) {
          excluded.push({ owner: addr, kind, amount: data.amount.toString() });
        }
        continue;
      }
      holders.push({
        owner: addr,
        amount: data.amount,
        tokenAccount: data.accounts[0],
        nAccounts: data.accounts.length,
        nativeBalance: BigInt(info?.lamports ?? 0),
      });
      if (holders.length >= topN) break;
    }

    return {
      holders,
      excluded,
      totals: {
        totalTokenAccounts: totalAccounts,
        uniqueOwners: byOwner.size,
        excludedAmount,
      },
    };
  }

  // When did this holder first get the token?
  //
  // Cheap trick: an associated token account exists for one mint only, so its
  // oldest signature IS the entry. One call, rather than walking a whale's
  // entire history hunting for the buy.
  // A truncated walk here means the account has traded this token more than
  // MAX_SIG_PAGES * SIG_PAGE times, so the oldest signature we reached is not the
  // entry. Reporting it anyway would put a bogus entryTs into the dormancy gap.
  async entryTx(tokenAccount) {
    const { sigs, truncated } = await this.#walkBack(tokenAccount);
    if (!sigs.length) return {};
    if (truncated) return { entryTruncated: true };
    const oldest = sigs[sigs.length - 1];
    return {
      entrySig: oldest.signature,
      entrySlot: oldest.slot ?? 0,
      entryTs: oldest.blockTime ?? 0,
      // The walk is not truncated, so this is every signature the account has
      // and therefore the wallet's complete history in this one mint. Handed
      // back for lib/activity.js rather than thrown away: fetching it again to
      // find the buys after the first would be paying twice for the same page.
      sigs,
    };
  }

  /* ---------------- wallet enrichment ---------------- */

  // Age, activity, funding source and recent timestamps for one wallet.
  //
  // recentTs is what makes dormancy work: with the timestamps in hand you can
  // ask "when was this wallet last active before it bought" for any token,
  // which is the actual dormant signal. Storing first/last only cannot answer
  // that.
  async enrich(owner) {
    const pages = [];
    let before = null;
    let count = 0;
    let exact = true;

    for (let i = 0; i < MAX_SIG_PAGES; i++) {
      const page = await this.h.getSignatures(owner, { limit: SIG_PAGE, before });
      if (!page.length) break;
      pages.push(page);
      count += page.length;
      before = page[page.length - 1].signature;
      if (page.length < SIG_PAGE) break;
      if (i === MAX_SIG_PAGES - 1) exact = false; // older history exists, we stopped
    }

    if (!pages.length) {
      return { address: owner, txCount: 0, txCountExact: true, recentTs: [] };
    }

    const flat = pages.flat();
    const newest = flat[0];
    const oldest = flat[flat.length - 1];

    let funder = null;
    if (exact) {
      // Only meaningful if we actually reached the wallet's first transaction.
      try {
        const parsed = await this.h.parseTransactions([oldest.signature]);
        const inbound = (parsed[0]?.nativeTransfers ?? []).filter(
          (t) => t.toUserAccount === owner
        );
        if (inbound.length) {
          funder = inbound.reduce((a, b) => (b.amount > a.amount ? b : a)).fromUserAccount;
        }
      } catch {
        // non-fatal, wallet just has no traceable funder
      }
    }

    return {
      address: owner,
      firstTxTs: oldest.blockTime ?? 0,
      lastTxTs: newest.blockTime ?? 0,
      txCount: count,
      txCountExact: exact,
      funder,
      recentTs: flat
        .map((s) => s.blockTime)
        .filter(Boolean)
        .slice(0, RECENT_TS_KEEP),
      enrichedAt: Math.floor(Date.now() / 1000),
    };
  }

  // Walks toward the oldest signature, keeping only the last page fetched.
  // `truncated` is true when the cap was hit with more history still behind us,
  // which means the oldest signature returned is NOT the account's first — it is
  // simply as far back as we were willing to page.
  // What is this wallet actually worth, across everything it holds?
  //
  // Share of one token says nothing about size: 3% of a $40k launch is $1,200.
  // searchAssets prices every fungible position in a single call, and
  // showNativeBalance adds SOL, which is not in the fungible list.
  //
  // Only the top positions are kept. The stack test asks whether several
  // positions individually clear a six-figure bar, and a wallet with more than
  // POSITIONS_KEPT of those is far past the total-value threshold anyway, so
  // truncating cannot change the tier.
  async portfolio(owner) {
    let res;
    try {
      res = await this.h.searchFungible(owner);
    } catch {
      return { usdKnown: false }; // priced data is a nice-to-have, never fatal
    }

    const positions = [];
    for (const it of res?.items ?? []) {
      const usd = it.token_info?.price_info?.total_price;
      if (!Number.isFinite(usd) || usd <= 0) continue;
      positions.push({ symbol: it.token_info?.symbol || it.id.slice(0, 4), usd });
    }

    const solUsd = res?.nativeBalance?.total_price;
    if (Number.isFinite(solUsd) && solUsd > 0) positions.push({ symbol: "SOL", usd: solUsd });

    positions.sort((a, b) => b.usd - a.usd);

    return {
      usdKnown: true,
      // Distinct priced holdings. Custodial wallets carry hundreds; this is
      // corroboration for the exchange test, not a trigger on its own, because
      // an active trader can hold 500 dust positions too.
      positionCount: positions.length,
      usdTotal: positions.reduce((s, p) => s + p.usd, 0),
      // Symbol match, not a mint allowlist. A scam token spoofing the USDC
      // symbol carries whatever price the oracle gives it, which is ~0, so it
      // contributes ~0 here rather than a fake six figures.
      stableUsd: positions
        .filter((p) => STABLES.has(p.symbol.toUpperCase()))
        .reduce((s, p) => s + p.usd, 0),
      positions: positions.slice(0, POSITIONS_KEPT),
    };
  }

  async #walkBack(address) {
    let sigs = [];
    let before = null;
    let truncated = false;
    for (let i = 0; i < MAX_SIG_PAGES; i++) {
      const page = await this.h.getSignatures(address, { limit: SIG_PAGE, before });
      if (!page.length) break;
      sigs = page;
      before = page[page.length - 1].signature;
      if (page.length < SIG_PAGE) break;
      if (i === MAX_SIG_PAGES - 1) truncated = true;
    }
    return { sigs, truncated };
  }
}

// Returns an exclusion reason, or null if this looks like a real wallet.
//
// The general rule beats any hardcoded list: if the holder account is owned by a
// program rather than the System Program, it is a pool, vault, PDA or escrow.
// That single check removes Raydium, Meteora, pump.fun curves, staking contracts
// and most bridges with nothing for you to maintain.
export function exclusionKind(address, accountInfo) {
  if (SEED_EXCLUSIONS.has(address)) return SEED_EXCLUSIONS.get(address);
  if (!accountInfo) return null; // unfunded system account, still a person
  if (accountInfo.owner && accountInfo.owner !== SYSTEM_PROGRAM) return "pool";
  return null;
}

// Gap between the wallet's last activity and the moment it entered this token.
// Returns null when the answer is not knowable from what we cached, which is
// better than reporting a confident wrong number.
export function dormancyGap(recentTs, entryTs) {
  if (!entryTs || !recentTs?.length) return null;
  const prior = recentTs.filter((t) => t < entryTs);
  if (!prior.length) return null; // wallet's first-ever action was this buy
  return entryTs - Math.max(...prior);
}
