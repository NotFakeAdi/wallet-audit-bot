// Helius client. Throttling, retries and call accounting live here so there is
// exactly one place to look when you blow through your credit budget.

const RPC_HOST = "https://mainnet.helius-rpc.com";
const API_HOST = "https://api.helius.xyz";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Helius {
  #next = 0;

  constructor(apiKey = process.env.HELIUS_API_KEY, { rps = 8, timeout = 30000 } = {}) {
    if (!apiKey) throw new Error("HELIUS_API_KEY is not set");
    this.apiKey = apiKey;
    this.rpcUrl = `${RPC_HOST}/?api-key=${apiKey}`;
    this.minInterval = 1000 / rps;
    this.timeout = timeout;
    this.calls = 0;
  }

  async #throttle() {
    const now = Date.now();
    const at = Math.max(now, this.#next);
    this.#next = at + this.minInterval;
    if (at > now) await sleep(at - now);
  }

  async #post(url, body, attempt = 0) {
    await this.#throttle();
    this.calls++;

    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeout),
        cache: "no-store",
      });
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(2 ** attempt * 1000);
      return this.#post(url, body, attempt + 1);
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt >= 5) throw new Error(`Helius ${res.status} after retries`);
      await sleep(Math.min(2 ** attempt, 16) * 1000);
      return this.#post(url, body, attempt + 1);
    }
    if (!res.ok) {
      throw new Error(`Helius ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return res.json();
  }

  async rpc(method, params) {
    const data = await this.#post(this.rpcUrl, { jsonrpc: "2.0", id: "1", method, params });
    if (data.error) throw new Error(`${method}: ${data.error.message ?? JSON.stringify(data.error)}`);
    return data.result;
  }

  async getAccountInfo(address) {
    const res = await this.rpc("getAccountInfo", [address, { encoding: "jsonParsed" }]);
    return res?.value ?? null;
  }

  // Batch of up to 100. Always prefer this over looping getAccountInfo.
  async getMultipleAccounts(addresses) {
    const out = new Map();
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const res = await this.rpc("getMultipleAccounts", [chunk, { encoding: "jsonParsed" }]);
      (res?.value ?? []).forEach((val, idx) => out.set(chunk[idx], val));
    }
    return out;
  }

  async getSignatures(address, { limit = 1000, before = null } = {}) {
    const opts = { limit };
    if (before) opts.before = before;
    return (await this.rpc("getSignaturesForAddress", [address, opts])) ?? [];
  }

  async getSupply(mint) {
    return (await this.rpc("getTokenSupply", [mint]))?.value ?? {};
  }

  // Every token account for a mint, paginated. The only realistic route to a
  // true top-50: getTokenLargestAccounts caps at 20 and counts token accounts
  // rather than owners.
  async getTokenAccounts(mint, { page = 1, limit = 1000 } = {}) {
    return (
      (await this.rpc("getTokenAccounts", {
        mint,
        page,
        limit,
        options: { showZeroBalance: false },
      })) ?? {}
    );
  }

  getAsset(mint) {
    return this.rpc("getAsset", { id: mint });
  }

  // Every fungible position a wallet holds, already priced, plus native SOL.
  // One call per wallet — the whole basis for the whale tiers, and the reason a
  // cold scan now costs roughly one extra call per holder.
  searchFungible(owner) {
    return this.rpc("searchAssets", {
      ownerAddress: owner,
      tokenType: "fungible",
      limit: 1000,
      page: 1,
      displayOptions: { showNativeBalance: true, showZeroBalance: false },
    });
  }

  async parseTransactions(signatures) {
    const url = `${API_HOST}/v0/transactions?api-key=${this.apiKey}`;
    const out = [];
    for (let i = 0; i < signatures.length; i += 100) {
      const res = await this.#post(url, { transactions: signatures.slice(i, i + 100) });
      if (Array.isArray(res)) out.push(...res);
    }
    return out;
  }
}
