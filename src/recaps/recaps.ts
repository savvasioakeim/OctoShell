// "While you were away": when the window comes back into focus after a long
// time out of it, one card says what each tab did meanwhile. Turns finished,
// what waits on you, what failed and how long the agents worked come from the
// tabs' own records, with no model call. A tab that did real work also gets the
// CLI's one line `/recap`.

import { useSyncExternalStore } from "react";
import type { ShellController } from "../shell/ShellController";
import { settingsStore } from "../settings/settingsStore";
import { debugOverrides } from "../util/debugOverrides";

/** How long out of focus counts as away. */
const AWAY_MS = 15 * 60_000;
/** How long a turn runs before it gets a recap of its own. */
const TURN_MS = 5 * 60_000;

const recapAwayMs = () => debugOverrides.recapAwayMs ?? AWAY_MS;
export const recapTurnMs = () => debugOverrides.recapTurnMs ?? TURN_MS;

/** One finished agent turn, as the away card needs it. */
export interface TurnRecord {
  startedAt: number;
  finishedAt: number;
  /** Exited non-zero, or paused on a usage limit or a lost login. */
  failed: boolean;
  /** Why it stopped, one line, when it failed. */
  error?: string;
  /** What the turn's `STATUS:` line said, without the label. */
  status?: string;
  /** The first sentence of the turn's last reply. */
  sentence?: string;
  /** Tool calls the turn made. None means it only talked. */
  tools: number;
  /** The turn's own `/recap`, when it ran long enough to get one. */
  recap?: string;
}

const STATUS_LINE = /^[\s>*_`]*STATUS:[*_`]*\s*(.+)$/gim;

