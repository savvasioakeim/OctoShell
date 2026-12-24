// What the agents did while you were away, read from the feeds: no model call.
// Pure, so scripts/tests/away.test.mjs can run it.
import type { Block } from "../shell/ShellController";

/** How long the window is out of focus before coming back counts as a return. */
export const AWAY_MS = 15 * 60_000;

export interface AwayTurn {
  /** The id of the block it ended on. */
  id: string;
  how: "finished" | "failed" | "stopped";
  at: number;
  /** What the agent said in the end, or why it failed. */
  said: string;
}

export interface AwayTab {
  id: string;
  name: string;
  /** Oldest first. */
  turns: AwayTurn[];
  /** The tools that wait for your approval. */
  waiting: string[];
  running: boolean;
}

/** The first sentence of a reply as plain text, or "" when it has none. */
export function firstSentence(markdown: string, max = 200): string {
  const plain = markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .split("\n")
    .filter((l) => !/^\s*(#|\||[-*_]{3,}\s*$)/.test(l)) // headings, tables, rules
    .map((l) => l.replace(/^\s*(>|[-*+]|\d+\.)\s+/, ""))
    .join(" ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // It ends before a capital, so "e.g. this" does not end one.
  const one = /^.+?[.!?;…](?=\s+["'(«]?\p{Lu}|$)/u.exec(plain)?.[0] ?? plain;
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/** The turns of one feed that ended since then. */
export function turnsSince(blocks: Block[], since: number): AwayTurn[] {
  const out: AwayTurn[] = [];
  let reply = "";
  for (const b of blocks) {
    if (b.kind === "agentText") reply = b.role === "user" ? "" : b.text;
    if (b.turn && b.turn.at >= since)
      out.push({ id: b.id, how: b.turn.how, at: b.turn.at, said: firstSentence(reply.replace(/^⚠️\s*/, "")) });
  }
  return out;
}

/** One line per tab with news. Empty when nothing ended and nothing waits for
 *  you: an agent that is only still working is no reason for a card. */
export function awayTabs(
  tabs: { id: string; name: string; blocks: Block[]; running: boolean }[],
  since: number,
): AwayTab[] {
  const all = tabs.map((t) => ({
    id: t.id,
    name: t.name,
    turns: turnsSince(t.blocks, since),
    waiting: t.blocks.flatMap((b) => (b.kind === "agentApproval" && b.status === "pending" ? [b.toolName] : [])),
    running: t.running,
  }));
  if (!all.some((t) => t.turns.length || t.waiting.length)) return [];
  return all.filter((t) => t.turns.length || t.waiting.length || t.running);
}
