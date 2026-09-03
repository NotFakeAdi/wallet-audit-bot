// One scan at a time, for the whole bot.
//
// Not a nicety. The GMGN throttle in lib/gmgn.js is per process, so two
// concurrent scans double the request rate and earn the IP ban that already
// cost a scan during development. Helius has its own rate limiter for the same
// reason. Serialising is also honest to the user: a scan takes over a minute,
// and "you are second in line" is better information than a progress bar that
// has silently stopped because something else is spending the credits.

const waiting = [];
let running = null;

export const depth = () => waiting.length + (running ? 1 : 0);

export function isBusyFor(chatId) {
  const id = String(chatId);
  return running?.chatId === id || waiting.some((j) => j.chatId === id);
}

export function enqueue(chatId, job, onQueued) {
  const entry = { chatId: String(chatId), job };

  // The promise is wired before the entry is queued, because pump() can run the
  // job synchronously on an idle queue — resolve would not exist yet if this
  // were built afterwards, and the caller would wait forever on a scan that had
  // already finished.
  const promise = new Promise((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });

  const ahead = depth();
  waiting.push(entry);
  if (ahead > 0) onQueued?.(ahead);

  pump();
  return promise;
}

async function pump() {
  if (running || !waiting.length) return;
  const entry = waiting.shift();
  running = entry;
  try {
    entry.resolve(await entry.job());
  } catch (err) {
    entry.reject(err);
  } finally {
    running = null;
    pump();
  }
}
