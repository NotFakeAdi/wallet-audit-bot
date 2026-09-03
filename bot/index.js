// Wallet Audit, as a Telegram bot.
//
// A second front-end over lib/, which is plain Node and knows nothing about
// either surface. Everything here is presentation, access control and queueing;
// no analysis lives in this directory.
//
// Long polling rather than a webhook. The bot makes outbound connections only,
// so it needs no public URL, no TLS certificate and no domain — which means it
// runs identically on a laptop and on Railway, and moving between them is a
// change of host, not of architecture.

import "./env.js";
import { Bot, InlineKeyboard, GrammyError, HttpError } from "grammy";
import { runScan } from "../lib/scan.js";
import { auditWallet } from "../lib/wallet.js";
import { normaliseParams } from "../lib/classify.js";
import * as access from "./access.js";
import * as render from "./render.js";
import { panel, menuKeyboard } from "./menu.js";
import { enqueue, isBusyFor, depth } from "./queue.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) {
  console.error("TELEGRAM_BOT_TOKEN is not set. Put it in .env.local, or in the host's variables.");
  process.exit(1);
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// The cap any newly unlocked chat gets. A chat that should not have one is
// raised with /limit, rather than everyone starting unlimited and being trimmed
// back after they have already spent the quota.
const DAILY_SCANS = Number(process.env.BOT_DAILY_SCANS ?? 30);
const TOP_N = Number(process.env.BOT_TOP_N ?? 50);
// Quoted in the "what it tracks" panel, read from the classifier so the copy and
// the actual floor can never drift apart.
const MIN_NOTABLE = normaliseParams({}).minNotableUsd;
const OWNER = (process.env.BOT_OWNER_HANDLE ?? "breezesk").replace(/^@/, "");

const bot = new Bot(TOKEN);
let username = "";

// Scan results, held against a short id so a button can reach them. A Telegram
// callback carries 64 bytes and a Solana address alone is 44, so the results
// cannot travel in the button — and re-scanning per tap is unthinkable at over
// a minute each.
const scans = new Map();
const SCAN_TTL = 60 * 60 * 1000;

function keep(result) {
  const id = Math.random().toString(36).slice(2, 8);
  scans.set(id, { result, at: Date.now() });
  for (const [k, v] of scans) if (Date.now() - v.at > SCAN_TTL) scans.delete(k);
  return id;
}

/* ---------------- what the bot says about itself ---------------- */

// One card, four situations: locked or unlocked, group or DM. There is no
// blanket access middleware, because the moments that matter most — being added
// to a group, being tagged by someone who has never seen the bot — happen
// precisely when the chat is still locked, and a gate that swallows those
// leaves a silent bot nobody can work out how to turn on.
function statusCard(chat, allowed) {
  const group = chat.type !== "private";
  const where = group ? "this group" : "your DMs";

  if (!allowed) {
    return (
      `🔒 <b>Wallet Audit</b> is locked in ${where}.\n\n` +
      `Solana holder audits: who actually holds a token, what market cap they got in at, ` +
      `what they have done since, and how they trade everything else.\n\n` +
      `<b>To unlock ${where}</b>\n` +
      `1. DM <a href="https://t.me/${OWNER}">@${OWNER}</a> for a code\n` +
      `2. Send <code>/redeem YOUR-CODE</code> ${group ? "right here in this group" : "here"}\n\n` +
      `<i>A code unlocks the chat it is redeemed in${group ? ", so one code covers everyone here" : ""}.</i>`
    );
  }

  return (
    `✅ <b>Wallet Audit</b> is unlocked in ${where}.\n\n` +
    `<b>/scan &lt;mint&gt;</b> — audit a Solana token\n` +
    (group ? "" : "Or just paste a mint address on its own.\n") +
    `<b>/help</b> — this message\n\n` +
    `<b>What you get</b>\n` +
    `The holders worth reading — wallets over $50k, plus anything fresh, dormant or ` +
    `carrying an insider flag at any size. For each one: the market cap they entered at, ` +
    `every buy and sell since, their win rate and profit across every token they trade, ` +
    `and a read on how much to trust the position.\n\n` +
    `<i>A scan takes one to three minutes.</i>`
  );
}

