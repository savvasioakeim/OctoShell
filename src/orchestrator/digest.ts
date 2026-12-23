import type { ChatMessage } from "../ai/AiClient.ts";
import type { Block, ShellSnapshot } from "../shell/ShellController.ts";
import type { ReviewSnapshot } from "../review/ReviewAgentController.ts";
import type { JournalEntry } from "../tasks/taskJournal.ts";
import type { Autonomy } from "./chatState.ts";

/** Cap on one project's digest, so one chatty project can't dominate the budget. */
export const PROJECT_DIGEST_CAP = 3500;
/** The agent's last report, the part of a digest the orchestrator acts on. Big
 *  enough that a test summary isn't cut mid-list. */
export const REPORT_CAP = 2000;
/** Ceiling for a resumed turn's update: only what changed goes in it. */
export const DELTA_CHAR_CAP = 24000;
/** Chat messages carried into a fresh conversation, newest last. */
export const HANDOFF_MESSAGES = 8;
export const HANDOFF_MESSAGE_CAP = 2500;

/** The first line with something on it, for a notification body: headings,
 *  list bullets and bold markers stripped so a banner reads as a sentence. */
export function firstLine(text: string, n = 160): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^[#>\s*-]+/, "").replace(/\*\*/g, "").trim())
    .find((l) => l !== "" && !l.startsWith("```")) ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
}

export function truncate(s: string, n = 400): string {
  return s.length > n ? s.slice(0, n) + "\n…(truncated)…" : s;
}

/** A compact, model-readable digest of a project's recent activity.
 *
 *  What it leaves out is the point. The agent's tool calls (`🔧 Bash: grep …`)
 *  were 40% of everything the epic's orchestrator was sent and it never acted on
 *  one. A prompt the agent received is shown by its first line only: when the
 *  orchestrator wrote it, the full text is already in its own conversation.
 *  The last report is left out here because the caller shows it in full. */
export function summarizeBlocks(blocks: Block[], max = 5, skipId?: string): string {
  const kept = blocks.filter(
    (b) =>
      b.id !== skipId &&
      (b.kind === "command" || b.kind === "agentText" || (b.kind === "agentApproval" && b.status === "pending")),
  );
  const recent = kept.slice(-max).map((b) => {
    if (b.kind === "command") {
      return `$ ${b.command}  [${b.status}${b.exitCode ? ` ${b.exitCode}` : ""}]\n${truncate(b.outputText, 300)}`;
    }
    if (b.kind === "agentText") {
      if (b.role === "user") return `🧑 brief: ${firstLine(b.text, 140)}`;
      return `🤖 ${b.provider ?? "agent"}: ${truncate(b.text, 300)}`;
    }
    if (b.kind === "agentApproval") return `🛡 waiting for approval: ${b.toolName}: ${truncate(b.toolInput, 160)}`;
    return "";
  });
  return recent.join("\n");
}

/** The agent's last written reply in a project — its own report of what it just
 *  did (PR URLs, commit hashes, "done" claims) — plus WHEN it was produced. The
 *  timestamp lets the caller tell a fresh result from one left over from a
 *  PREVIOUS task (the report is "the last assistant message", which stays the old
 *  one until a freshly-dispatched turn writes its own). */
export function lastAgentReport(blocks: Block[], max = 1500): { id: string; text: string; at: number } | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "agentText" && b.role === "assistant") return { id: b.id, text: truncate(b.text, max), at: b.startedAt };
  }
  return null;
}

/** When the agent was last handed a prompt (user/orchestrator dispatch). If this
 *  is newer than {@link lastAgentReport}, the report predates the in-flight task
 *  and must NOT be read as that task's result. */
export function lastDispatchAt(blocks: Block[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "agentText" && b.role === "user") return b.startedAt;
  }
  return 0;
}

