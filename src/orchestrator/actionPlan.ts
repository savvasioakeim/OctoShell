import type { OrchestratorAction } from "../ai/actions.ts";
import type { AgentHalt } from "../shell/ShellController.ts";
import { fmtAge } from "./digest.ts";
import { findAllTabs, findWorktreeTab, norm, resolveProject, type ResolvableTab, type WorktreeCtx } from "./resolve.ts";

/** An open tab as the planner sees it: what the resolvers need, plus the
 *  agent's pause and its last report (for the duplicate check). */
export interface PlanTab extends ResolvableTab {
  halt: AgentHalt | null;
  report: { text: string; at: number } | null;
}

export interface PlanCtx {
  tabs: PlanTab[];
  /** The session cost limit is hit: refuse new agent work. */
  overSpend: boolean;
  /** This window can branch a worktree (the host passed onCreateWorktree). */
  canCreateWorktree: boolean;
  /** This chat's briefs already sent, by `briefKey` (a chat's own view of
   *  the app's map, see `sentKey`). */
  sentBriefs: Pick<ReadonlyMap<string, { at: number; tabId: string }>, "get">;
  now: number;
  fmtResume: (until: number) => string;
  /** Where this chat's worktrees can be (Settings' root, H19). Without it only
   *  the old default `.octoshell/worktrees` counts. */
  worktree?: WorktreeCtx;
}

/** What to do about one orchestrator action. The caller carries it out. */
export type ActionPlan =
  | { kind: "fail"; reason: string }
  | { kind: "dispatch"; tabId: string; worktree: boolean }
  | { kind: "createWorktree"; sourceId: string; branch: string }
  | { kind: "review"; tabId: string }
  | { kind: "cancel"; tabIds: string[]; selectId: string };

/** An identical brief to the same target inside this window is refused unless
 *  the earlier one failed. The epic sent one brief four times around a limit. */
export const DUPLICATE_DISPATCH_MS = 30 * 60_000;

/** Identity of a dispatched brief, for the duplicate check. Empty for other kinds. */
export function briefKey(a: OrchestratorAction): string {
  return a.kind === "dispatch" ? `${norm(a.project)}|${norm(a.branch ?? "")}|${a.prompt.trim()}` : "";
}

/** Where chat `sessionId`'s brief `key` sits in the app's map of sent briefs.
 *  Per chat, so two chats with a project of the same name and the same brief
 *  can't overwrite each other's entry and let a duplicate through. */
export function sentKey(sessionId: string, key: string): string {
  return `${sessionId}\n${key}`;
}

const fail = (reason: string): ActionPlan => ({ kind: "fail", reason });

/** A paused agent resumes by itself (limit) or needs a person (login);
 *  sending it a new task would throw the paused one away. */
function haltReason(t: PlanTab, fmtResume: (until: number) => string): string | null {
  const h = t.halt;
  if (!h) return null;
  return h.kind === "login"
    ? `the agent in "${t.name}" is paused because its account is not logged in. Log in or switch the tab's account first.`
    : `the agent in "${t.name}" is paused on a usage limit${h.until ? ` and resumes by itself at ${fmtResume(h.until)}` : ""}. Switch its account to resume it now.`;
}

export function planAction(a: OrchestratorAction, ctx: PlanCtx): ActionPlan {
  // Spend brake: refuse NEW agent work once the session cost limit is hit
  // (cancels still go through).
  if (a.kind === "dispatch" && ctx.overSpend) {
    return fail("session cost limit reached — raise it in Settings, then retry.");
  }
  // Idempotency: the same brief to the same target again is refused while
  // the first one is running or has reported, unless that report was a
  // failure. A re-emitted plan (after a limit, a reload, a repeated reply)
  // then costs nothing instead of a second agent run.
  if (a.kind === "dispatch") {
    const prior = ctx.sentBriefs.get(briefKey(a));
    const priorTab = prior && ctx.now - prior.at < DUPLICATE_DISPATCH_MS ? ctx.tabs.find((t) => t.id === prior.tabId) : undefined;
    if (prior && priorTab) {
      const rep = priorTab.report;
      const failed = !priorTab.busy && !priorTab.halt && !!rep && rep.at >= prior.at && rep.text.startsWith("⚠️");
      if (!failed) {
        return fail(
          `this exact task went to "${priorTab.name}" ${fmtAge(prior.at, ctx.now)} and ${priorTab.busy ? "is still running" : priorTab.halt ? "is paused; it resumes by itself" : "has reported (see its report)"}. Send a different brief if more is needed.`,
        );
      }
    }
  }
  // Worktree dispatch: branch a fresh, isolated session off the named project
  // and run the agent THERE.
  if (a.kind === "dispatch" && a.branch) {
    // RE-DISPATCH FIRST: if a worktree for this repo+branch is already open, run
    // the task THERE. `git worktree add` fails once the worktree exists.
    const open = findWorktreeTab(ctx.tabs, a.project, a.branch, ctx.worktree);
    if (open) {
      const why = haltReason(open, ctx.fmtResume);
      if (why) return fail(why);
      return { kind: "dispatch", tabId: open.id, worktree: true };
    }
    const src = resolveProject(ctx.tabs, a.project, "idle");
    if (!src) return fail(`no open project matches "${a.project}" — open the repo, then retry.`);
    if (!ctx.canCreateWorktree) return fail("worktree creation is unavailable in this window.");
    return { kind: "createWorktree", sourceId: src.id, branch: a.branch };
  }
  // cancel/review may carry a branch to pin down WHICH worktree they mean.
  // With a branch the match is exact; without one, fall back to name resolution.
  const byBranch = a.kind !== "dispatch" && a.branch ? findWorktreeTab(ctx.tabs, a.project, a.branch, ctx.worktree) : undefined;
  if (a.kind !== "dispatch" && a.branch && !byBranch) {
    return fail(`no open worktree for "${a.project}" on branch "${a.branch}" — open it, then retry.`);
  }
  const p = byBranch ?? resolveProject(ctx.tabs, a.project, a.kind === "cancel" ? "running" : "idle");
  if (!p) return fail(`no open project matches "${a.project}" — open it, then retry.`);
  if (a.kind === "dispatch") {
    const why = haltReason(p, ctx.fmtResume);
    if (why) return fail(why);
    return { kind: "dispatch", tabId: p.id, worktree: false };
  }
  if (a.kind === "review") return { kind: "review", tabId: p.id };
  // Stop every agent the action names. Cancelling is idempotent, and a partial
  // stop is the worse failure: it reads as "cancelled" while the work keeps running.
  const targets = findAllTabs(ctx.tabs, a.project, a.branch, ctx.worktree);
  return { kind: "cancel", tabIds: (targets.length ? targets : [p]).map((t) => t.id), selectId: p.id };
}