const cardOpts = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };

/* ---------------- greeting and help ---------------- */

// Added to a group, or someone started a DM. Whoever did it is owed an
// immediate answer about whether the bot works here and what to do if not.
bot.on("my_chat_member", async (ctx) => {
  const status = ctx.myChatMember.new_chat_member.status;
  if (status !== "member" && status !== "administrator") return;
  await ctx.reply(statusCard(ctx.chat, access.isAllowed(ctx.chat.id)), cardOpts);
});

bot.command(["start", "help"], (ctx) => {
  const allowed = access.isAllowed(ctx.chat.id);
  const card = statusCard(ctx.chat, allowed);
  return ctx.reply(allowed ? `${card}\n\n${quotaLine(ctx.chat.id)}` : card, cardOpts);
});

bot.command("quota", (ctx) => {
  if (!access.isAllowed(ctx.chat.id)) return ctx.reply(statusCard(ctx.chat, false), cardOpts);
  return ctx.reply(quotaLine(ctx.chat.id), cardOpts);
});

// Reads the counter without spending one. Both /quota and the footer under a
// finished scan need this, and neither should have to burn a scan to find out
// how many are left.
function quotaLine(chatId) {
  const q = access.quota(chatId, DAILY_SCANS);
  if (q.unlimited) return `<b>Scans:</b> unlimited in this chat · ${q.used} used today`;
  const hours = Math.max(1, Math.round(q.resetIn / 3600000));
  return `<b>Scans:</b> ${q.left} of ${q.limit} left today · resets in ~${hours}h`;
}

/* ---------------- the menu ---------------- */

// Everything the panels need to render, gathered once. They are copy, not
// handlers, so they get facts rather than a context object.
const menuCtx = (ctx) => ({
  chat: ctx.chat,
  allowed: access.isAllowed(ctx.chat.id),
  isAdmin: access.isAdmin(ctx.from?.id),
  owner: OWNER,
  quota: quotaLine(ctx.chat.id),
  minNotable: MIN_NOTABLE,
});

const sendPanel = (ctx, which) =>
  ctx.reply(panel(which, menuCtx(ctx)), { ...cardOpts, reply_markup: menuKeyboard(which) });

bot.command("home", (ctx) => sendPanel(ctx, "home"));
bot.command("info", (ctx) => sendPanel(ctx, "commands"));

bot.callbackQuery(/^h:(\w+)$/, async (ctx) => {
  const which = ctx.match[1];
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(panel(which, menuCtx(ctx)), {
    ...cardOpts,
    reply_markup: menuKeyboard(which),
  });
});

bot.command("redeem", async (ctx) => {
  const code = (ctx.match ?? "").trim();
  if (!code) {
    return ctx.reply("Send the code with it: <code>/redeem ABCD-EFGH</code>", { parse_mode: "HTML" });
  }
  if (access.isAllowed(ctx.chat.id)) {
    return ctx.reply("This chat is already unlocked. Send /help to see what it does.");
  }

  const { ok, reason } = access.redeem(code, ctx.chat);
  if (ok) {
    return ctx.reply(
      `✅ Unlocked <b>${render.esc(ctx.chat.title ?? "this chat")}</b>.\n\n` + statusCard(ctx.chat, true),
      cardOpts
    );
  }
  await ctx.reply(
    {
      unknown: `That code is not one of mine. Ask <a href="https://t.me/${OWNER}">@${OWNER}</a> for one.`,
      spent: "That code has already been used. Ask for a fresh one.",
      already: "This chat is already unlocked.",
    }[reason] ?? "That code did not work.",
    cardOpts
  );
});

/* ---------------- scanning ---------------- */

bot.command("scan", (ctx) => startScan(ctx, (ctx.match ?? "").trim()));

