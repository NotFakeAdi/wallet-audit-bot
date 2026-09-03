// Wallet cache.
//
// This is the part worth keeping. After a few hundred scans it is how you
// recognise a serial bundler the moment they appear in a new launch: their
// wallet is already enriched and labelled from the last token they wrecked.
//
// Held on globalThis so it survives Next's hot reloads in development. Swap the
// three methods for Postgres when it outgrows memory and nothing else changes.

const TTL = 6 * 3600; // seconds
const MAX_ENTRIES = 50000;

const store = (globalThis.__walletCache ??= new Map());

export function getWallet(address) {
  const w = store.get(address);
  if (!w) return null;
  if (Math.floor(Date.now() / 1000) - (w.enrichedAt ?? 0) > TTL) return null;
  return w;
}

export function putWallet(wallet) {
  if (!wallet?.address) return;
  // Cheap eviction: drop the oldest insertions once we are over the cap.
  if (store.size >= MAX_ENTRIES) {
    const drop = Math.ceil(MAX_ENTRIES * 0.1);
    let i = 0;
    for (const key of store.keys()) {
      store.delete(key);
      if (++i >= drop) break;
    }
  }
  store.set(wallet.address, wallet);
}

export function cacheSize() {
  return store.size;
}

// GMGN trader records, cached separately from enrichment because they age
// differently and cost differently. A wallet's thirty-day record barely moves
// in an hour, and the free tier bans an IP for asking too often, so this cache
// is what makes the feature usable at all across repeated scans.
const GMGN_TTL = 6 * 3600;
const gmgnStore = (globalThis.__gmgnCache ??= new Map());

export function getGmgn(address) {
  const r = gmgnStore.get(address);
  if (!r) return null;
  if (Math.floor(Date.now() / 1000) - (r.fetchedAt ?? 0) > GMGN_TTL) return null;
  return r;
}

export function putGmgn(address, record) {
  if (!address || !record) return;
  if (gmgnStore.size >= MAX_ENTRIES) {
    let i = 0;
    for (const key of gmgnStore.keys()) {
      gmgnStore.delete(key);
      if (++i >= Math.ceil(MAX_ENTRIES * 0.1)) break;
    }
  }
  gmgnStore.set(address, { ...record, fetchedAt: Math.floor(Date.now() / 1000) });
}
