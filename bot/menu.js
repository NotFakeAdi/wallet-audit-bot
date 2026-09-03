// /home, and the panels behind it.
//
// One message that swaps its own contents rather than four messages stacked up
// the chat: learning what the bot measures should not mean scrolling past three
// walls of text you have already read. Every panel carries a Back button, and
// home is the only one with a forward menu.
//
// Kept out of index.js because index.js is handlers and this is copy, and the
// two change for completely different reasons.

import { InlineKeyboard } from "grammy";

export function panel(which, { chat, allowed, isAdmin, owner, quota, minNotable }) {
  const group = chat.type !== "private";

  if (which === "tracks") {
    return [
      "<b>WHAT IT TRACKS</b>",
      "",
      "<b>Who gets listed</b>",
      `Wallets worth <b>$${minNotable.toLocaleString()}</b> or more across everything they hold, plus any ` +
        "wallet that is fresh or dormant at any size. The rest are still scanned and still " +
        "counted in the percentages — they just do not take up a row.",
      "",
      "<b>Size, measured across the whole wallet</b>",
      "<b>Rich</b> — $50k to $100k",
      "<b>Whale</b> — $100k and up",
      "<b>Exchange</b> — $5M and up, possibly custodial",
      "<i>Share of one token says nothing about who is holding it: 3% of a $40k launch is $1,200.</i>",
      "",
      "<b>Timing</b>",
      "<b>Fresh</b> — wallet created just before it bought",
      "<b>Dormant</b> — silent a week or more, then woke up for this token",
      "",
      "<b>Also flagged, from the chain</b>",
      "Team, bundled, sniper and insider wallets, traced through the funding graph.",
      "",
      "<b>Also flagged, from GMGN</b>",
      "KOLs and top-followed accounts, with their handle and follower count. Smart money. " +
        "Arbitrage and MEV bots, whose balance is inventory rather than a position.",
      "",
      "<b>For each wallet</b>",
      "· the market cap it entered at, and the move since",
      "· every buy and sell, with dates and market caps",
      "· win rate and profit across <i>every</i> token it trades, last 30 days",
      "· a read on how much to trust the position, with the reasons",
      "",
      "<b>Order</b>",
      "By holder rank — position size in the token being scanned. The buttons under a scan " +
        "filter to one group and page through it.",
    ].join("\n");
  }

  if (which === "commands") {
    const lines = [
      "<b>COMMANDS</b>",
      "",
      "<b>/scan &lt;mint&gt;</b> — audit a Solana token",
      "<b>/home</b> — this menu",
      "<b>/info</b> — the command list",
      "<b>/help</b> — what the bot does here",
      "<b>/quota</b> — scans left today",
      "<b>/redeem &lt;code&gt;</b> — unlock this chat",
    ];
    // The owner's own commands are only listed to the owner. Everyone else
    // reading a list of things they cannot do is noise.
    if (isAdmin) {
      lines.push(
        "",
        "<i>Owner only</i>",
        "<b>/newcode</b> — mint an access code",
        "<b>/chats</b> — unlocked chats and their usage",
        "<b>/limit &lt;chatId&gt; &lt;n&gt;</b> — set a daily cap, 0 for unlimited",
        "<b>/revoke &lt;chatId&gt;</b> — lock a chat again"
      );
    }
    return lines.join("\n");
  }

  if (which === "scanning") {
    return [
      "<b>HOW TO SCAN</b>",
      "",
      "Send <b>/scan</b> followed by a Solana mint address:",
      "",
      "<code>/scan A13oRB9FFaiUjfi6LdCg6p9ka1u8SfGkUFs4SKvPpump</code>",
      "",
      "It takes one to three minutes. You get a summary of the token, then buttons to page " +
        "through the wallets worth reading, grouped by what they are.",
      "",
      "<i>Pasting an address on its own does not start a scan" +
        (group ? ", and tagging the bot does not either" : "") +
        ". A scan is slow and spends API credits, so it only ever runs when asked for by name.</i>",
    ].join("\n");
  }

  return [
    "<b>Wallet Audit</b>",
    "",
    "Solana holder audits. Who actually holds a token, what market cap they got in at, what " +
      "they have done since, and how they trade everything else.",
    "",
    allowed
      ? `${quota}\n\n<i>Send /scan &lt;mint&gt; to start.</i>`
      : `🔒 Locked in ${group ? "this group" : "your DMs"}. DM ` +
        `<a href="https://t.me/${owner}">@${owner}</a> for a code, then send ` +
        `<code>/redeem YOUR-CODE</code> here.`,
  ].join("\n");
}

export function menuKeyboard(which) {
  const kb = new InlineKeyboard();
  if (which === "home") {
    kb.text("📊 How to scan", "h:scanning").text("🔎 What it tracks", "h:tracks").row();
    kb.text("⌨️ Commands", "h:commands");
  } else {
    kb.text("↩ Back", "h:home");
  }
  return kb;
}
