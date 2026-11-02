// Synthetic OctoShell store: chats, per-tab block rows and the localStorage keys
// that open chat 0's tabs. Deterministic for a seed. Pure: no I/O.

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = "alpha build commit deploy editor feature git handler index job kernel lint merge node output patch query route state test update view window yield".split(" ");

function text(rng, len) {
  let s = "";
  while (s.length < len) s += WORDS[Math.floor(rng() * WORDS.length)] + " ";
  return s.slice(0, len).trimEnd().padEnd(len, ".");
}

function uuid(rng) {
  const h = (n) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
  return `${h(8)}-${h(4)}-4${h(3)}-${"89ab"[Math.floor(rng() * 4)]}${h(3)}-${h(12)}`;
}

const pad = (n) => String(n).padStart(2, "0");
const BASE_TIME = 1_760_000_000_000;

// A run of 10 blocks: 3 command, 2 user, 3 assistant, 2 tool.
const RUN = ["command", "user", "assistant", "tool", "command", "user", "assistant", "tool", "command", "assistant"];

function makeBlock(rng, kind, i, start, cwd) {
  const id = uuid(rng), startedAt = start + i * 1000;
  if (kind === "command") {
    const out = text(rng, 400);
    return { id, startedAt, kind: "command", command: `echo ${text(rng, 12).replace(/ /g, "_")}`, status: "success", exitCode: 0, cwd, outputText: out, frozenHtml: `<pre>${text(rng, 1200 - 11)}</pre>` };
  }
  if (kind === "user") return { id, startedAt, kind: "agentText", role: "user", text: text(rng, 200) };
  if (kind === "assistant") return { id, startedAt, kind: "agentText", role: "assistant", text: text(rng, 800), provider: "claude" };
  return { id, startedAt, kind: "agentTool", toolName: "Bash", toolInput: `ls ${cwd}`, status: "success", result: text(rng, 1500) };
}

export function makeStore({ chats, tabs, blocks, messages, seed, root, format }) {
  if (format !== "today") throw new Error(`unknown store format: ${format}`);
  const rng = mulberry32(seed);
  const out = { chats: [], blockRows: new Map(), localStorage: {}, folders: [] };
  let openTabs = [];
  for (let i = 0; i < chats; i++) {
    const updatedAt = BASE_TIME - i * 3_600_000;
    const msgs = [];
    for (let m = 0; m < messages; m++) {
      const user = m % 2 === 0;
      const body = text(rng, user ? 120 : 600);
      msgs.push({ role: user ? "user" : "assistant", content: user && m === 0 ? `Synthetic chat ${pad(i)}: ${body}` : body });
    }
    const id = uuid(rng);
    const session = { id, title: `Synthetic chat ${pad(i)}`, updatedAt, messages: msgs, actionState: {} };
    out.chats.push({ id, data: JSON.stringify(session), updated_at: updatedAt });
    for (let j = 0; j < tabs; j++) {
      const tabId = uuid(rng), cwd = `${root}/c${pad(i)}-t${pad(j)}`;
      const start = updatedAt - blocks * 1000;
      const rows = [];
      for (let b = 0; b < blocks; b++) rows.push(makeBlock(rng, RUN[b % RUN.length], b, start, cwd));
      out.blockRows.set(tabId, JSON.stringify(rows));
      out.folders.push(cwd);
      if (i === 0) openTabs.push({ id: tabId, name: `c${pad(i)}-t${pad(j)}`, cwd });
    }
  }
  out.localStorage["octoshell.projects"] = openTabs;
  out.localStorage["octoshell.onboardingDone"] = true;
  return out;
}

/** localStorage values sit in WebKit's sqlite as UTF-16LE text: a string as is, else JSON. */
export function encodeLocalStorageValue(v) {
  return Buffer.from(typeof v === "string" ? v : JSON.stringify(v), "utf16le");
}
