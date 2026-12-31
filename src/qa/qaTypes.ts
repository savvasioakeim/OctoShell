// Shared types for QA Mode — the acceptance half of the orchestration loop.
// When the orchestrator finishes the tasks you dispatched, it can emit a
// ```octo-qa block describing what to check per feature; OctoShell opens a
// floating, always-on-top window that walks you through each one (approve /
// decline / skip + notes), starting the relevant server on demand. Declines (and
// notes) feed back as fresh dispatches to each feature's branch agent.
//
// NOTE: "QA Mode" is the human acceptance pass (this window). It is distinct from
// the automated *review agent* (src/review/*), which vets a coding agent's diff
// BEFORE QA is ever offered.

import type { CheckPoint } from "./checkPlan";

export type Verdict = "approve" | "decline";

/** Which server a start request / status refers to: the feature's own server
 *  (usually the frontend) or a backend it needs to function end-to-end. */
export type ServerRole = "frontend" | "backend";

/** A backend the feature needs to actually run (e.g. a FE feature needs its API).
 *  OctoShell starts it from the matching worktree if one exists, else the repo's
 *  base branch. */
export interface QaBackend {
  /** The backend repo/project name (e.g. "ridebly-be"). */
  project: string;
  /** Command that starts the backend dev server. */
  command: string;
  /** The backend's OWN branch, when it differs from the feature branch (a single
   *  ticket can span repos with different branch names). QA runs the backend from
   *  the worktree on THIS branch; without it, it matches the feature branch and
   *  falls back to the base (dev) checkout — which lacks the new API. */
  branch?: string;
}

/** One feature to QA, as produced by the orchestrator. */
export interface QaItem {
  /** Stable id (assigned on parse). */
  id: string;
  /** Short feature label, e.g. "Login rate-limit". */
  title: string;
  /** The repo/project name to re-dispatch a fix to (the branch's parent). */
  project?: string;
  /** The worktree branch this feature lives on. */
  branch?: string;
  /** Its server runs from the worktree on this branch instead, where it is merged
   *  with others. A fix still goes to its own branch. */
  runIn?: string;
  /** A stranger's code is in it, so no command is run for it by itself. */
  fork?: true;
  /** Shell command that starts this feature's dev server (run managed). */
  startCommand?: string;
  /** A backend the feature needs to run end-to-end (optional). */
  backend?: QaBackend;
  /** What the reviewer should verify, in prose. */
  whatToCheck: string;
  /** The checks as separate, ordered steps — one action and its expected result
   *  each. Preferred over `whatToCheck`: an array stays a list no matter how the
   *  model formats text, which prose never reliably does. */
  steps?: string[];
}

/** The reviewer's decision for one item (notes kept even with no verdict yet). */
export interface QaResult {
  id: string;
  verdict: Verdict | null;
  notes: string;
  /** Screenshots dropped onto this item, as real file paths — what the agent
   *  opens when a decline or a note is dispatched back to it. */
  images?: string[];
  /** The steps you ticked or unticked, by place. One you left alone is ticked when its
   *  check passed. */
  ticks?: (boolean | null)[];
}

/** What commands and an agent in a browser can tell about a QA (qaChecks.ts). */
export interface QaChecks {
  /** `ready`: written, and waiting for you to see and run them. */
  state: "writing" | "ready" | "running" | "trying" | "done" | "stopped";
  /** Why it stopped, or what it had to do without. */
  note?: string;
  /** By item, one for each of its steps. */
  items: Record<string, CheckPoint[]>;
  /** The folder each item's commands run in. */
  folders?: Record<string, string>;
  /** The dev server each item's commands ask. */
  urls?: Record<string, string>;
  /** The item that the agent tries now. */
  trying?: string;
  /** What the agent waits for from you. */
  asks?: { kind: "site" | "signIn"; what: string; why: string };
  /** The video of each item, once it was tried. */
  videos?: Record<string, string>;
  /** Errors and failed requests of the pages of each item. */
  problems?: Record<string, string[]>;
}

/** Whether a step is ticked. */
export const ticked = (r: QaResult | undefined, points: CheckPoint[] | undefined, i: number): boolean =>
  r?.ticks?.[i] ?? points?.[i]?.state === "passed";

// ---- cross-window event channel names (main ⇄ QA webview) ----
export const QA = {
  /** qa → main: window mounted, requests its items. */
  ready: "qa://ready",
  /** main → qa: the items to review. */
  load: "qa://load",
  /** qa → main: a per-item decision/notes changed. */
  result: "qa://result",
  /** qa → main: start this item's managed server. */
  startServer: "qa://start-server",
  /** main → qa: a server's url/status for an item. */
  server: "qa://server",
  /** main → qa: how its checks are. */
  checks: "qa://checks",
  /** qa → main: write them, run them, or stop. */
  check: "qa://check",
  /** qa → main: the reviewer finished or closed the window. */
  closed: "qa://closed",
} as const;

export interface QaLoadPayload {
  items: QaItem[];
  /** Verdicts and notes from an earlier pass, when reopening from QA history. */
  results?: QaResult[];
  checks?: QaChecks;
  /** Sign-ins for tests that fit, by name. */
  logins?: string[];
}
export type QaCheckAct = "write" | "run" | "stop" | "try" | "yes" | "no";
/** qa → main. `login`: whom to try it as. */
export interface QaCheckPayload {
  act: QaCheckAct;
  login?: string;
}
/** qa → main: start this item's server of the given role. */
export interface QaStartServerPayload {
  id: string;
  role: ServerRole;
}
export interface QaServerPayload {
  id: string;
  role: ServerRole;
  url?: string;
  status: "starting" | "running" | "error" | "warning";
  /** Human-readable detail — the error reason, or a warning (e.g. "no worktree for
   *  this branch — running from base (dev); the new API may be missing"). Shown so
   *  a failed/degraded start says WHY instead of silently doing the wrong thing. */
  message?: string;
}
