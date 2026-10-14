// A folder's past Claude sessions (sessions.rs), and the feed rebuilt from one
// when it's reopened. Claude Code's own transcript is the source, the same one
// `/resume` reads, so a session started in a terminal can be reopened here too.

import { invoke } from "@tauri-apps/api/core";
import type { AgentProvider } from "../agents/providers";
import type { AgentToolBlock, Block } from "./ShellController";

export interface PastSession {
  id: string;
  /** The `--name` it last ran under. */
  name: string | null;
  /** Claude Code's own title for it. */
  title: string | null;
  firstPrompt: string | null;
  /** ms since the epoch. */
  modified: number;
}

export function listPastSessions(cwd: string, configDir: string | null): Promise<PastSession[]> {
  return invoke<PastSession[]>("claude_sessions", { cwd, configDir });
}

export function pastSessionLines(cwd: string, configDir: string | null, sessionId: string): Promise<string[]> {
  return invoke<string[]>("claude_session_history", { cwd, configDir, sessionId });
}

/** What a reopen checks hasn't moved while it waits. */
export interface ReopenGuard {
  /** Bumped by every turn start, even one that has ended again since. */
  turn: number;
  /** Bumped by a new session, a reopen, or a switch of account or provider. */
  status: number;
  session: string | null;
  cwd: string;
  configDir: string | null;
  provider: AgentProvider;
  busy: boolean;
  /** "Open in terminal" holds the session. */
  terminal: boolean;
  disposed: boolean;
}

/** True when the tab moved on since `before`, so a pick made then must not land. */
export function reopenStale(before: ReopenGuard, now: ReopenGuard): boolean {
  return (
    now.disposed ||
    now.busy ||
    now.terminal ||
    now.provider !== "claude" ||
    now.turn !== before.turn ||
    now.status !== before.status ||
    now.session !== before.session ||
    now.cwd !== before.cwd ||
    now.configDir !== before.configDir
  );
}

/** The tab's side of a reopen. */
export interface ReopenSteps {
  guard(): ReopenGuard;
  /** The picked session's transcript lines. */
  read(): Promise<string[]>;
  /** Close the live process, which is still on the old conversation. Never throws. */
  closeLive(): Promise<void>;
  failed(err: unknown): void;
  adopt(lines: string[]): void;
}

/** Read the transcript, close the live process, then switch, checking after
 *  each wait that the tab hasn't moved on. True when the pick landed. */
export async function reopenSession(steps: ReopenSteps): Promise<boolean> {
  const before = steps.guard();
  let lines: string[];
  try {
    lines = await steps.read();
  } catch (err) {
    if (!reopenStale(before, steps.guard())) steps.failed(err);
    return false;
  }
  if (reopenStale(before, steps.guard())) return false;
  await steps.closeLive();
  if (reopenStale(before, steps.guard())) return false;
  steps.adopt(lines);
  return true;
}

/** OctoShell's rules in front of a prompt (`<<GLOBAL RULES …>> … <</GLOBAL RULES>>`
 *  and the like, each followed by a blank line), which the person never typed. */
const PREAMBLE_BLOCK = /^<<[^/\n][^\n]*>>\n[\s\S]*?\n<<\/[^\n]*>>(?:\n\n|$)/;

export function stripPreamble(text: string): string {
  let t = text;
  for (let m = PREAMBLE_BLOCK.exec(t); m; m = PREAMBLE_BLOCK.exec(t)) t = t.slice(m[0].length);
  return t;
}

/** What the list shows for a session: its name, else Claude's title, else how
 *  it started. */
export function sessionLabel(s: PastSession): string {
  if (s.name) return s.name;
  if (s.title) return s.title;
  const first = stripPreamble(s.firstPrompt ?? "").trim().split("\n")[0] ?? "";
  return first.length > 60 ? `${first.slice(0, 59)}…` : first || "Untitled session";
}

/** A tool result can be a whole file; the feed only needs enough to recognise it. */
const MAX_RESULT = 4000;

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p: any) => (typeof p === "string" ? p : p?.type === "text" ? String(p.text ?? "") : ""))
    .join("");
}

/** Feed blocks for a past session's transcript lines (oldest first): what was
 *  typed, what the agent said, and each tool it ran with its result. Tools the
 *  live feed doesn't draw either (`hidden`) are left out. */
export function pastSessionBlocks(lines: string[], provider: AgentProvider, hidden: (tool: string) => boolean): Block[] {
  const blocks: Block[] = [];
  const tools = new Map<string, AgentToolBlock>();
  for (const line of lines) {
    let ev: any;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.isSidechain || ev?.isMeta || ev?.isCompactSummary) continue;
    const at = Date.parse(ev?.timestamp ?? "") || Date.now();
    const content = ev?.message?.content;
    if (ev?.type === "user") {
      if (Array.isArray(content)) {
        for (const c of content) {
          if (c?.type !== "tool_result") continue;
          const tool = tools.get(c.tool_use_id);
          if (!tool) continue;
          const text = contentText(c.content);
          tool.result = text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}…` : text;
          tool.isError = !!c.is_error;
          tool.status = c.is_error ? "error" : "success";
        }
      }
      const text = stripPreamble(Array.isArray(content) ? contentText(content.filter((c: any) => c?.type === "text")) : contentText(content)).trim();
      // An `origin` other than `human` is something the CLI fed in itself, such
      // as a task notification.
      const fed = ev.origin && ev.origin.kind !== "human";
      if (text && !fed && !text.startsWith("<command-") && !text.startsWith("<local-command")) {
        blocks.push({ id: crypto.randomUUID(), kind: "agentText", role: "user", text, startedAt: at });
      }
    } else if (ev?.type === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (c?.type === "text" && String(c.text ?? "").trim()) {
          blocks.push({ id: crypto.randomUUID(), kind: "agentText", role: "assistant", text: c.text, startedAt: at, provider });
        } else if (c?.type === "tool_use" && !hidden(c.name ?? "")) {
          const input =
            c.name === "Bash" && typeof c.input?.command === "string" ? c.input.command : JSON.stringify(c.input ?? {}, null, 2);
          // No result in the transcript means the session stopped mid-tool.
          const block: AgentToolBlock = {
            id: crypto.randomUUID(), kind: "agentTool", toolName: c.name ?? "tool", toolInput: input, status: "success", startedAt: at,
          };
          tools.set(c.id, block);
          blocks.push(block);
        }
      }
    }
  }
  return blocks;
}
