// Writes the synthetic store into the OctoShell Test profile (com.octoshell.test), never the real app's.
// node scripts/perf/writeStore.mjs [--chats 10] [--tabs 30] [--blocks 200] [--messages 40] [--format today|sessions] [--git|--no-git]
// Refuses while "OctoShell Test" runs, and when the profile folders are missing or not exactly the test ones.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { makeStore, encodeLocalStorageValue } from "./synth.mjs";

const HOME = os.homedir();
export const TEST_ID = "com.octoshell.test";
export const DB_DIR = path.join(HOME, "Library/Application Support", TEST_ID);
export const WEBKIT_DIR = path.join(HOME, "Library/WebKit", TEST_ID);
export const SANDBOX_ROOT = path.join(HOME, "Library/Caches/octoshell-run/sandbox/perf");
export const DEFAULTS = { chats: 10, tabs: 30, blocks: 200, messages: 40, format: "today", git: true, seed: 1 };

export function testAppRunning() {
  try { execFileSync("pgrep", ["-f", "OctoShell Test.app/Contents/MacOS/"], { stdio: "ignore" }); return true; } catch { return false; }
}

/** The one localstorage.sqlite3 under the test WebKit folder; throws on zero or several. */
export function findLocalStorage(webkitDir = WEBKIT_DIR) {
  const hits = [];
  const data = path.join(webkitDir, "WebsiteData/Default");
  for (const a of safeDir(data)) for (const b of safeDir(path.join(data, a))) {
    const f = path.join(data, a, b, "LocalStorage/localstorage.sqlite3");
    if (fs.existsSync(f)) hits.push(f);
  }
  if (hits.length !== 1) throw new Error(`expected exactly one localstorage.sqlite3 under ${data}, found ${hits.length}. Launch the test app once with launch({fresh: true}) first.`);
  return hits[0];
}
const safeDir = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

export function parseArgs(argv) {
  const o = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--git") o.git = true;
    else if (a === "--no-git") o.git = false;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (["--chats", "--tabs", "--blocks", "--messages", "--seed"].includes(a)) {
      const v = Number(argv[++i]);
      if (!Number.isInteger(v) || v < 0) throw new Error(`${a} needs a non-negative integer`);
      o[a.slice(2)] = v;
    } else if (a === "--format") o.format = argv[++i];
    else throw new Error(`unknown flag ${a}`);
  }
  return o;
}

export const HELP = `usage: node scripts/perf/writeStore.mjs [--chats ${DEFAULTS.chats}] [--tabs ${DEFAULTS.tabs}] [--blocks ${DEFAULTS.blocks}] [--messages ${DEFAULTS.messages}] [--format ${DEFAULTS.format}|sessions] [--seed ${DEFAULTS.seed}] [--git | --no-git]
Writes a synthetic store into the ${TEST_ID} profile. Refuses while OctoShell Test runs.`;

export function writeStore(opts, { dbDir = DB_DIR, webkitDir = WEBKIT_DIR, root = SANDBOX_ROOT } = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (path.basename(dbDir) !== TEST_ID || path.basename(webkitDir) !== TEST_ID) throw new Error(`refusing: target is not the ${TEST_ID} profile`);
  if (testAppRunning()) throw new Error("refusing: OctoShell Test is running. Quit it first.");
  const dbFile = path.join(dbDir, "octoshell.db");
  if (!fs.existsSync(dbFile)) throw new Error(`${dbFile} is missing. Launch the test app once with launch({fresh: true}), quit it, then retry.`);
  const lsFile = findLocalStorage(webkitDir);
  const store = makeStore({ chats: o.chats, tabs: o.tabs, blocks: o.blocks, messages: o.messages, seed: o.seed, root, format: o.format });

  const db = new DatabaseSync(dbFile);
  try {
    db.exec("BEGIN");
    db.exec("DELETE FROM blocks; DELETE FROM chats;");
    const putChat = db.prepare("INSERT OR REPLACE INTO chats(id, data, updated_at) VALUES (?, ?, ?)");
    for (const c of store.chats) putChat.run(c.id, c.data, c.updated_at);
    const putBlocks = db.prepare("INSERT OR REPLACE INTO blocks(session_id, data, updated_at) VALUES (?, ?, ?)");
    const now = Date.now();
    for (const [id, data] of store.blockRows) putBlocks.run(id, data, now);
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; } finally { db.close(); }

  const ls = new DatabaseSync(lsFile);
  try {
    const put = ls.prepare("INSERT OR REPLACE INTO ItemTable(key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(store.localStorage)) put.run(k, encodeLocalStorageValue(v));
    // A fresh launch marks the move into the chats done; a today store has no marks.
    const drop = ls.prepare("DELETE FROM ItemTable WHERE key = ?");
    for (const k of store.removeKeys) drop.run(k);
    ls.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { ls.close(); }

  if (o.git) {
    for (const dir of store.folders) {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(path.join(dir, ".git"))) continue;
      fs.writeFileSync(path.join(dir, "README.md"), `${path.basename(dir)}\n`);
      const g = (...args) => execFileSync("git", ["-c", "user.name=perf", "-c", "user.email=perf@example.invalid", ...args], { cwd: dir, stdio: "ignore" });
      g("init", "-q"); g("add", "-A"); g("commit", "-q", "-m", "init");
    }
  } else for (const dir of store.folders) fs.mkdirSync(dir, { recursive: true });
  return { chats: o.chats, tabs: o.tabs, blocks: o.blocks, messages: o.messages, folders: store.folders.length, firstChatTitle: JSON.parse(store.chats[0]?.data ?? "{}").title };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) console.log(HELP);
    else console.log(JSON.stringify(writeStore(o)));
  } catch (e) { console.error(e.message); process.exit(1); }
}