// One wallet on its own, with no token attached. Four calls rather than three
// hundred, so it does not queue and does not count against the daily scans.
bot.command("wallet", async (ctx) => {
  if (!access.isAllowed(ctx.chat.id)) return ctx.reply(statusCard(ctx.chat, false), cardOpts);
  const address = (ctx.match ?? "").trim();
  if (!BASE58.test(address)) {
    return ctx.reply("Send a wallet address: <code>/wallet &lt;address&gt;</code>", { parse_mode: "HTML" });
  }
  const msg = await ctx.reply(`⏳ Reading <code>${render.esc(address)}</code>`, { parse_mode: "HTML" });
  try {
    const report = await auditWallet(address);
    await ctx.api.editMessageText(ctx.chat.id, msg.message_id, render.walletReport(report), cardOpts);
  } catch (err) {
    await ctx.api
      .editMessageText(ctx.chat.id, msg.message_id, `❌ ${render.esc(err.message ?? "Lookup failed.")}`, {
        parse_mode: "HTML",
      })
      .catch(() => {});
  }
});

bot.on("message:text", async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith("/")) return;

  // Privacy mode is left on, so in a group the bot only ever sees messages that
  // mention it. That is the whole point: it should not be reading the room.
  const tagged = username && new RegExp(`@${username}\\b`, "i").test(text);
  const bare = text.replace(new RegExp(`@${username}`, "ig"), "").trim();

  if (ctx.chat.type !== "private" && !tagged) return;

  // A scan is only ever started by /scan — not by pasting an address, in a
  // group or a DM. It costs three minutes and a slice of a shared Helius quota,
  // and an address in a group chat is usually someone showing it to a person
  // rather than asking a bot to spend on it. Tagged with an address attached is
  // clearly someone expecting a scan though, so point at the command instead of
  // silently doing nothing.
  if (BASE58.test(bare)) {
    return ctx.reply(`Send <code>/scan ${render.esc(bare)}</code> to audit it.`, {
      parse_mode: "HTML",
    });
  }
  await ctx.reply(statusCard(ctx.chat, access.isAllowed(ctx.chat.id)), cardOpts);
});

/* ---------------- admin ---------------- */

bot.command("newcode", async (ctx) => {
  if (!access.isAdmin(ctx.from?.id)) return;
  const code = access.mintCode({ note: (ctx.match ?? "").trim() });
  await ctx.reply(
    `Code: <code>${code}</code>\n\nOne use. It unlocks <i>the chat it is redeemed in</i> — ` +
      `in a group, that is everyone in the group.`,
    { parse_mode: "HTML" }
  );
});

bot.command("chats", async (ctx) => {
  if (!access.isAdmin(ctx.from?.id)) return;
  const chats = access.listChats();
  const codes = access.listCodes();
  if (!chats.length && !codes.length) return ctx.reply("Nothing unlocked yet. Mint a code with /newcode.");

  const lines = chats.map(
    (c) => {
      const q = access.quota(c.id, DAILY_SCANS);
      const cap = q.unlimited ? "unlimited" : `${q.used}/${q.limit}`;
      return `<code>${c.id}</code> ${render.esc(c.title)} · ${c.type} · ${cap} today`;
    }
  );
  if (codes.length) {
    lines.push("", `<b>Unused codes:</b> ${codes.map((c) => `<code>${c.code}</code>`).join(" ")}`);
  }
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
});

bot.command("limit", async (ctx) => {
  if (!access.isAdmin(ctx.from?.id)) return;
  const [id, nRaw] = (ctx.match ?? "").trim().split(/\s+/);
  if (!id || nRaw === undefined) {
    return ctx.reply(
      "<code>/limit &lt;chatId&gt; &lt;scans per day&gt;</code>\n\n0 means unlimited. Chat ids come from /chats.",
      { parse_mode: "HTML" }
    );
  }
  const n = Number(nRaw);
  if (!Number.isFinite(n) || n < 0) return ctx.reply("Give a number, 0 or higher.");
  if (!access.setLimit(id, n)) return ctx.reply(`No unlocked chat with id ${id}.`);
  await ctx.reply(n === 0 ? `Chat ${id} is now unlimited.` : `Chat ${id} is capped at ${n} scans a day.`);
});

bot.command("revoke", async (ctx) => {
  if (!access.isAdmin(ctx.from?.id)) return;
  const id = (ctx.match ?? "").trim();
  await ctx.reply(access.revoke(id) ? `Revoked ${id}.` : `No chat with id ${id}.`);
});

