import type { ChatMessage } from "../ai/AiClient";
import type { ChatRun } from "./chatRun.ts";
import type { SessionCounts, SessionProjects, SessionStatus } from "../sessions/sessionTypes";

/** Per-action lifecycle once the model proposed it (keyed `msgIndex:actionIndex`). */
/** `running` is the in-flight state. Worktree dispatch awaits `git worktree add`
 *  plus a dependency copy — seconds, and far longer on a loaded machine. Without a
 *  state to occupy that window the card kept offering Confirm and "Run all" kept
 *  counting the action as pending, so every impatient re-click started ANOTHER
 *  dispatch. It is deliberately NOT persisted (see OrchestratorSession.toRow): a
 *  reload must never resurrect a card stuck mid-flight. */
export type ActionState = "running" | "done" | "dismissed" | "error";
export type Autonomy = "confirm" | "auto";

/** A chat's autonomy and live watch. */
export interface Flags {
  autonomy: Autonomy;
  liveWatch: boolean;
}

/** The flags a chat starts with: its own stored pair, else the global one (the
 *  last pair set in any chat), else confirm with watch off (Task 4.3, S4).
 *  `autoRun` is the old boolean; "autonomous" was a short-lived third state
 *  that is now what Auto means. */
export function readFlags(own: unknown, global: unknown): Flags {
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as { autoRun?: boolean; autonomy?: string; liveWatch?: boolean }) : null);
  const f = obj(own) ?? obj(global) ?? {};
  return {
    autonomy: f.autonomy === "confirm" || (!f.autonomy && !f.autoRun) ? "confirm" : "auto",
    liveWatch: !!f.liveWatch,
  };
}

/** A Claude Code profile = a named `CLAUDE_CONFIG_DIR` (its own logged-in account). */
/** One saved assistant conversation. The active session's content is the live
 *  `messages`/`actionState`; the rest sit in storage until switched to. */
export interface ChatSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  actionState: Record<string, ActionState>;
  /** The native `claude` CLI conversation this chat continues, once it has one.
   *  Every later turn resumes it and sends only what is new, so the orchestration
   *  rules and the earlier workspace digests are read from the CLI's own history
   *  (and its prompt cache) instead of being re-sent and re-billed each turn. */
  cliSessionId?: string | null;
  /** What that conversation was last told, keyed by project name, so the next
   *  turn can send only the digests that changed. */
  sentDigests?: Record<string, string>;
  /** The modes fingerprint the conversation was last told. Any change re-sends
   *  the full instructions (a mode's rules live there). */
  sentModes?: string;
  /** The project names it was last told. A change goes out as a one-line
   *  delta; it used to re-send the whole 10k-char instruction block. */
  sentProjects?: string[];
  /** Recalled memories already shown to it, so a resumed turn never repeats one. */
  sentMemory?: string[];
  /** Its context size on the last turn, in tokens (the CLI's last request).
   *  Past HANDOFF_TOKENS the next turn starts a fresh conversation. */
  cliContext?: number;
  /** What this chat picked on its status row; the rest follows Settings. */
  run?: ChatRun;
  /** The chat's own projects (Lane 4). Missing on rows older than the move. */
  projects?: SessionProjects;
  /** The tab the chat had in front, restored when it comes back. */
  activeTabId?: string | null;
  /** Reserved for the list's last-known status and counts. Nothing writes them
   *  in 4.1: the registry derives both live and publishes them to sessionStore,
   *  and storing them would mean a save on every status change. */
  status?: SessionStatus;
  counts?: SessionCounts;
}

/** What `rememberCliSession` records after a resumable turn. */
export type CliState = Pick<ChatSession, "cliSessionId" | "sentDigests" | "sentModes" | "sentProjects" | "sentMemory" | "cliContext">;

/** First real user line → a short title (skips internal live-watch breadcrumbs). */
export function chatTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user" && !m.content.startsWith("👁"));
  return first ? first.content.replace(/\s+/g, " ").slice(0, 40) : "New chat";
}