/** Compact relative age ("12s ago" / "3m ago" / "1h ago") for context labels. */
export function fmtAge(ts: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/** One open tab as the digest sees it: its id and name, the controller's
 *  snapshot, and its review agent's snapshot. */
export interface DigestTab {
  id: string;
  name: string;
  snap: ShellSnapshot | undefined;
  review: ReviewSnapshot;
}

/** One live digest per project worth the bytes: the ones the user actually
 *  touched this session (ran a command/agent in) plus the active tab. This
 *  began as a fix for Windows' ~32 KB argv limit (since removed — the context
 *  goes over stdin now), but it stands on its own merit: digesting all 15 open
 *  projects is mostly noise, and noise costs attention as well as tokens.
 *
 *  `o.now` is the clock for ages; `o.fmtResume` formats a usage-limit resume
 *  time (limits.ts imports Tauri, so the caller hands it in). */
export function projectDigests(
  tabs: DigestTab[],
  activeId: string,
  o?: { now?: number; fmtResume?: (until: number) => string },
): { name: string; text: string }[] {
  const fmtResume = o?.fmtResume ?? ((until: number) => String(until));
  const relevant = tabs.filter((p) => p.id === activeId || !!p.snap?.touched);
  // One section per FOLDER. Several tabs on one worktree each got their own
  // section, so the epic's 23 agents on 3 worktrees read as 22 projects. Now
  // the folder appears once, and the duplicate tabs are named as a problem.
  const byCwd = new Map<string, DigestTab[]>();
  for (const p of relevant) {
    const k = (p.snap?.cwd || `(home:${p.id})`).toLowerCase();
    byCwd.set(k, [...(byCwd.get(k) ?? []), p]);
  }
  return [...byCwd.values()].map((group) => {
    // The tab that matters: a running one, else the active one, else the first.
    const p = group.find((t) => t.snap?.agentBusy) ?? group.find((t) => t.id === activeId) ?? group[0];
    const snap = p.snap;
    const halt = snap?.agentHalt;
    const agentState = snap?.agentQueued
      ? "WAITING to start: the machine is busy or the parallel-agent limit is reached (Settings); it starts by itself, do not re-dispatch"
      : snap?.agentBusy
      ? "running"
      : halt?.kind === "limit"
        ? `PAUSED on a usage limit${halt.until ? `, OctoShell resumes it at ${fmtResume(halt.until)}` : ", resumes on an account switch"}; do not re-dispatch`
        : halt?.kind === "login"
          ? "PAUSED, its account is not logged in; tell the user, do not re-dispatch"
          : "idle";
    const status = `agent: ${agentState}, shell: ${snap?.busy ? "busy" : "idle"}`;
    const activeMark = group.some((t) => t.id === activeId) ? " (active)" : "";
    const dupes =
      group.length > 1
        ? `\n⚠️ ${group.length} tabs are open on this one folder (${group.map((t) => t.name).join(", ")}); only one agent should work here.`
        : "";
    // The agent's last written report in full — the authoritative outcome the
    // orchestrator must trust (PR URLs, hashes, done-claims) — but ONLY if it's
    // actually from the latest turn. Stamp it with its age and flag it when a
    // newer task was dispatched after it (then the report is from the PREVIOUS
    // task, not the running one) so the orchestrator never reads a stale report
    // as the current result and re-dispatches or "completes" wrongly.
    const report = snap?.blocks.length ? lastAgentReport(snap.blocks, REPORT_CAP) : null;
    const body = snap && snap.blocks.length ? summarizeBlocks(snap.blocks, 5, report?.id) : "(no activity yet)";
    let reportLine = "";
    if (report) {
      const stale = report.at < lastDispatchAt(snap!.blocks);
      const flag = stale
        ? snap?.agentBusy
          ? " ⚠️ STALE — agent is RUNNING a newer task; this is from BEFORE it, NOT the current result. Wait for the new report; don't treat the task as done."
          : " ⚠️ STALE — a newer task was dispatched after this report; it may not reflect the latest state."
        : snap?.agentBusy
          ? " (turn still in progress — may be partial)"
          : "";
      reportLine = `\n📋 agent's last report (${fmtAge(report.at, o?.now)})${flag}: ${report.text}`;
    }
    // The independent review agent's verdict — so the orchestrator TRUSTS it
    // instead of re-inspecting the diff itself (its report doesn't otherwise
    // reach here). PASS/BLOCKED gates whether QA should be offered.
    let reviewLine = "";
    const rev = p.review;
    if (rev.active) {
      const state = rev.busy
        ? "running…"
        : rev.verdict
          ? rev.verdict.blocking
            ? "❌ BLOCKED"
            : "✅ PASS"
          : "pending";
      reviewLine = `\n🔎 review agent: ${state}${rev.verdict?.summary ? ` — ${rev.verdict.summary}` : ""}`;
    }
    // The Done gate (Settings, Review): a done counts only once it passed.
    const gate = snap?.agentDoneGate;
    const gateLine = !gate
      ? ""
      : gate.state === "running"
        ? `\n🚦 Done gate: running ${gate.command || "the Tests command"}; the done doesn't count yet, wait for it.`
        : gate.state === "failed"
          ? `\n🚦 Done gate: ❌ FAILED (${gate.command}); the task is NOT done, its last report says why.`
          : `\n🚦 Done gate: ✅ passed (${gate.command}).`;
    const digest = `## ${p.name} — ${snap?.cwd || "(home)"} [${status}]${activeMark}${dupes}\n${body}${reportLine}${gateLine}${reviewLine}`;
    // Cap each project's digest so one chatty project can't dominate the budget.
    return { name: p.name, text: truncate(digest, PROJECT_DIGEST_CAP) };
  });
}

/** The modes whose change means the FULL instructions must be re-sent. `guideStamp`
 *  is the caller's `<guide date ISO>:<guide length>`. */
export interface Modes {
  autonomy: Autonomy;
  liveWatch: boolean;
  readonly: boolean;
  worktrees: boolean;
  review: boolean;
  tiers: boolean;
  preference: string;
  guideStamp: string;
}

/** Everything whose change means the FULL instructions must be re-sent to a
 *  resumed conversation: the modes, each of which has its own rule text. The
 *  project list is not in here: a new worktree goes out as a one-line delta. */
export function modesFingerprint(m: Modes): string {
  return [
    `auto=${m.autonomy}`,
    `watch=${m.liveWatch}`,
    `readonly=${m.readonly}`,
    `worktrees=${m.worktrees}`,
    `review=${m.review}`,
    `tiers=${m.tiers}`,
    // A new guide or preference is new rule text: re-send it.
    `pref=${m.preference}`,
    `guide=${m.guideStamp}`,
  ].join(";");
}

/** The context for a RESUMED turn: only the project digests that changed since
 *  the conversation last saw them (plus this turn's recalled memory). Unchanged
 *  projects are named so the model knows they were not forgotten. `memory` is the
 *  rendered memory section ("" for none), `accounts` the rendered accounts text
 *  (null when smart dispatch is off). */
export function buildUpdate(i: {
  digests: { name: string; text: string }[];
  names: string[];
  sent: Record<string, string>;
  sentProjects?: string[];
  memory: string;
  accounts: string | null;
}): string {
  const { digests: now, names, sent, sentProjects } = i;
  const changed = now.filter((d) => sent[d.name] !== d.text);
  const same = now.filter((d) => sent[d.name] === d.text).map((d) => d.name);
  const added = sentProjects ? names.filter((n) => !sentProjects.includes(n)) : [];
  const removed = sentProjects ? sentProjects.filter((n) => !names.includes(n)) : [];
  const projectsLine =
    added.length || removed.length
      ? `## Projects changed\n${added.length ? `Opened: ${added.join(", ")}. ` : ""}${removed.length ? `Closed: ${removed.join(", ")}. ` : ""}Available projects now: ${names.join(", ") || "(none)"}.`
      : "";
  const parts = [
    "# Workspace update (what changed since your previous turn — your earlier instructions and context still apply)",
    ...(projectsLine ? [projectsLine] : []),
    ...(i.memory ? [i.memory] : []),
    ...(i.accounts !== null ? [`## Accounts now (for new agents)\n${i.accounts}`] : []),
    changed.length
      ? `## Changed projects\n${changed.map((d) => d.text).join("\n\n")}`
      : "## Changed projects\n(none — every digested project is exactly as you last saw it)",
    ...(same.length ? [`Unchanged since last time: ${same.join(", ")}`] : []),
  ];
  const text = parts.join("\n\n");
  return text.length > DELTA_CHAR_CAP
    ? text.slice(0, DELTA_CHAR_CAP) + "\n\n…(update truncated to fit limit)…"
    : text;
}

/** The first message of a fresh orchestrator conversation that replaces an
 *  old one: the last few chat messages, each worktree's task journal tail, and
 *  the newest message. The live project state comes with the full context. */
export function handoffMessage(chat: ChatMessage[], journals: { name: string; entries: JournalEntry[] }[]): ChatMessage {
  const newest = chat[chat.length - 1];
  const recent = chat
    .slice(-HANDOFF_MESSAGES - 1, -1)
    .map((m) => `${m.role === "user" ? "User" : "You"}: ${truncate(m.content, HANDOFF_MESSAGE_CAP)}`)
    .join("\n\n");
  const journalText = journals
    .map((j) => {
      if (!j.entries.length) return "";
      const tail = j.entries.slice(-4).map((e) =>
        e.kind === "prompt"
          ? `- asked (${e.from ?? "user"}): ${firstLine(e.text, 160)}`
          : `- reported (${e.status ?? "in_progress"}): ${firstLine(e.text, 200)}`,
      );
      return `### ${j.name}\n${tail.join("\n")}`;
    })
    .filter(Boolean)
    .join("\n");
  const content = [
    "# Hand-off",
    `This continues an orchestration chat of ${chat.length} messages. Its earlier conversation was closed to keep each turn cheap, so you only have what is below. The live state of every project is in the workspace context above; trust it over anything remembered.`,
    ...(journalText ? [`## What each worktree's agent was asked and last reported\n${journalText}`] : []),
    `## The last messages before this one\n${recent || "(none)"}`,
    `## The user's newest message\n${newest.content}`,
  ].join("\n\n");
  return { role: "user", content };
}
