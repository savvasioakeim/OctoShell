/** How the orchestrator's chat reads: what started each turn, which live-watch
 *  pings fold into one row, and the questions its last reply left open. Pure
 *  functions over the saved messages, so an old chat reads the same way. */

import type { ChatMessage } from "./AiClient";
import { parseActions } from "./actions";
import { parseQa } from "../qa/parseQa";

/** The app's own continuation prompts start with this; a person never types it. */
export const isPing = (m: ChatMessage) => m.role === "user" && m.content.startsWith("👁");

/** The app's notes in the assistant's place (a hand-off, a QA summary, a stop). */
export const isAppNote = (m: ChatMessage) =>
  m.role === "assistant" && (m.content.includes("_(automated system note") || m.content.startsWith("⏹️ Stopped live watch"));

/** What started a turn, as its separator names it. */
export function turnTrigger(m: ChatMessage): string {
  if (!isPing(m)) return "you";
  if (m.content.startsWith("👁 (review agents)")) return "review agents";
  const name = /^👁 \(live watch\) The agent in "([^"]+)"/.exec(m.content)?.[1];
  return name ? `live watch · ${name}` : "live watch";
}

/** 14:32 today, "Sep 10, 14:32" on another day. */
export function clock(ts: number): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** A run of live-watch pings whose replies took no action: `start` is the first
 *  ping's index, `end` is one past the last reply, `count` the pings in it. */
export interface PingRun {
  start: number;
  end: number;
  count: number;
}

/** Runs of two or more consecutive pings answered with no actions block and no
 *  QA block. Those replies are "still waiting" notes, so they fold into one row.
 *  The newest exchange never folds: it is what you came to read. */
export function pingRuns(messages: ChatMessage[]): PingRun[] {
  // Exchanges: a user message (or ping) and the assistant messages after it.
  const quiet: { start: number; end: number }[] = [];
  const runs: PingRun[] = [];
  const close = () => {
    if (quiet.length >= 2) runs.push({ start: quiet[0].start, end: quiet[quiet.length - 1].end, count: quiet.length });
    quiet.length = 0;
  };
  let i = 0;
  while (i < messages.length) {
    if (messages[i].role !== "user") {
      close();
      i++;
      continue;
    }
    let end = i + 1;
    while (end < messages.length && messages[end].role === "assistant") end++;
    const replies = messages.slice(i + 1, end);
    const noAction =
      isPing(messages[i]) &&
      replies.length > 0 &&
      end < messages.length &&
      replies.every((r) => !isAppNote(r) && parseActions(r.content).actions.length === 0 && parseQa(r.content).items.length === 0);
    if (noAction) quiet.push({ start: i, end });
    else close();
    i = end;
  }
  close();
  return runs;
}

/** The numbered items under a reply's `## Waiting on you` heading. Null when the
 *  reply has no such section; empty when it says nothing is waiting. */
export function waitingOnYou(content: string): string[] | null {
  const prose = parseQa(parseActions(content).clean).clean;
  const lines = prose.split("\n");
  const at = lines.findIndex((l) => /^#{1,6}\s*waiting on you\s*:?\s*$/i.test(l.trim()));
  if (at < 0) return null;
  const items: string[] = [];
  let loose = "";
  for (const raw of lines.slice(at + 1)) {
    const line = raw.trim();
    if (/^#{1,6}\s/.test(line) || line.startsWith("```")) break;
    const item = /^(?:\d+[.)]|[-*])\s+(.*)$/.exec(line);
    if (item) items.push(item[1]);
    else if (line && items.length) items[items.length - 1] += ` ${line}`;
    else if (line) loose += `${loose ? " " : ""}${line}`;
  }
  if (items.length) return items;
  if (!loose || /^(nothing|none|no)\b/i.test(loose)) return [];
  return [loose];
}

/** One open question: the reply it came from and its number there. */
export interface OpenQuestion {
  msgIdx: number;
  n: number;
  text: string;
}

/** The questions still open: every item under a "Waiting on you" since you
 *  last wrote, oldest first. A live-watch ping is not you answering, and a ping
 *  reply that says nothing is waiting doesn't clear what an earlier reply
 *  asked. A question asked again in the same words is listed once, from its
 *  first asking. */
export function openQuestions(messages: ChatMessage[]): OpenQuestion[] {
  let from = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isPing(messages[i])) {
      from = i + 1;
      break;
    }
  }
  const out: OpenQuestion[] = [];
  const seen = new Set<string>();
  for (let i = from; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || isAppNote(m)) continue;
    (waitingOnYou(m.content) ?? []).forEach((text, n) => {
      const same = text.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim().toLowerCase();
      if (seen.has(same)) return;
      seen.add(same);
      out.push({ msgIdx: i, n, text });
    });
  }
  return out;
}
