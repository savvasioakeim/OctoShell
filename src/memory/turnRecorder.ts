import type { MemoryInput } from "./memoryDb.ts";
import type { EngineTab } from "../orchestrator/OrchestratorSession.ts";
import { lastAgentReport } from "../orchestrator/digest.ts";
import { isWorktreeCwd, worktreeCtxOf, type WorktreeCtx } from "../orchestrator/resolve.ts";

// Workspace memory's recorders: every finished agent turn and every review
// verdict, stored once for the whole app. They used to run in the chat panel;
// with one engine per chat they would have recorded once per chat (H6). App
// starts this once. Pure: the memory store and the setting come in through
// `deps`, so node tests can load it.

export interface TurnRecorderDeps {
  /** Whether workspace memory is on (Settings). */
  on(): boolean;
  remember(m: MemoryInput): void;
  /** Settings' worktree root (H19). Empty, or absent, is the default. */
  worktreeRoot?(): string;
}

export interface TurnRecorder {
  /** The open tabs changed: listen to the new ones, let go of the gone ones. */
  tabsChanged(): void;
  stop(): void;
}

export function startTurnRecorder(tabs: () => EngineTab[], deps: TurnRecorderDeps): TurnRecorder {
  const subs = new Map<string, () => void>();
  let queued = false;
  let stopped = false;

  // Record every finished agent turn into workspace memory. Separate from live
  // watch on purpose: that only tracks agents the orchestrator dispatched, while
  // memory should capture ALL work — including tasks the user ran by hand, which
  // are exactly the ones nothing else in the app remembers.
  /** Whether `cwd` is a worktree, read against Settings' root and the tabs
   *  now. The ctx is built at most once per pass, and only when a turn or a
   *  verdict is about to be stored. */
  const worktreeTest = (list: EngineTab[]) => {
    let ctx: WorktreeCtx | null = null;
    return (cwd: string): boolean => {
      ctx ??= worktreeCtxOf(deps.worktreeRoot?.() ?? "", list.map((t) => ({ cwd: t.controller.getCwd(), worktree: t.worktree })));
      return isWorktreeCwd(cwd, ctx);
    };
  };
  const memBusyRef = { current: new Map<string, boolean>() };
  const memSeenRef = { current: new Set<string>() };
  const recordReports = () => {
    if (!deps.on()) return;
    const list = tabs();
    const isWorktree = worktreeTest(list);
    for (const p of list) {
      const snap = p.controller.getSnapshot();
      const busy = !!snap?.agentBusy;
      const prev = memBusyRef.current.get(p.id) ?? false;
      memBusyRef.current.set(p.id, busy);
      if (!(prev && !busy) || !snap) continue;
      const report = lastAgentReport(snap.blocks, 4000);
      if (!report) continue;
      // A turn that ends without producing a new report (cancelled, or a no-op)
      // must not re-store the previous one on every settle.
      const key = `${p.id}:${report.at}`;
      if (memSeenRef.current.has(key)) continue;
      memSeenRef.current.add(key);
      const cwd = snap.cwd || "";
      deps.remember({
        kind: "report",
        project: p.name,
        branch: isWorktree(cwd) ? p.name : null,
        cwd,
        text: report.text,
        createdAt: report.at,
      });
    }
  };

  // Record review verdicts. Kept separate from reports because a verdict is a
  // judgement about the work ("this was blocked because X"), which is what a
  // later "did we ever hit this problem?" question needs — and it's ranked higher.
  const memVerdictRef = { current: new Set<string>() };
  const recordVerdicts = () => {
    if (!deps.on()) return;
    const list = tabs();
    const isWorktree = worktreeTest(list);
    for (const p of list) {
      const rev = p.controller.review.getSnapshot();
      if (!rev.active || rev.busy || !rev.verdict) continue;
      const summary = rev.verdict.summary?.trim();
      if (!summary) continue;
      const key = `${p.id}:${rev.verdict.blocking ? "block" : "pass"}:${summary.slice(0, 80)}`;
      if (memVerdictRef.current.has(key)) continue;
      memVerdictRef.current.add(key);
      const cwd = p.controller.getCwd();
      deps.remember({
        kind: "review",
        project: p.name,
        branch: isWorktree(cwd) ? p.name : null,
        cwd,
        text: `Review ${rev.verdict.blocking ? "BLOCKED" : "PASSED"}: ${summary}`,
        meta: { blocking: rev.verdict.blocking },
      });
    }
  };

  // Both ran on every render of the panel, which a tab or review change caused.
  // Here: once per burst of changes, on a microtask.
  const queue = () => {
    if (queued || stopped) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (stopped) return;
      recordReports();
      recordVerdicts();
    });
  };

  const tabsChanged = () => {
    if (stopped) return;
    const list = tabs();
    const ids = new Set(list.map((t) => t.id));
    for (const [id, off] of subs) {
      if (ids.has(id)) continue;
      off();
      subs.delete(id);
    }
    for (const t of list) {
      if (subs.has(t.id)) continue;
      const offTab = t.controller.subscribe(queue);
      const offReview = t.controller.review.subscribe(queue);
      subs.set(t.id, () => {
        offTab();
        offReview();
      });
    }
    queue();
  };

  return {
    tabsChanged,
    stop() {
      stopped = true;
      for (const off of subs.values()) off();
      subs.clear();
    },
  };
}