/** The last `STATUS:` line of a reply (WORK_RULES asks for one per turn). */
export function statusLine(text: string): string | undefined {
  let found: string | undefined;
  for (const m of text.matchAll(STATUS_LINE)) found = m[1];
  return found?.replace(/[*_`]+\s*$/, "").trim() || undefined;
}

/** What a `WAITING (on the deploy)` status waits on: "on the deploy", "" for
 *  a bare `WAITING`, undefined for any other status. */
export function waitingOn(status: string | undefined): string | undefined {
  const m = status?.match(/^waiting\b[\s:.-]*(.*)$/i);
  if (!m) return undefined;
  return m[1].replace(/^\((.*)\)\.?$/, "$1").trim();
}

/** Why a `BLOCKED (no access to the repo)` status is blocked: "" for a bare
 *  `BLOCKED`, undefined for any other status. */
export function blockedBy(status: string | undefined): string | undefined {
  const m = status?.match(/^blocked\b[\s:.-]*(.*)$/i);
  if (!m) return undefined;
  return m[1].replace(/^\((.*)\)\.?$/, "$1").trim();
}

/** The first sentence of a reply as plain text, leaving out its STATUS line. */
export function firstSentence(text: string, max = 160): string | undefined {
  let code = false;
  const plain = text
    .split("\n")
    // Code and headings hold no sentence.
    .filter((l) => {
      if (/^\s*```/.test(l)) code = !code;
      else if (!code) return !/^[\s>*_`]*STATUS:/i.test(l) && !/^\s*#/.test(l);
      return false;
    })
    .map((l) => l.replace(/^\s*(?:>|[-*+]|\d+\.)\s+/, ""))
    .join(" ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return undefined;
  // A sentence ends before a capital, so "e.g. this" doesn't end one.
  const sentence = /^.+?[.!?](?=\s+[A-Z"'(`]|$)/.exec(plain)?.[0] ?? plain;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/** One tab's line on the card. */
export interface AwayTab {
  id: string;
  name: string;
  /** Turns that finished while away, oldest first, failed ones included. */
  turns: TurnRecord[];
  /** What each pending question or approval asks. */
  waiting: string[];
  /** Agent time inside the away stretch, a turn still running included. */
  workedMs: number;
  /** A turn is still running. */
  running: boolean;
  /** Absent when the tab gets no recap, null while it is on its way. */
  recap?: string | null;
}

export interface AwayCard {
  since: number;
  back: number;
  tabs: AwayTab[];
}

interface RecapTab {
  id: string;
  name: string;
  controller: ShellController;
}

let tabsOf: () => RecapTab[] = () => [];
let awaySince: number | null = null;
let card: AwayCard | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useAwayCard(): AwayCard | null {
  return useSyncExternalStore(subscribe, () => card);
}

export function dismissAwayCard(): void {
  card = null;
  emit();
}

/** For the test bridge's `state`. */
export function awayState(): { awaySince: number | null; card: AwayCard | null; timing: { awayMs: number; turnMs: number } } {
  return { awaySince, card, timing: { awayMs: recapAwayMs(), turnMs: recapTurnMs() } };
}

/** The window lost focus. Only the first loss counts: a second blur while
 *  already away must not restart the clock. */
export function goneAway(at = Date.now()): void {
  if (awaySince === null) awaySince = at;
}

/** The window has focus again: show the card if it was away long enough and
 *  anything happened meanwhile. */
export function cameBack(at = Date.now()): void {
  const since = awaySince;
  awaySince = null;
  if (since === null || at - since < recapAwayMs()) return;
  if (!settingsStore.getSnapshot().notifications.recaps) return;
  const tabs = tabsOf().flatMap((t) => awayTab(t, since, at) ?? []);
  if (!tabs.length) return;
  card = { since, back: at, tabs };
  emit();
  for (const t of tabs) if (t.recap === null) void fillRecap(t.id, at);
}

function awayTab(t: RecapTab, since: number, at: number): AwayTab | null {
  const c = t.controller;
  const s = c.getSnapshot();
  const turns = c.getTurnLog().filter((r) => r.finishedAt >= since);
  const waiting = s.blocks.flatMap((b) => {
    if (b.kind !== "agentApproval" || b.status !== "pending") return [];
    const q = b.questions?.[0]?.question;
    return [q ? `Asks you: ${q}` : `Waits for your approval to run ${b.toolName}`];
  });
  // A recap the tab is fetching sets it busy too, but that is not work.
  const running = s.agentBusy && !c.recapping() && s.agentStartedAt !== null;
  if (!turns.length && !waiting.length && !running) return null;
  const workedMs =
    turns.reduce((n, r) => n + r.finishedAt - Math.max(r.startedAt, since), 0) +
    (running ? at - Math.max(s.agentStartedAt ?? at, since) : 0);
  // Real work: a finished turn that ran a tool. Only Claude has /recap, and a
  // tab still mid-turn has no conversation to recap yet.
  const last = turns[turns.length - 1];
  const worked = turns.some((r) => r.tools > 0) && !running && s.agentProvider === "claude";
  const tab: AwayTab = { id: t.id, name: t.name, turns, waiting, workedMs, running };
  // A long last turn already has its recap: reuse it rather than ask again.
  if (worked) tab.recap = last.recap ?? null;
  return tab;
}

async function fillRecap(id: string, back: number): Promise<void> {
  const tab = tabsOf().find((t) => t.id === id);
  const text = (tab ? await tab.controller.recap("away") : null)?.trim();
  // Dismissed, or replaced by a newer card, while the recap was on its way.
  if (!card || card.back !== back) return;
  card = { ...card, tabs: card.tabs.map((t) => (t.id === id ? { ...t, recap: text || undefined } : t)) };
  emit();
}

/** Watch the window's focus. `tabs` lists the project tabs to sum up. */
export function startAwayWatch(tabs: () => RecapTab[]): () => void {
  tabsOf = tabs;
  const onBlur = () => goneAway();
  const onFocus = () => cameBack();
  const onVisibility = () => {
    if (document.hidden) goneAway();
    else if (document.hasFocus()) cameBack();
  };
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
