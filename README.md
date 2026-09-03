> [!IMPORTANT]
> **Retired. This bot no longer runs.**
>
> Everything here was ported to Python and folded into
> [raytrack](https://github.com/NotFakeAdi/raytrack), which runs as
> **@phookabot** and now does both wallet tracking and token auditing. There is
> one bot, not two.
>
> This repository is kept as reference, because the JavaScript is the version
> that was actually developed and debugged against live data — every threshold
> and every workaround in it was arrived at for a reason. When something needs
> adding or removing on the Python side, the map below says where it went.

## Where everything went

| here (JavaScript) | in raytrack (Python) | what it is |
| --- | --- | --- |
| `lib/helius.js` | `audit/helius.py` | API client, throttling, retries, call accounting |
| `lib/solana.js` | `audit/solana.py` | chain adapter, exclusions, enrichment, portfolio |
| `lib/dexscreener.js` + `lib/creation.js` | `audit/market.py` | pools, price, mint date |
| `lib/prices.js` | `audit/prices.py` | entry market caps from GeckoTerminal candles |
| `lib/activity.js` | `audit/activity.py` | buys, sells, cost basis, floating profit |
| `lib/gmgn.js` | `audit/gmgn.py` | cross-token win rate and profit |
| `lib/classify.js` | `audit/classify.py` | labels, thresholds, the reporting floor |
| `lib/funding.js` | `audit/funding.py` | deployer ancestry over the funding graph |
| `lib/rating.js` | `audit/rating.py` | closed trades and the trust verdict |
| `lib/store.js` | `audit/store.py` | wallet and GMGN caches |
| `lib/scan.js` | `audit/scan.py` | orchestration and serialisation |
| `bot/render.js` | `audit/render.py` | scan results as Telegram messages |
| `bot/index.js` + `bot/queue.js` | `audit/command.py` | the /scan command, queue and keyboards |
| `bot/access.js` | *not ported* | raytrack gates on `CHAT_IDS`/`ADMIN_IDS` instead |
| `bot/menu.js` | *not ported* | /home and its panels |
| `lib/wallet.js` | *not ported* | the standalone /wallet report |

Three things deliberately did not come across, and are the obvious next
candidates if they turn out to be missed: the redeemable **access codes**, the
**/home menu**, and the standalone **/wallet** report. raytrack has its own
`/wallet` and `/check`, which do a weaker version of the last one.

---

# Wallet Audit

A private Telegram bot that audits Solana token holders. Paste a mint address
and it tells you who actually holds it, what market cap they got in at, what
they have done since, and how they trade everything else.

Running as [@auditwalletbot](https://t.me/auditwalletbot).

```bash
npm install
cp .env.example .env.local     # then fill in the keys
npm start
```

## What a scan gives you

Not the top fifty holders. A token with 20,000 holders has a top fifty made
mostly of $2,000 positions, and reading them is a waste of the three minutes a
scan takes. The bot reports the wallets worth reading:

- worth **$50k or more** across everything they hold, or
- **fresh** — created just before they bought, or
- **dormant** — silent a week or more, then awake for this token

Everything else is still scanned, still classified, and still counted in the
percentages. It just does not take up a row. On one live token that is 11
wallets out of 50.

For each one:

- the market cap it entered at, and how far the price has moved since
- every buy and sell, and the cost basis they add up to
- **floating profit** on the position right now, measured against what they paid
  for the tokens they *still hold*
- **win rate and profit across every token they trade**, last 30 days, from GMGN
- KOL, smart money and bot tags, with the bound account and follower count
- a read on how much to trust the position, with the reasons attached

## Access

The bot is private and does nothing in a chat that has not been unlocked.

Access is per **chat**, not per person. In a group everyone reads the replies,
so gating individuals there would be theatre — one authorised member turns the
bot on for the room anyway. A code unlocks the chat it is redeemed in.

```
/newcode              mint a one-use code          (owner)
/redeem ABCD-EFGH     unlock this chat             (anyone)
/chats                unlocked chats and usage     (owner)
/limit <id> <n>       daily cap, 0 for unlimited   (owner)
/revoke <id>          lock a chat again            (owner)
```

Codes are unambiguous by construction: no vowels, so nothing spells a word, and
no `0`/`O` or `1`/`I` to misread when someone reads one out.

The owner has no bypass. Every chat is unlocked by a code, including the owner's
own DMs — which is also the only way that path gets tested before anyone else
relies on it.

## Commands

```
/scan <mint>    audit a token
/home           menu: how to scan, what it tracks, commands
/info           the command list
/help           what the bot does in this chat
/quota          scans left today
```

**Only `/scan` starts a scan.** Pasting an address does not, in a group or a DM.
A scan is slow and spends a shared Helius quota, and an address in a group chat
is usually someone showing it to a person rather than asking a bot to spend on
it. Tagging the bot with an address gets pointed at the command instead.

Privacy mode is left on, so in a group the bot only ever sees messages that
mention it or start with a command. It is not reading the room.

## Deploying

Long polling, not a webhook, so the bot only makes outbound connections. No
public URL, no TLS certificate, no domain. It runs the same on a laptop and on a
host, and moving between them is a change of host rather than of architecture.

On Railway: point a service at this repo, set the variables from
`.env.example`, and leave the start command as `npm start`.

Two things follow from being a long-lived process rather than a serverless
function, and both matter:

**The scan has no timeout.** A cold 50-holder scan takes two to three minutes.
The same code behind a serverless function could not finish one.

**The caches survive.** `lib/store.js` holds enriched wallets and GMGN records
on `globalThis`, which on serverless dies with every invocation. Here it lives
as long as the process, so rescanning the same crowd of wallets is close to
free — which is where the tool gets its value over time, and why restarting the
bot is not free either.

## Cost

Everything is on a free tier. The limits worth knowing:

| | |
| --- | --- |
| Telegram | free, no limit that matters here |
| Helius | ~300 calls per scan. A few hundred scans a month, shared |
| GeckoTerminal | free, no key. 2–3 calls per scan |
| GMGN | free tier that **bans an IP** on overuse, so requests are serialised at one every two seconds and records cache for six hours |

The per-chat daily cap stops one group draining the Helius quota. It does not
stop ten groups doing it — the quota is shared, and `/limit` is how you keep
that in hand.

## Layout

```
bot/index.js      commands, callbacks, the scan flow
bot/menu.js       /home and its panels
bot/render.js     scan results as Telegram messages
bot/access.js     codes, unlocked chats, daily caps
bot/queue.js      one scan at a time, globally
bot/env.js        reads .env.local for plain Node

lib/              the scanner, shared verbatim with the web version
```

`bot/` is presentation, access control and queueing. No analysis lives there.
`lib/` is plain Node with no framework imports, which is why the same 2,500
lines run unchanged behind a web UI and behind this bot.

### A note on `lib/`

This directory is a copy of the one in the [holder-audit](https://github.com/NotFakeAdi/holder-audit)
repository, which also has the web front-end. Changes to the scanner need
applying in both places, and nothing enforces that — if the two drift, this is
where it will happen.