/* ---------------- the scan itself ---------------- */

async function startScan(ctx, mint) {
  // The admin is not exempt. Every chat is unlocked by a code, including the
  // owner's own DMs.
  if (!access.isAllowed(ctx.chat.id)) {
    return ctx.reply(statusCard(ctx.chat, false), cardOpts);
  }
  if (!BASE58.test(mint)) return ctx.reply("That does not look like a Solana mint address.");
  if (isBusyFor(ctx.chat.id)) return ctx.reply("You already have a scan running. One at a time.");

  const spend = access.spendScan(ctx.chat.id, DAILY_SCANS);
  if (!spend.ok) {
    const hours = Math.ceil(spend.resetIn / 3600000);
    return ctx.reply(`Daily limit reached (${spend.limit} scans). Resets in about ${hours}h.`);
  }

  const msg = await ctx.reply(render.progress(mint, "Starting", 0, 0), { parse_mode: "HTML" });

  // Telegram allows roughly one edit per second per chat, and the scan emits
  // progress far faster than that during enrichment. Dropping intermediate
  // frames costs nothing; not dropping them earns a 429.
  let lastEdit = 0;
  const paint = async (text) => {
    const now = Date.now();
    if (now - lastEdit < 2500) return;
    lastEdit = now;
    try {
      await ctx.api.editMessageText(ctx.chat.id, msg.message_id, text, { parse_mode: "HTML" });
    } catch {
      // an unchanged message, or a rate limit — neither is worth failing a scan over
    }
  };

  try {
    const result = await enqueue(
      ctx.chat.id,
      () =>
        runScan(mint, normaliseParams({ topN: TOP_N }), (p) => {
          paint(render.progress(mint, p.stage, p.done ?? 0, p.total ?? 0));
        }),
      (ahead) => paint(render.progress(mint, `Queued behind ${ahead} scan${ahead === 1 ? "" : "s"}`, 0, 0))
    );

    const id = keep(result);

    // Summary plus buttons, not a dump.
    //
    // Posting every wallet was tried and was worse: fifty of them ran to five
    // messages and left you scrolling ten screens to get back to the top, with
    // no way to jump to the whales. The buttons were the thing that made it
    // navigable. The full list is still one tap away for when you want it.
    await ctx.api.editMessageText(ctx.chat.id, msg.message_id, render.summary(result), {
      ...cardOpts,
      reply_markup: tierKeyboard(result, id),
    });
    await ctx.reply(quotaLine(ctx.chat.id), cardOpts);
  } catch (err) {
    await ctx.api
      .editMessageText(ctx.chat.id, msg.message_id, `❌ ${render.esc(err.message ?? "Scan failed.")}`, {
        parse_mode: "HTML",
      })
      .catch(() => {});
  }
}

/* ---------------- navigation ---------------- */

// The five groups worth a counter, and nothing else.
//
// The classifier still produces every other label and the wallet cards still
// show them — this is only about which buttons exist. A row of fourteen tier
// buttons was most of the message and made the five that get used hard to hit.
//
// Dormant is one button rather than two: the seven and ten day tiers are a
// distinction for tuning, not for someone deciding what to look at.
const GROUPS = [
  { key: "whale", name: "Whales", labels: ["whale"] },
  { key: "rich", name: "Rich", labels: ["rich"] },
  { key: "exchange", name: "Exchange", labels: ["exchange"] },
  { key: "fresh", name: "Fresh", labels: ["fresh"] },
  { key: "dormant", name: "Dormant", labels: ["dormant_7d", "dormant_10d"] },
];

const groupFor = (key) => GROUPS.find((g) => g.key === key);

const notable = (result) => result.holders.filter((h) => h.notable);

