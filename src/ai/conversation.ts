// Going on with the assistant's `claude` conversation instead of sending the whole
// chat and every project again with each message. What the service has cached costs a
// tenth to read, and what it has not costs double to write, so going on only pays
// while the cache lasts. Measured with scripts/perf/orchestrator.mjs.
import type { ChatMessage, ChatReply } from "./AiClient";

/** Everything the assistant is told besides the chat. */
export interface Context {
  /** The instructions. When they change, the conversation starts over. */
  rules: string;
  names: string;
  active: string;
  /** `key` is `text` without what changes by itself, such as an age. */
  projects: { id: string; key: string; text: string }[];
}

/** A conversation the CLI kept, and what it has been told. */
export interface Conversation {
  id: string;
  /** The account, model and tools it runs with. */
  as: string;
  rules: string;
  names: string;
  active: string;
  /** Each project's `key` as last sent. */
  sent: Map<string, string>;
  memories: Set<string>;
  /** How many of the chat's messages it knows, and the last of them. */
  count: number;
  last: string;
  until: number;
  /** A summary took its place, which may have lost what it was told. */
  retell?: true;
}

/** Ceiling on what goes along with the chat, in characters (about 22K tokens). */
export const CONTEXT_CAP = 90_000;
/** How much of a long chat a new conversation is given, in characters. */
const CHAT_CAP = 60_000;
/** Past this many tokens it is cheaper, and clearer to the model, to start over. */
const MAX_TOKENS = 120_000;
/** The cache may end while a message is on its way. */
const MARGIN_MS = 60_000;

const cap = (s: string) => (s.length > CONTEXT_CAP ? `${s.slice(0, CONTEXT_CAP)}\n\n…(context truncated to fit limit)…` : s);
const list = (c: Pick<Context, "names" | "active">) => `Available projects: ${c.names}.\nThe user is looking at: ${c.active || "(none)"}.`;

export function goesOn(c: Conversation | undefined, now: { as: string; rules: string; messages: ChatMessage[]; now: number }): boolean {
  return !!c && c.as === now.as && c.rules === now.rules && now.now < c.until && now.messages[c.count - 1]?.content === c.last;
}

/** The CLI no longer has the conversation. */
export const isLost = (error: unknown) => /no conversation found/i.test(String(error));

/** What to do about an answer that failed for want of a login, or "" for any other. */
export function loginAdvice(error: unknown, provider: string): string {
  if (!/not logged in|please run \/login|failed to authenticate|authentication required|token has expired/i.test(String(error))) return "";
  const other = "or choose another agent for the orchestrator in Settings, Coding, Orchestrator.";
  if (provider === "claude") return `\n\nSend \`/login\` here to log in to the account the orchestrator uses, ${other}`;
  if (provider === "acp-codex") return `\n\nLog in to Codex, ${other}`;
  return `\n\nLog in with that agent's own tool, ${other}`;
}

/** For a new conversation: everything. Memory goes above the projects because the cap
 *  trims from the end, and the assistant can look at a project again. */
export function fullContext(c: Context, memory: string, leftOut = 0): string {
  return cap(
    [
      c.rules,
      ...(memory ? [memory] : []),
      ...(leftOut ? [`# The chat\n${leftOut} earlier messages are left out, after the first one.`] : []),
      `# Open projects\n${list(c)}\n\n${c.projects.map((p) => p.text).join("\n\n")}`,
    ].join("\n\n"),
  );
}

/** For one that goes on: only what is new. */
export function updateContext(before: Conversation, c: Context, memory: string): string {
  const changed = c.projects.filter((p) => before.sent.get(p.id) !== p.key);
  return cap(
    [
      "# Workspace update\nYour instructions still apply. What is below replaces what you were told about the same project. The others have not changed.",
      ...(memory ? [memory] : []),
      ...(before.names !== c.names || before.active !== c.active ? [list(c)] : []),
      changed.length ? `# Projects that changed\n${changed.map((p) => p.text).join("\n\n")}` : "No project has changed.",
    ].join("\n\n"),
  );
}

/** The chat as a new conversation gets it: its first message, which says what it is
 *  about, and as many of the last ones as fit. */
export function carryOver(messages: ChatMessage[]): ChatMessage[] {
  let from = messages.length - 1;
  for (let size = messages[from]?.content.length ?? 0; from > 0; from--) {
    size += messages[from - 1].content.length;
    if (size > CHAT_CAP) break;
  }
  return from > 1 ? [messages[0], ...messages.slice(from)] : messages;
}

/** What to go on with after a reply, if anything. */
export function started(
  before: Conversation | null,
  got: ChatReply,
  turn: { as: string; context: Context; system: string; memories: string[]; since: number; count: number },
): Conversation | null {
  if (!got.sessionId || !got.cacheSecs || (got.contextTokens ?? 0) > MAX_TOKENS) return null;
  const { rules, names, active, projects } = turn.context;
  const sent = new Map(before?.sent);
  // One that the cap cut off has not been sent.
  for (const p of projects) if (turn.system.includes(p.text)) sent.set(p.id, p.key);
  return {
    id: got.sessionId, as: turn.as, rules, names, active, sent,
    memories: new Set([...(before?.memories ?? []), ...turn.memories]),
    count: turn.count, last: got.reply,
    until: turn.since + got.cacheSecs * 1000 - MARGIN_MS,
  };
}

/** After /compact: the next message tells it everything again, on top of the summary.
 *  That is short, so it pays even though nothing of it is cached yet. */
export function compacted(before: Conversation, id: string, now: number): Conversation {
  return { ...before, id, sent: new Map(), memories: new Set(), retell: true, until: now + 3_600_000 };
}

/** After a command of your own, which went out as typed. Null when the chat had
 *  something else to tell it too: then it starts over, with all of it. */
export function afterCommand(before: Conversation, got: ChatReply, messages: ChatMessage[], since: number): Conversation | null {
  if (!got.sessionId || !got.cacheSecs || (got.contextTokens ?? 0) > MAX_TOKENS) return null;
  if (before.retell || messages.slice(before.count, -1).some((m) => !m.aside)) return null;
  return { ...before, id: got.sessionId, count: messages.length + 1, last: got.reply, until: since + got.cacheSecs * 1000 - MARGIN_MS };
}
