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
  /** Set when the item is a pull request in a manual-testing pass: the QA window
   *  then shows it as a tab with a checkbox per step. */
  pr?: QaPr;
}

/** The pull request behind a manual-testing QA tab. */
export interface QaPr {
  number: number;
  url?: string;
  /** The head commit merged into the testing branch, the one being tested. */
  sha: string;
  /** What happened when OctoShell tried to merge it on GitHub, if it did. */
  merge?: QaPrMerge;
  /** What Auto-QA found for each point, by index, once it ran on this head. */
  auto?: AutoQaPoint[];
}

/** Auto-QA's answer for one point. `proved`: OctoShell ran the check and it
 *  exited 0, so the box is ticked. `failed`: it ran and didn't. `eyes`: no
 *  script can prove it (how it looks, how it feels, or unclear), so it's left
 *  for a person. */
export interface AutoQaPoint {
  state: "proved" | "failed" | "eyes";
  /** The check OctoShell ran, with its exit code and the end of its output. */
  command?: string;
  code?: number | null;
  output?: string;
  /** Why a person has to look. */
  why?: string;
}

export interface QaPrMerge {
  state: "merging" | "merged" | "failed";
  error?: string;
}

/** The reviewer's decision for one item (notes kept even with no verdict yet). */
export interface QaResult {
  id: string;
  verdict: Verdict | null;
  notes: string;
  /** Screenshots dropped onto this item, as real file paths — what the agent
   *  opens when a decline or a note is dispatched back to it. */
  images?: string[];
  /** A pull request's tab: which of its steps are ticked, by index. */
  checked?: boolean[];
}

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
  /** qa → main: the reviewer finished or closed the window. */
  closed: "qa://closed",
  /** main → qa: a pull request's merge on GitHub started, landed or failed. */
  prMerge: "qa://pr-merge",
  /** main → qa: Auto-QA's findings for a pull request, and the boxes it ticked. */
  autoQa: "qa://auto-qa",
  /** main → qa: the lines above the items changed. */
  notices: "qa://notices",
} as const;

export interface QaLoadPayload {
  items: QaItem[];
  /** Verdicts and notes from an earlier pass, when reopening from QA history. */
  results?: QaResult[];
  /** Lines to show above the items, such as the PRs a manual-testing pass
   *  couldn't merge into its testing branch. */
  notices?: string[];
}
/** main → qa: an item's merge state changed. */
export interface QaPrMergePayload {
  id: string;
  merge: QaPrMerge;
}
/** main → qa: Auto-QA ran on an item. `checked` is the item's boxes after it. */
export interface QaAutoQaPayload {
  id: string;
  auto: AutoQaPoint[];
  checked: boolean[];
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
