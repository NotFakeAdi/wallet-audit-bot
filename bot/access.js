// Who is allowed to use the bot.
//
// The unit of access is a CHAT, not a person. In a group everyone can read the
// bot's replies, so gating individuals there would be theatre — one authorised
// member turns the bot on for the whole room. So a code authorises the chat it
// is redeemed in: a private chat authorises that one person, a group authorises
// that group.
//
// Persisted as JSON rather than SQLite. Two or three people and a couple of
// groups is a file, not a database, and a native module would need compiling on
// every host this ever runs on. The shape below is a straight swap for a table
// if it ever outgrows that.

import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from "fs";
import { dirname, join } from "path";
import { randomBytes } from "crypto";

const FILE = process.env.BOT_DATA ?? join(process.cwd(), "bot-data", "access.json");

const EMPTY = { chats: {}, codes: {}, usage: {} };

function load() {
  try {
    return { ...EMPTY, ...JSON.parse(readFileSync(FILE, "utf-8")) };
  } catch {
    return structuredClone(EMPTY);
  }
}

// Written to a temporary file and renamed, so a crash mid-write cannot leave a
// half-written allowlist that locks everyone out on restart.
function save(db) {
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(db, null, 2));
  renameSync(tmp, FILE);
}

let db = load();

export const isAdmin = (userId) => String(userId) === String(process.env.TELEGRAM_ADMIN_ID);

// No bypass for the admin. Owning the bot is not the same as having unlocked a
// chat, and the owner exercising the redeem path is the only way that path gets
// tested before ten other people rely on it.
export function isAllowed(chatId) {
  return Boolean(db.chats[String(chatId)]);
}

// Unambiguous by construction: no vowels, so nothing spells a word, and no 0/O
// or 1/I, which are the characters people mistype when reading a code aloud in
// a voice chat.
const ALPHABET = "23456789BCDFGHJKLMNPQRSTVWXYZ";

function codeWord(n = 4) {
  const bytes = randomBytes(n);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

export function mintCode({ note = "", uses = 1 } = {}) {
  const code = `${codeWord()}-${codeWord()}`;
  db.codes[code] = { created: Date.now(), uses, note };
  save(db);
  return code;
}

// Returns why it failed rather than a bare false, because "that code is used
// up" and "that code was never real" should not read the same to someone who
// was handed a code that a friend already redeemed.
export function redeem(code, chat) {
  // Re-read first. Codes can be minted by a script or by a second process, and
  // an in-memory copy from process start would reject a code that is sitting in
  // the file — the file is the source of truth, and one read per redemption
  // costs nothing.
  db = load();
  const key = String(code).trim().toUpperCase();
  const entry = db.codes[key];
  if (!entry) return { ok: false, reason: "unknown" };
  if (entry.uses <= 0) return { ok: false, reason: "spent" };

  const id = String(chat.id);
  if (db.chats[id]) return { ok: false, reason: "already" };

  entry.uses -= 1;
  db.chats[id] = {
    title: chat.title ?? chat.username ?? chat.first_name ?? id,
    type: chat.type,
    added: Date.now(),
    viaCode: key,
  };
  save(db);
  return { ok: true };
}

export function revoke(chatId) {
  const id = String(chatId);
  if (!db.chats[id]) return false;
  delete db.chats[id];
  save(db);
  return true;
}

export const listChats = () =>
  Object.entries(db.chats).map(([id, v]) => ({ id, ...v, scans: db.usage[id]?.count ?? 0 }));

export const listCodes = () =>
  Object.entries(db.codes)
    .filter(([, v]) => v.uses > 0)
    .map(([code, v]) => ({ code, ...v }));

// A daily cap per chat. Everyone shares one Helius quota, and the first symptom
// of exhausting it is scans failing rather than any warning, so the ceiling is
// here rather than discovered later.
const DAY = 86400000;

// A per-chat override on the daily cap. Null means "use the default"; zero
// means unlimited, which is how the chat this bot was built for is set — it
// pays for the Helius quota, so it does not queue behind a limit designed to
// stop a borrowed group draining it.
export function setLimit(chatId, limit) {
  const id = String(chatId);
  if (!db.chats[id]) return false;
  db.chats[id].limit = limit === null ? null : Math.max(0, Number(limit) || 0);
  save(db);
  return true;
}

export const limitFor = (chatId, fallback) => {
  const own = db.chats[String(chatId)]?.limit;
  return own === undefined || own === null ? fallback : own;
};

// What is left today, without spending anything. The scan footer and /quota
// both need to answer this, and neither should consume a scan to find out.
export function quota(chatId, fallback) {
  const id = String(chatId);
  const limit = limitFor(id, fallback);
  const u = db.usage[id];
  const fresh = !u || Date.now() - u.since > DAY;
  const used = fresh ? 0 : u.count;
  return {
    limit,
    used,
    unlimited: limit === 0,
    left: limit === 0 ? Infinity : Math.max(0, limit - used),
    resetIn: fresh ? DAY : DAY - (Date.now() - u.since),
  };
}

export function spendScan(chatId, fallback) {
  const id = String(chatId);
  const now = Date.now();
  const limit = limitFor(id, fallback);
  const u = db.usage[id] ?? { count: 0, since: now, total: 0 };
  if (now - u.since > DAY) {
    u.count = 0;
    u.since = now;
  }
  if (limit !== 0 && u.count >= limit) {
    return { ok: false, resetIn: DAY - (now - u.since), limit };
  }
  u.count += 1;
  u.total = (u.total ?? 0) + 1;
  db.usage[id] = u;
  save(db);
  return {
    ok: true,
    used: u.count,
    limit,
    unlimited: limit === 0,
    left: limit === 0 ? Infinity : Math.max(0, limit - u.count),
  };
}

export function reload() {
  db = load();
}