function tierKeyboard(result, id) {
  const shown = notable(result);
  const kb = new InlineKeyboard();
  const counts = new Map();
  for (const h of shown) for (const l of h.labels) counts.set(l, (counts.get(l) ?? 0) + 1);

  let col = 0;
  for (const g of GROUPS) {
    const n = g.labels.reduce((sum, l) => sum + (counts.get(l) ?? 0), 0);
    if (!n) continue;
    kb.text(`${g.name} ${n}`, `t:${id}:${g.key}:0`);
    if (++col % 2 === 0) kb.row();
  }
  if (col % 2) kb.row();
  kb.text(`Page through all ${shown.length}`, `t:${id}:all:0`);
  kb.row();
  kb.text("📋 List them all at once", `L:${id}`);
  return kb;
}

function walletKeyboard(id, tier, i, total) {
  const kb = new InlineKeyboard();
  if (total > 1) {
    kb.text("‹ Prev", `t:${id}:${tier}:${(i - 1 + total) % total}`)
      .text(`${i + 1}/${total}`, "noop")
      .text("Next ›", `t:${id}:${tier}:${(i + 1) % total}`)
      .row();
  }
  kb.text("↩ Summary", `s:${id}`);
  return kb;
}

bot.callbackQuery("noop", (ctx) => ctx.answerCallbackQuery());

// The wall of text, on request. Answers "just show me everything" without
// making it the default for a scan that finds fifty wallets.
bot.callbackQuery(/^L:(\w+)$/, async (ctx) => {
  const entry = scans.get(ctx.match[1]);
  await ctx.answerCallbackQuery();
  if (!entry) return ctx.editMessageText("That scan has expired. Run it again.");

  const pages = render.fullList(entry.result);
  for (let i = 0; i < pages.length; i++) {
    await ctx.reply(pages[i], cardOpts);
    // Telegram throttles bursts into one chat; a pause keeps a long list from
    // arriving out of order or being dropped.
    if (i < pages.length - 1) await new Promise((r) => setTimeout(r, 400));
  }
});

bot.callbackQuery(/^s:(\w+)$/, async (ctx) => {
  const entry = scans.get(ctx.match[1]);
  await ctx.answerCallbackQuery();
  if (!entry) return ctx.editMessageText("That scan has expired. Run it again.");
  await ctx.editMessageText(render.summary(entry.result), {
    ...cardOpts,
    reply_markup: tierKeyboard(entry.result, ctx.match[1]),
  });
});

bot.callbackQuery(/^t:(\w+):([a-z_]+):(\d+)$/, async (ctx) => {
  const [, id, tier, idxRaw] = ctx.match;
  const entry = scans.get(id);
  await ctx.answerCallbackQuery();
  if (!entry) return ctx.editMessageText("That scan has expired. Run it again.");

  const g = groupFor(tier);
  const list =
    tier === "all"
      ? notable(entry.result)
      : notable(entry.result).filter((h) => g && h.labels.some((l) => g.labels.includes(l)));
  if (!list.length) return;

  const i = Math.min(Number(idxRaw), list.length - 1);
  await ctx.editMessageText(render.wallet(list[i], i, list.length), {
    ...cardOpts,
    reply_markup: walletKeyboard(id, tier, i, list.length),
  });
});

/* ---------------- lifecycle ---------------- */

bot.catch((err) => {
  const e = err.error;
  if (e instanceof GrammyError) console.error("telegram rejected:", e.description);
  else if (e instanceof HttpError) console.error("could not reach telegram:", e);
  else console.error("handler failed:", e);
});

await bot.api.setMyCommands([
  { command: "scan", description: "Audit a Solana token by mint address" },
  { command: "help", description: "What this bot does" },
  { command: "home", description: "Menu: what this bot does" },
  { command: "info", description: "Every command" },
  { command: "wallet", description: "Look up one wallet's trading record" },
  { command: "home", description: "Menu — what this bot does" },
  { command: "info", description: "Every command" },
  { command: "quota", description: "How many scans are left today" },
  { command: "redeem", description: "Redeem an access code" },
]);

const me = await bot.api.getMe();
username = me.username;
console.log(`Wallet Audit running as @${username}. Owner @${OWNER}. Queue depth ${depth()}.`);
console.log(`Admin id: ${process.env.TELEGRAM_ADMIN_ID ?? "(unset — /newcode will not work)"}`);

bot.start({
  drop_pending_updates: true,
  allowed_updates: ["message", "callback_query", "my_chat_member"],
});