/** A message without its "queued" mark. Its id stays. */
export function read(x: ChatMessage): ChatMessage {
  return x.id ? { role: x.role, content: x.content, id: x.id } : { role: x.role, content: x.content };
}

/** The messages without their "queued" marks: the turn they were typed into
 *  has read them, or has ended. */
export function unqueued(m: ChatMessage[]): ChatMessage[] {
  return m.some((x) => x.queued) ? m.map((x) => (x.queued ? read(x) : x)) : m;
}

/** The messages a turn's answer goes after, given the asking chat's messages
 *  now (`cur`): those, which hold what the turn sent plus whatever was typed
 *  meanwhile, unless they no longer start with what it sent; then what it sent. */
export function landing(cur: ChatMessage[], sent: ChatMessage[]): ChatMessage[] {
  const at = sent.length - 1;
  return unqueued(cur[at] === sent[at] ? cur : sent);
}

/** Drop in-flight marks on the way to storage: a dispatch cannot survive a
 *  reload, so a persisted "running" would be a card frozen forever. */
export function settledActionState(s: Record<string, ActionState>): Record<string, ActionState> {
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v !== "running"));
}

/** The chats in the database rows. A corrupt row is skipped, not fatal (and
 *  kept: only parsed chats can be swept). So is one whose messages are there
 *  but not a list. One with no messages field, or no valid action states,
 *  reads as an empty chat, so the merge and the projects move never trip. */
export function parseChatRows(rows: { id: string; data: string }[]): ChatSession[] {
  const stored: ChatSession[] = [];
  for (const r of rows) {
    try {
      const s = JSON.parse(r.data) as ChatSession;
      if (!s || typeof s !== "object" || typeof s.id !== "string") continue;
      if (s.messages === undefined) s.messages = [];
      else if (!Array.isArray(s.messages)) continue;
      if (!s.actionState || typeof s.actionState !== "object" || Array.isArray(s.actionState)) s.actionState = {};
      stored.push(s);
    } catch {
      /* a corrupt row is skipped, not fatal */
    }
  }
  return stored;
}

/** `row` with the stored copy's projects and front tab when it has none of its
 *  own. An old local copy (written before chats owned projects) must not wipe
 *  them when its conversation wins. */
export function withStoredProjects(row: ChatSession, stored: ChatSession | undefined): ChatSession {
  return !row.projects && stored?.projects ? { ...row, projects: stored.projects, activeTabId: stored.activeTabId } : row;
}

/** Merge per id, keeping the longer conversation, newest first. `dead` are the
 *  ids of the empty chats dropped (the caller deletes their rows). */
export function mergeStoredChats(
  stored: ChatSession[],
  local: ChatSession[],
  hasDraft: (id: string) => boolean = () => false,
): { kept: ChatSession[]; dead: string[] } {
  const byId = new Map(stored.map((s) => [s.id, s]));
  for (const l of local) {
    const db = byId.get(l.id);
    // Skip the placeholder `loadSessions` mounts us with: it has no messages
    // and no row, and adopting it is what used to open a blank chat on every
    // launch. Its `updatedAt` is now, so it sorted first, became the active
    // chat, and got written back -- one dead "New chat" row per start.
    if (!db && !l.messages.length) continue;
    if (!db || l.messages.length > db.messages.length) byId.set(l.id, withStoredProjects(l, db));
  }
  const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  // Clear out the empty chats earlier versions left behind. An empty chat
  // holds nothing to lose, and leaving them means the chat list is mostly
  // "New chat". Keep one if that is all there is, so the list is never bare.
  // A chat that owns projects, open or closed, holds them and is never empty.
  // Nor is a new chat with only a typed draft: quitting must not lose it.
  const holds = (s: ChatSession) =>
    s.messages.length > 0 || !!s.projects?.open?.length || !!s.projects?.closed?.length || hasDraft(s.id);
  const empty = merged.filter((s) => !holds(s));
  const kept = merged.length > empty.length ? merged.filter(holds) : merged;
  return { kept, dead: merged.filter((s) => !kept.includes(s)).map((s) => s.id) };
}
