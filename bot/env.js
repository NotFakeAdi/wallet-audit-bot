// Loads .env.local for plain Node.
//
// Next.js does this for the web app automatically, which is why lib/ can read
// process.env and never think about it. The bot is a bare Node process, so it
// has to do the same job itself or every key comes back undefined — and the
// first symptom would be lib/ reporting "HELIUS_API_KEY is not set" from a file
// that plainly contains it.
//
// Deliberately not dotenv: dotenv reads .env, not .env.local, and this is nine
// lines. A host that injects real environment variables (Railway does) needs
// none of it, so anything already set wins.

import { readFileSync } from "fs";
import { join } from "path";

for (const file of [".env.local", ".env"]) {
  let text;
  try {
    text = readFileSync(join(process.cwd(), file), "utf-8");
  } catch {
    continue;
  }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    const [, key, raw] = m;
    if (process.env[key] !== undefined) continue; // the host's own value wins
    process.env[key] = raw.trim().replace(/^["']|["']$/g, "");
  }
}
