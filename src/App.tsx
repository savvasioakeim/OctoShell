import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { forgetSession, ShellController } from "./shell/ShellController";
import { sandboxLoginCommandFor } from "./agents/providers";
import { useShell } from "./shell/useShell";
import { Feed, pendingMountCount, setMountBudget } from "./blocks/Feed";
import { ReviewPanel, ReviewSwitch, useReview, type CenterView } from "./review/ReviewView";
import { InputBar } from "./blocks/InputBar";
import { AiSidebar } from "./ai/AiSidebar";
import { sessionRegistry, turnRecorderDeps } from "./orchestrator/engineDeps";
import { startTurnRecorder, type TurnRecorder } from "./memory/turnRecorder";
import { TraceProgress } from "./blocks/TraceProgress";
import { ProjectSidebar } from "./projects/ProjectSidebar";
import { Titlebar } from "./chrome/Titlebar";
import { serviceStore } from "./services/serviceStore";
import { taskJournal } from "./tasks/taskJournal";
import { SettingsPage } from "./settings/SettingsPage";
import { UpdatePrompt } from "./updates/UpdatePrompt";
import { ConfirmRemove } from "./ui/ConfirmRemove";
import { StrategyPanel } from "./strategy/StrategyPanel";
import { startMobileBridge } from "./mobile/mobileBridge";
import { modStore } from "./mods/modStore";
import { normPath, parseMergedWorktrees, pollCommand } from "./projects/worktreePrs";
import { dedupeSaved, findByCwd, findByPath, insertWorktreeTab, parseUnopened, removeTab, samePath, toSaved } from "./projects/tabList";
import type { SavedProject, WorktreeRef } from "./projects/tabList";
import {
  addClosed,
  allTabIds,
  closedRows,
  closeGroup,
  dropFromClosed,
  findClosedByPath,
  loadClosed,
  saveClosed,
  takeClosed,
} from "./projects/closedProjects";
import type { ClosedProject, ClosedRow } from "./projects/closedProjects";
import {
  accountKind,
  accountKindFor,
  settingsStore,
  useSettings,
  type ColumnId,
} from "./settings/settingsStore";
import { KEY, loadJSON, saveJSON } from "./util/persist";
import { primeNotifications, routeNotificationClicks, setVisibleTab } from "./notifications/notify";
import { applyTheme } from "./util/theme";
import { setHighlightTheme } from "./util/highlight";
import { OnboardingOverlay } from "./onboarding/OnboardingOverlay";
import { AwayCard } from "./recaps/AwayCard";
import { startAwayWatch } from "./recaps/recaps";
import { hasModKey, platform } from "./platform/platform";
import {
  copyDependencyDirsScript,
  copyEnvFilesScript,
  createWorktreeScript,
  currentBranchScript,
  gitProbeScript,
  listWorktreesScript,
  removeBuildDirsScript,
  removeWorktreeScript,
} from "./platform/shellScripts";
import { capture, captureOut, type Captured } from "./util/capture";
import { autoVacuumSoon } from "./util/db";
import { debugOverrides } from "./util/debugOverrides";
import { buildTestingBranch, openManualTesting, testingBranchFor } from "./qa/manualTesting";
import { runAutoQa } from "./qa/autoQa";

interface Tab {
  id: string;
  name: string;
  cwd: string;
  controller: ShellController;
  /** Set when this project is an isolated git worktree: which repo to clean up
   *  on close, and which project it was branched from (for nested display). */
  worktree?: { repoRoot: string; parentId: string };
}

export type { WorktreeRef };

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

export interface GitStat {
  branch: string;
  added: number;
  removed: number;
}

export interface Group {
  id: string;
  name: string;
  color: string;
}

interface GroupsState {
  groups: Group[];
  assign: Record<string, string>; // projectId → groupId
}

export const GROUP_COLORS = ["#82AAFF", "#C792EA", "#4ade80", "#f78c6c", "#f07178", "#7fdbca", "#ffcb6b", "#ff5370"];

function parseGitStat(out: string): GitStat | null {
  const [branch, stat = ""] = out.trim().split("|");
  if (!branch) return null;
  const add = /(\d+) insertion/.exec(stat)?.[1];
  const del = /(\d+) deletion/.exec(stat)?.[1];
  return { branch: branch.trim(), added: add ? Number(add) : 0, removed: del ? Number(del) : 0 };
}

/**
 * Poll git branch + diff stat, but ONLY for the projects you're actually using —
 * the active one plus any you've "touched" (ran a command/agent in) this session.
 * With 15 work projects open but 1-2 in use, polling all of them spawned a `git
 * status` (a script shell) per repo every cycle for no reason. Untouched projects are
 * skipped; switching to one probes it once so its badge is fresh.
 */
function useGitStats(tabs: Tab[], activeId: string): Map<string, GitStat> {
  const [stats, setStats] = useState<Map<string, GitStat>>(new Map());
  const key = tabs.map((t) => `${t.id}:${t.cwd}`).join(",");
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(activeId);
  activeRef.current = activeId;

  // Probe a specific set of tabs and MERGE results, so projects we skip keep
  // their existing badge instead of being wiped.
  const probe = useCallback(async (which: Tab[]) => {
    const updates = await Promise.all(
      which.map(async (t): Promise<[string, GitStat | null]> => {
        if (!t.cwd) return [t.id, null];
        try {
          const out = await captureOut(t.cwd, gitProbeScript());
          return [t.id, parseGitStat(out)];
        } catch {
          return [t.id, null];
        }
      }),
    );
    setStats((prev) => {
      const next = new Map(prev);
      for (const [id, stat] of updates) {
        if (stat) next.set(id, stat);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  // 60s poll of only the relevant projects, and only while the window is visible.
  useEffect(() => {
    let alive = true;
    const relevant = () =>
      tabsRef.current.filter(
        (t) => t.id === activeRef.current || t.controller.getSnapshot().touched,
      );
    const tick = () => { if (!document.hidden && alive) void probe(relevant()); };
    tick();
    const iv = setInterval(tick, 60_000);
    return () => { alive = false; clearInterval(iv); };
  }, [key, probe]);

  // Switching to a project probes just that one, so its badge updates on demand.
  useEffect(() => {
    const t = tabs.find((x) => x.id === activeId);
    if (t) void probe([t]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, probe]);

  return stats;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** A draggable vertical divider that resizes the panel beside it. */
/** The two resizable panels' widths in px. The work panel has none: it takes
 *  whatever is left, which is why it is the one that should be widest. */
interface PanelWidths {
  projects: number;
  orchestrator: number;
}

const DEFAULT_WIDTHS: PanelWidths = { projects: 216, orchestrator: 344 };

/** Drag bounds per panel: narrow enough to get out of the way, and wide enough
 *  that a sidebar can become the main panel. The upper bounds are generous on
 *  purpose: the work panel takes whatever is left, so a sidebar's maximum is
 *  what decides how small the work panel can be made, and its feed is often
 *  the one part the user wants out of the way. CENTER_MIN below is the real
 *  floor and keeps the work panel from vanishing on a narrow window. */
const WIDTH_BOUNDS: Record<keyof PanelWidths, [number, number]> = {
  projects: [160, 720],
  orchestrator: [232, 1200],
};

/** The gap a ResizeHandle occupies (w-2), and the workspace's own padding (p-2).
 *  Both are needed to place the Strategy overlay against a column edge. */
const HANDLE_PX = 8;
const EDGE_PX = 8;

function ResizeHandle({ onDrag, onReset }: { onDrag: (dx: number) => void; onReset: () => void }) {
  // Pointer capture (not document mouse listeners): the move/up events are bound
  // to the handle element and captured to it, so an alt-tab or a mouse-up outside
  // the window still delivers `lostpointercapture`/`pointerup` → we always clean
  // up. The old document-listener version leaked on a missed mouseup, leaving a
  // global mousemove handler that re-rendered the whole app on every cursor move.
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    let lastX = e.clientX;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - lastX;
      lastX = ev.clientX;
      onDrag(dx);
    };
    const end = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
      el.removeEventListener("lostpointercapture", end);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("lostpointercapture", end);
  };
  return (
    <div
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      style={{ cursor: "col-resize" }}
      title="Drag to resize · double-click to reset"
      className="group flex w-2 shrink-0 items-center justify-center"
    >
      <span className="h-10 w-0.5 rounded-full bg-edge transition-colors group-hover:bg-accent" />
    </div>
  );
}

export function App({ initial }: { initial: ShellController }) {
  const [tabs, setTabs] = useState<Tab[]>([
    { id: initial.sessionId, name: "home", cwd: "", controller: initial },
  ]);
  const [activeId, setActiveId] = useState(initial.sessionId);
  const [hydrated, setHydrated] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // When opening Settings from a deep link (e.g. right-click → Project scripts),
  // which tab to land on and which project row to scroll to / highlight.
  const [settingsInit, setSettingsInit] = useState<{ tab: string; focusCwd?: string } | null>(null);
  const [strategyOpen, setStrategyOpen] = useState(false);
  // Startup preload: once projects are restored we eagerly mount every block of
  // every project (desktop app — it's all local), behind a loading overlay, so
  // switching/scrolling afterwards has zero lag. `preloading` drives both the
  // overlay and the `eager` flag on every panel.
  // Preload disabled: eager-mounting every project's blocks built a huge
  // always-laid-out DOM whose reflows froze the UI. We keep a small DOM instead
  // (each panel virtualizes its feed). Left wired but off in case we revisit it.
  const [preloading, setPreloading] = useState(false);
  const [preloadProgress, setPreloadProgress] = useState(0);
  const [onboarding, setOnboarding] = useState(() => !loadJSON<boolean>(KEY.onboardingDone, false));
  // User-resizable panel widths (px), persisted across restarts. Keyed by PANEL
  // rather than by side, because either sidebar can now be on either side (see
  // the column order below) and a width belongs to the panel, not to the place
  // it happens to sit. The older {left,right} shape is read once and carried
  // over so an existing workspace keeps the widths it was dragged to.
  // The projects default fits its three tabs at the 17px root font; it can still
  // be dragged down to 160, where the labels truncate.
  const [layout, setLayout] = useState<PanelWidths>(() => {
    const saved = loadJSON<Partial<PanelWidths & { left: number; right: number }>>(KEY.layout, {});
    return {
      projects: saved.projects ?? saved.left ?? DEFAULT_WIDTHS.projects,
      orchestrator: saved.orchestrator ?? saved.right ?? DEFAULT_WIDTHS.orchestrator,
    };
  });

  useEffect(() => { saveJSON(KEY.layout, layout); }, [layout]);

  // Ask for notification permission while the window is in front. macOS shows
  // that sheet on the app that asks and only once; asking later, from inside a
  // "you have tabbed away" notification path, means asking from the background,
  // which is how the mac build ended up never notifying at all.
  useEffect(() => { primeNotifications(); }, []);

  // First run with Codex support: add the Codex accounts this machine already
  // has (~/.codex-a, ~/.codex-b, …) to Settings → Accounts, once.
  useEffect(() => { void settingsStore.seedCodexAccounts(platform().home); }, []);

  // Keep all three columns shrinking together: when the window gets too narrow
  // for the saved side widths + a usable center, scale the side columns down
  // proportionally (display only — the saved layout is untouched, so widening the
  // window restores them).
  const [winW, setWinW] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // The column order is a user setting; the widths above are per panel, so the
  // two compose without either knowing about the other.
  const columns = useSettings().appearance.columns;

  const eff = useMemo<PanelWidths>(() => {
    // The work panel keeps a readable column of text and nothing more; below
    // this the sides start giving way instead. It is deliberately small so a
    // user who wants the feed narrow can drag the sides over it.
    const CENTER_MIN = 180;
    const CHROME = 40; // outer p-2 padding + the two resize handles
    const avail = winW - CHROME;
    let l = layout.projects;
    let r = layout.orchestrator;
    const over = l + r + CENTER_MIN - avail;
    if (over > 0) {
      const side = l + r;
      l = Math.max(150, l - (over * l) / side);
      r = Math.max(220, r - (over * r) / side);
    }
    return { projects: Math.round(l), orchestrator: Math.round(r) };
  }, [winW, layout.projects, layout.orchestrator]);

  // Drive the preload: turbo the mount budget while the overlay covers the UI,
  // watch the scheduler's queue drain, then reveal the app. A frame cap is a
  // safety net so we never get stuck on the overlay (e.g. nothing to preload).
  useEffect(() => {
    if (!hydrated || !preloading) return;
    setMountBudget(16);
    let peak = 0;
    let frames = 0;
    let raf = 0;
    const tick = () => {
      frames += 1;
      const pending = pendingMountCount();
      peak = Math.max(peak, pending);
      setPreloadProgress(peak > 0 ? Math.min(1, 1 - pending / peak) : 0);
      const drained = peak > 0 && pending === 0;
      const nothingToDo = peak === 0 && frames > 24; // ~0.4s with no work queued
      const timedOut = frames > 1800; // ~30s hard cap, never trap the user
      if (drained || nothingToDo || timedOut) {
        setMountBudget(0); // back to interactive default
        setPreloadProgress(1);
        setPreloading(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [hydrated, preloading]);

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  // Notifications ask which tab is showing (a background tab is out of view
  // even in a focused window), and a clicked banner opens the tab it is about,
  // unless that tab has been closed since.
  useEffect(() => { setVisibleTab(active.id); }, [active.id]);
  useEffect(
    () => routeNotificationClicks((id) => { if (tabsRef.current.some((t) => t.id === id)) setActiveId(id); }),
    [],
  );
  // Everything except the scratch session that exists before any project is
  // opened. It points at the home folder and leads nowhere, so it is not a
  // project and is never shown as one.
  const projects = tabs.filter((t) => t.id !== initial.sessionId);
  // Land on a real project as soon as there is one, so the scratch session is
  // never what the user is looking at.
  useEffect(() => {
    if (projects.length && activeId === initial.sessionId) setActiveId(projects[0].id);
  }, [projects, activeId, initial.sessionId]);

  // Keep each controller's display name in sync (used in agent notifications).
  useEffect(() => {
    tabs.forEach((t) => { t.controller.displayName = t.name; });
  }, [tabs]);

  const gitStats = useGitStats(tabs, activeId);

  // ...and its branch, from the same poll the sidebar badges use, so a banner
  // can say WHICH worktree wants something.
  useEffect(() => {
    tabs.forEach((t) => t.controller.setBranch(gitStats.get(t.id)?.branch ?? ""));
  }, [tabs, gitStats]);

  // Project groups (workspace-global), persisted.
  const [groupsState, setGroupsState] = useState<GroupsState>(() =>
    loadJSON<GroupsState>(KEY.groups, { groups: [], assign: {} }),
  );
  useEffect(() => { saveJSON(KEY.groups, groupsState); }, [groupsState]);

  const createGroup = (name: string): string => {
    const id = crypto.randomUUID();
    setGroupsState((s) => ({
      ...s,
      groups: [...s.groups, { id, name: name.trim() || "Group", color: GROUP_COLORS[s.groups.length % GROUP_COLORS.length] }],
    }));
    return id;
  };
  const assignGroup = (projectId: string, groupId: string | null) =>
    setGroupsState((s) => {
      const assign = { ...s.assign };
      if (groupId) assign[projectId] = groupId;
      else delete assign[projectId];
      return { ...s, assign };
    });

  const setGroupColor = (groupId: string, color: string) =>
    setGroupsState((s) => ({ ...s, groups: s.groups.map((g) => (g.id === groupId ? { ...g, color } : g)) }));
  const renameGroup = (groupId: string, name: string) =>
    setGroupsState((s) => ({
      ...s,
      groups: s.groups.map((g) => (g.id === groupId ? { ...g, name: name.trim() || g.name } : g)),
    }));
  const deleteGroup = (groupId: string) =>
    setGroupsState((s) => {
      const assign = { ...s.assign };
      for (const k of Object.keys(assign)) if (assign[k] === groupId) delete assign[k];
      return { groups: s.groups.filter((g) => g.id !== groupId), assign };
    });
  const reorderGroup = (dragId: string, targetId: string, pos: "before" | "after") => {
    if (dragId === targetId) return;
    setGroupsState((s) => {
      const from = s.groups.findIndex((g) => g.id === dragId);
      if (from < 0) return s;
      const arr = [...s.groups];
      const [moved] = arr.splice(from, 1);
      let to = arr.findIndex((g) => g.id === targetId);
      if (to < 0) return s;
      if (pos === "after") to += 1;
      arr.splice(to, 0, moved);
      return { ...s, groups: arr };
    });
  };

  // Drag-to-reorder a project relative to another (order persists via the
  // projects effect, which saves in `tabs` order).
  const reorderProject = (dragId: string, targetId: string, pos: "before" | "after") => {
    if (dragId === targetId) return;
    setTabs((prev) => {
      const from = prev.findIndex((t) => t.id === dragId);
      if (from < 0) return prev;
      const arr = [...prev];
      const [moved] = arr.splice(from, 1);
      let to = arr.findIndex((t) => t.id === targetId);
      if (to < 0) return prev;
      if (pos === "after") to += 1;
      arr.splice(to, 0, moved);
      return arr;
    });
  };

  // Restore previously-open projects ONCE. The ref guard is essential: React
  // Fast Refresh (HMR) re-runs effects while preserving state, so without it
  // every code edit would re-append the saved projects → duplicate tabs (each
  // spawning its own PTY + WebGL context). Dedup by folder too, and never add a
  // cwd that's already open — belt and suspenders against duplicates.
  const didRestore = useRef(false);
  useEffect(() => {
    if (didRestore.current) return;
    didRestore.current = true;
    const saved = loadJSON<SavedProject[]>(KEY.projects, []);
    const unique = dedupeSaved(saved);
    let cancelled = false;
    (async () => {
      const restored: Tab[] = [];
      for (const p of unique) {
        const controller = new ShellController(p.id);
        await controller.init(p.cwd);
        restored.push({ id: p.id, name: p.name, cwd: p.cwd, controller, worktree: p.worktree });
      }
      if (!cancelled && restored.length) {
        setTabs((t) => {
          const have = new Set(t.map((x) => x.cwd));
          return [...t, ...restored.filter((r) => !have.has(r.cwd))];
        });
      }
      if (!cancelled) setHydrated(true);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist the project list (everything except the always-present home tab),
  // deduped by folder so the stored list can never grow unbounded.
  useEffect(() => {
    if (!hydrated) return;
    const saved: SavedProject[] = toSaved(tabs, initial.sessionId);
    saveJSON(KEY.projects, saved);
  }, [tabs, hydrated, initial.sessionId]);

  // Projects that were closed, not removed: their tabs keep their ids, so a
  // reopen brings back the history and the agent session stored under them.
  const [closed, setClosed] = useState<ClosedProject[]>(() => loadClosed());
  const closedRef = useRef(closed);
  useEffect(() => { saveClosed(closed); }, [closed]);
  /** Tab ids whose folder was gone at the last reopen (S21). Not stored: the
   *  folder may come back. */
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  /** The same set, current at once, for code that awaited a reopen. */
  const missingRef = useRef<ReadonlySet<string>>(missing);
  const markMissing = (ids: string[], gone: Set<string>) => {
    const next = new Set(missingRef.current);
    for (const id of ids) {
      if (gone.has(id)) next.add(id);
      else next.delete(id);
    }
    missingRef.current = next;
    setMissing(next);
  };

  /** Set the closed list, and forget the tabs that left it for good (C18).
   *  The ref moves at once, so a second call in the same tick sees the change. */
  const commitClosed = (list: ClosedProject[], dropped: string[] = []) => {
    closedRef.current = list;
    setClosed(list);
    const openIds = new Set(tabsRef.current.map((t) => t.id));
    for (const id of dropped) if (!openIds.has(id)) forgetSession(id);
  };

  /** A closed tab back under its old id; `init` reads its history and agent
   *  session by that id. A tab that fails to start is torn down again. */
  const reviveTab = async (saved: SavedProject): Promise<Tab> => {
    const controller = new ShellController(saved.id);
    try {
      await controller.init(saved.cwd);
      await controller.historyLoaded();
    } catch (e) {
      controller.dispose({ save: false });
      throw e;
    }
    return { id: saved.id, name: saved.name, cwd: saved.cwd, controller, worktree: saved.worktree };
  };
  const addRevived = (revived: Tab[]) =>
    setTabs((prev) =>
      revived.reduce(
        (acc, tab) => (acc.some((t) => t.id === tab.id) ? acc : tab.worktree ? insertWorktreeTab(acc, tab) : [...acc, tab]),
        prev,
      ),
    );

  /** Start `saved` (an entry's root first), add the tabs that came up, and put
   *  the ones that didn't back on the Closed list, so their history stays
   *  reachable. A failed root goes back with the failed worktrees under it; a
   *  failed worktree of a root that came up goes back on its own. Never rejects. */
  const reviveAll = async (saved: SavedProject[], closedAt: number): Promise<Tab[]> => {
    const results = await Promise.allSettled(saved.map(reviveTab));
    const up: Tab[] = [];
    const failed: SavedProject[] = [];
    results.forEach((r, i) => {
      if (r.status === "fulfilled") up.push(r.value);
      else {
        console.warn(`reopen of ${saved[i].cwd} failed`, r.reason);
        failed.push(saved[i]);
      }
    });
    if (failed.length) {
      const back: ClosedProject[] =
        failed[0] === saved[0]
          ? [{ root: saved[0], worktrees: failed.slice(1), closedAt }]
          : failed.map((w) => ({ root: w, worktrees: [], closedAt }));
      commitClosed([...closedRef.current, ...back].sort((a, b) => b.closedAt - a.closedAt));
    }
    addRevived(up);
    return up;
  };

  /** Reopens in flight, by tab id, so a second open of the same folder waits
   *  for the first instead of making another tab. */
  const reopeningRef = useRef<Map<string, { cwd: string; run: Promise<Tab | null> }>>(new Map());
  const trackReopen = (id: string, cwd: string, run: Promise<Tab | null>) => {
    reopeningRef.current.set(id, { cwd, run });
    void run.finally(() => {
      if (reopeningRef.current.get(id)?.run === run) reopeningRef.current.delete(id);
    });
  };
  const trackRevive = (saved: SavedProject[], run: Promise<Tab[]>) => {
    for (const s of saved) trackReopen(s.id, s.cwd, run.then((up) => up.find((t) => t.id === s.id) ?? null));
  };
  const reopeningAt = (cwd: string) =>
    [...reopeningRef.current.values()].find((r) => samePath(r.cwd, cwd))?.run;

  /** Reopen a Closed entry: the repo and its worktrees, each under its old id.
   *  A folder that's gone stays listed and is marked missing; a missing repo
   *  reopens nothing. `vouched` is a tab whose folder the caller just had in
   *  hand (picked or listed by git), so it skips the check. */
  const reopenClosed = (rootId: string, vouched?: string): Promise<Tab | null> => {
    const inFlight = reopeningRef.current.get(rootId);
    if (inFlight) return inFlight.run;
    const found = closedRef.current.find((e) => e.root.id === rootId);
    if (!found) return Promise.resolve(null);
    const run = reopenClosedOnce(found, vouched);
    trackReopen(rootId, found.root.cwd, run);
    return run;
  };
  const reopenClosedOnce = async (found: ClosedProject, vouched?: string): Promise<Tab | null> => {
    const rootId = found.root.id;
    const all = [found.root, ...found.worktrees];
    const there = await Promise.all(
      all.map((t) => t.id === vouched || invoke<boolean>("dir_exists", { path: t.cwd }).catch(() => false)),
    );
    const gone = new Set(all.filter((_, i) => !there[i]).map((t) => t.id));
    markMissing(all.map((t) => t.id), gone);
    if (gone.has(rootId)) return null;
    // Read the list again: it may have changed while the folders were checked.
    const { entry, rest } = takeClosed(closedRef.current, rootId);
    if (!entry) return null;
    // A worktree whose folder is gone stays behind as its own entry, the shape
    // a worktree closed on its own has.
    const left = entry.worktrees
      .filter((w) => gone.has(w.id))
      .map((w): ClosedProject => ({ root: w, worktrees: [], closedAt: entry.closedAt }));
    commitClosed([...rest, ...left].sort((a, b) => b.closedAt - a.closedAt));
    const back = [entry.root, ...entry.worktrees.filter((w) => !gone.has(w.id))];
    const run = reviveAll(back, entry.closedAt);
    trackRevive(back, run);
    const root = (await run).find((t) => t.id === rootId) ?? null;
    if (root) setActiveId(rootId);
    return root;
  };

  /** Reopen one closed tab found by its folder, which the caller vouches for.
   *  A repo closed with worktrees comes back whole; anything else comes back
   *  alone, a worktree under `worktree` when the caller knows today's parent.
   *  Null when it couldn't start (it is back in the Closed list then). */
  const reopenFound = (
    hit: { entry: ClosedProject; tab: SavedProject },
    worktree?: Tab["worktree"],
  ): Promise<Tab | null> => {
    if (hit.tab.id === hit.entry.root.id && hit.entry.worktrees.length) return reopenClosed(hit.entry.root.id, hit.tab.id);
    const inFlight = reopeningRef.current.get(hit.tab.id);
    if (inFlight) return inFlight.run;
    const { list, dropped } = dropFromClosed(closedRef.current, hit.tab.id);
    commitClosed(list, dropped);
    markMissing([hit.tab.id], new Set());
    const saved = { ...hit.tab, worktree: worktree ?? hit.tab.worktree };
    const run = reviveAll([saved], hit.entry.closedAt);
    trackRevive([saved], run);
    return run.then((up) => up[0] ?? null);
  };

  /** A reopen for `cwd`: one already running, or a new one when the folder is
   *  in the Closed list. Undefined when it is neither. */
  const reopenAt = (cwd: string, worktree?: Tab["worktree"]): Promise<Tab | null> | undefined => {
    const pending = reopeningAt(cwd);
    if (pending) return pending;
    const hit = findClosedByPath(closedRef.current, cwd);
    return hit ? reopenFound(hit, worktree) : undefined;
  };

  /** Forget a Closed entry: every tab in it. Worktree folders stay on disk and
   *  show again as unopened rows, where today's dialog can delete them. */
  const removeClosed = (rootId: string) => {
    const { entry, rest } = takeClosed(closedRef.current, rootId);
    if (!entry) return;
    commitClosed(rest, allTabIds(entry));
    markMissing(allTabIds(entry), new Set());
  };
  /** Reopen from the Closed list. A folder that's gone shows on its row; a tab
   *  that won't start goes back in the list, and this says so. */
  const reopenFromList = async (rootId: string) => {
    const name = closedRef.current.find((e) => e.root.id === rootId)?.root.name ?? "the project";
    if (await reopenClosed(rootId)) return;
    const back = closedRef.current.some((e) => e.root.id === rootId);
    if (back && !missingRef.current.has(rootId)) {
      const now = tabsRef.current.find((t) => t.id === activeIdRef.current) ?? tabsRef.current[0];
      now?.controller.setInput(`# Reopen: couldn't start ${name}. It's still in the Closed list.`);
    }
  };
  const requestRemoveClosed = (rootId: string) => {
    const entry = closedRef.current.find((e) => e.root.id === rootId);
    if (entry) setPendingRemove({ kind: "closed", id: rootId, name: entry.root.name, worktrees: entry.worktrees.length });
  };

  /** What the Closed list shows, with the missing-folder flag (S21). */
  const closedList: ClosedRow[] = useMemo(
    () => closedRows(closed).map((r) => (missing.has(r.id) ? { ...r, missing: true } : r)),
    [closed, missing],
  );

  const newProject = async () => {
    const folder = await open({ directory: true, multiple: false, title: "Pick a project folder" });
    if (typeof folder !== "string") return;
    try {
      await openProject(folder);
    } catch (e) {
      active.controller.setInput(`# Open folder: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Open `folder` as a project tab and focus it. Shared by the folder picker
   *  and the test bridge. */
  const openProject = async (folder: string, name = basename(folder)): Promise<Tab> => {
    // Already open? Just focus it instead of spawning a duplicate.
    const existing = findByCwd(tabsRef.current, folder);
    if (existing) { setActiveId(existing.id); return existing; }
    // Closed earlier? Bring it back under its old id, with its history (H14).
    // Never a fresh tab instead: closing that one later would forget the old.
    const reopening = reopenAt(folder);
    if (reopening) {
      const back = await reopening;
      if (!back) throw new Error(`Couldn't reopen ${folder}. It's still in the Closed list.`);
      setActiveId(back.id);
      return back;
    }
    const controller = new ShellController(crypto.randomUUID());
    await controller.init(folder);
    const tab: Tab = { id: controller.sessionId, name, cwd: folder, controller };
    setTabs((t) => [...t, tab]);
    setActiveId(tab.id);
    return tab;
  };

  /** Core worktree creation: branch a git worktree off `srcId`, register it as a
   *  nested tab with its OWN controller/agent session, and return it. Returns an
   *  `{ error }` instead of throwing so each caller surfaces it its own way. Shared
   *  by the sidebar "New worktree" button and the orchestrator's worktree-dispatch
   *  — both go through here so an orchestrator-made worktree is a first-class
   *  session (shows in the bar, gets its own agent), not an invisible on-disk dir. */
  /** Keep an unexpected blob of shell output readable in an error toast. */
  const truncateForError = (t: string) => (t.length > 120 ? `${t.slice(0, 119)}…` : t);

  /** Creations currently in flight, keyed by repo + branch. Two callers asking for
   *  the same worktree at the same time share one result instead of each running
   *  the git script and adopting the outcome separately — the state store can't
   *  help here, since nothing has been added to it yet while the first call runs. */
  const creatingRef = useRef<Map<string, Promise<Tab | { error: string }>>>(new Map());

  const createWorktree = (srcId: string, branch: string, base?: string): Promise<Tab | { error: string }> => {
    const inFlight = creatingRef.current.get(`${srcId}::${branch.trim()}`);
    if (inFlight) return inFlight;
    const run = createWorktreeOnce(srcId, branch, base);
    creatingRef.current.set(`${srcId}::${branch.trim()}`, run);
    return run.finally(() => creatingRef.current.delete(`${srcId}::${branch.trim()}`));
  };

  const createWorktreeOnce = async (srcId: string, branch: string, base?: string): Promise<Tab | { error: string }> => {
    const src = tabs.find((t) => t.id === srcId);
    if (!src?.cwd) return { error: "not a git project (home is not a repo)" };
    const branchName = branch.trim().replace(/[^A-Za-z0-9._/-]/g, "-").replace(/^-+|-+$/g, "");
    if (!branchName) return { error: "invalid branch name" };
    const dirName = branchName.replace(/\//g, "-");
    // New worktrees branch off the configured base branch (Settings → Workspace),
    // or the main worktree's HEAD when unset, unless the caller names one (a
    // testing branch starts from the branch it tests). Sanitised the same way as
    // the branch.
    const baseBranch = (base ?? settingsStore.getSnapshot().workspace.baseBranch).trim().replace(/[^A-Za-z0-9._/-]/g, "");
    // Resolve the MAIN worktree, ignore the managed folder locally, create the
    // worktree + branch, and print its path (or ERR:…). One script round-trip;
    // the script itself lives in shellScripts.ts (PowerShell + sh).
    const script = createWorktreeScript({
      dirName,
      branchName,
      baseBranch,
      root: settingsStore.getSnapshot().workspace.worktreeRoot,
    });
    let res: Captured;
    try {
      res = await capture(src.cwd, script);
    } catch (e) {
      return { error: String(e) };
    }
    const last = res.stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
    if (!last || last.startsWith("ERR:")) {
      // stderr is the only place a shell-level failure (a permission error, a
      // missing git) leaves a reason, so it is what the user gets to see.
      const why = last.replace(/^ERR:/, "").trim() || res.stderr.trim().split(/\r?\n/).pop()?.trim();
      return { error: why || "unknown" };
    }
    // The script's contract is "print the path". Trust nothing until the path is
    // one: a non-directory here becomes a tab whose every command dies with an
    // error naming the wrong culprit (see `Captured` in pty.rs).
    if (!(await invoke<boolean>("dir_exists", { path: last }))) {
      return {
        error: `git printed something that is not a directory: ${truncateForError(last)}${
          res.stderr.trim() ? ` (stderr: ${truncateForError(res.stderr.trim())})` : ""
        }`,
      };
    }
    const wtPath = last;
    // The checkout the new worktree hangs off. Not derived from the new path:
    // with a sibling root (Settings → Workspace, e.g. `../{repo}--wt`) there is no
    // "/.octoshell/" in it, and the split handed back the worktree itself, so the
    // .env and dependency copies below copied a folder onto itself.
    const repoRoot = (src.worktree?.repoRoot ?? src.cwd).replace(/\\/g, "/");
    // Copy untracked/gitignored root-level .env* from the base checkout into the
    // new worktree. `git worktree add` only materialises TRACKED files, so secrets
    // (Maps key, NEXT_PUBLIC_API_URL, …) are missing and a dev server here would
    // crash on launch. Best-effort: never block worktree creation on this. Gated by
    // the Settings → Workspace "auto-copy .env*" toggle.
    if (settingsStore.getSnapshot().workspace.copyEnv) {
      try {
        await capture(repoRoot, copyEnvFilesScript(wtPath));
      } catch {
        /* missing .env / copy failure is non-fatal */
      }
    }
    // Copy the base repo's installed dependency dirs into the worktree — a git
    // worktree never inherits them, so its dev server / tests would otherwise need
    // a full reinstall (or crash on a missing package). Only relocatable dep dirs
    // (node_modules, PHP/Go vendor, legacy bower) are copied; language dirs that
    // bake absolute paths (e.g. Python venvs) are left for their own tooling.
    // robocopy on Windows, APFS clones on macOS (see shellScripts.ts).
    // Best-effort and non-blocking; if the base lacks them, the server's on-demand
    // install guard (service.rs) covers it. Gated by Settings → Workspace.
    if (settingsStore.getSnapshot().workspace.copyDeps) {
      try {
        await capture(repoRoot, copyDependencyDirsScript(wtPath));
      } catch {
        /* missing deps / copy failure is non-fatal — the install guard covers it */
      }
    }
    // Whatever the user wants run in a new worktree (Settings → Workspace).
    // Ours links the worktree's Claude memory dir at the parent project's, so an
    // agent dispatched here starts with the project's context instead of a blank
    // slate. Best-effort by design: the worktree is already usable, and a broken
    // command must not cost the user the worktree.
    const post = settingsStore.getSnapshot().workspace.postWorktreeCommand.trim();
    if (post) {
      try {
        await capture(wtPath, post.replaceAll("{path}", wtPath));
      } catch (e) {
        console.warn("post-worktree command failed", e);
      }
    }
    try {
      return await adoptWorktree(wtPath, dirName, repoRoot, src.id);
    } catch (e) {
      return { error: String(e) };
    }
  };

  /** Open an existing worktree directory as its own nested project tab. Shared by
   *  worktree creation and by re-opening a worktree that already exists in the
   *  repo but has no tab (see `unopenedWorktrees`). */
  const adoptWorktree = async (
    wtPath: string,
    name: string,
    repoRoot: string,
    parentId: string,
  ): Promise<Tab> => {
    // One tab per directory, always. `createWorktreeScript` deliberately REUSES a
    // worktree that is already registered, so a repeated create succeeds and hands
    // back the same path — which used to become a second tab with its own agent on
    // the same files. Two agents editing one checkout corrupt each other's edits
    // ("File has been modified since read"), so the duplicate is refused here, at
    // the one place every caller goes through.
    const existing = findByPath(tabsRef.current, wtPath);
    if (existing) return existing;
    // A closed worktree comes back with its id and history, under today's parent (H14).
    const reopening = reopenAt(wtPath, { repoRoot, parentId });
    if (reopening) {
      const back = await reopening;
      if (!back) throw new Error(`Couldn't reopen the worktree ${wtPath}. It's still in the Closed list.`);
      return back;
    }
    const controller = new ShellController(crypto.randomUUID());
    await controller.init(wtPath);
    const tab: Tab = {
      id: controller.sessionId,
      name,
      cwd: wtPath,
      controller,
      worktree: { repoRoot, parentId },
    };
    // Insert right after the parent (and its existing worktrees) so it nests.
    setTabs((t) => insertWorktreeTab(t, tab));
    return tab;
  };

  // Worktrees that exist in a repo but have NO tab — created in an earlier
  // session, or left behind when a tab was closed without removing them. They
  // were completely invisible here while still holding their branch checked out,
  // so `git checkout <branch>` in the base repo failed with "already used by
  // worktree at …" pointing at something the user couldn't see anywhere.
  const [unopened, setUnopened] = useState<Record<string, WorktreeRef[]>>({});
  useEffect(() => {
    let cancelled = false;
    const scan = async () => {
      const roots = tabs.filter((t) => !t.worktree && t.cwd);
      // A closed worktree is in the Closed list, not unopened: opening it there
      // brings its history back (H15).
      const known = [...tabs, ...closed.flatMap((e) => [e.root, ...e.worktrees])];
      const found: Record<string, WorktreeRef[]> = {};
      for (const root of roots) {
        let out = "";
        try {
          out = await captureOut(root.cwd, listWorktreesScript());
        } catch {
          continue; // not a repo (or git unavailable) — nothing to surface
        }
        const list = parseUnopened(out, root, known);
        if (list.length) found[root.id] = list;
      }
      if (!cancelled) setUnopened(found);
    };
    void scan();
    // Cheap enough to re-check periodically: worktrees also appear from agents
    // running git directly, not just from OctoShell's own creation path.
    const t = setInterval(() => void scan(), 20000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [tabs, closed]);

  /** Sidebar "New worktree" button: branch off the active project, focus the new
   *  tab, and on failure echo the git error into the source project's input. */
  const newWorktree = async (branch: string) => {
    const src = tabs.find((t) => t.id === activeId) ?? tabs[0];
    const result = await createWorktree(src?.id ?? "", branch);
    if ("error" in result) {
      src?.controller.setInput(`# Worktree error: ${result.error}`);
      return;
    }
    setActiveId(result.id);
  };

  /** Sidebar "Merge ready PRs for testing": the clicked project's branch is the
   *  base, `<base>-testing` gets its own worktree (made from the base the first
   *  time, reused after), every ready PR into the base is merged into it, and the
   *  QA window opens with a tab per PR. Errors land in the clicked tab's input,
   *  as worktree errors do. */
  const manualBusyRef = useRef(false);
  const startManualTesting = async (id: string) => {
    const src = tabs.find((t) => t.id === id);
    if (!src?.cwd || manualBusyRef.current) return;
    const root = (src.worktree && tabs.find((t) => t.id === src.worktree!.parentId)) || src;
    const fail = (why: string) => src.controller.setInput(`# Manual testing: ${why}`);
    manualBusyRef.current = true;
    try {
      const branch = (await captureOut(src.cwd, currentBranchScript())).trim();
      if (!branch || branch === "HEAD") {
        fail("check out the branch your PRs go into first.");
        return;
      }
      // The name goes into git and gh commands as is, so only the characters
      // the worktree code keeps are allowed.
      if (!/^[A-Za-z0-9._/-]+$/.test(branch)) {
        fail(`"${branch}" has characters manual testing can't pass to git safely. Rename the branch, then try again.`);
        return;
      }
      const { base, testing } = testingBranchFor(branch);
      const wt = await createWorktree(root.id, testing, base);
      if ("error" in wt) {
        fail(wt.error);
        return;
      }
      const run = await buildTestingBranch({ worktree: wt.cwd, repoRoot: root.cwd, project: root.name, base });
      if ("error" in run) {
        fail(run.error);
        return;
      }
      setActiveId(wt.id);
      await openManualTesting(run);
      // A first pass over the new tabs, which ticks only what it proves.
      if (settingsStore.getSnapshot().reviewAgent.autoQa) void runAutoQa(run.worktree);
    } catch (e) {
      fail(String(e));
    } finally {
      manualBusyRef.current = false;
    }
  };

  /** Orchestrator worktree-dispatch: branch off `srcId`, focus it, and hand the
   *  new session back so the assistant can run an agent in it. On failure returns
   *  the git error VERBATIM — the caller renders it, so a dispatch that can't land
   *  says why (e.g. "worktree already exists") instead of failing silently. */
  const createWorktreeForAgent = async (
    srcId: string,
    branch: string,
  ): Promise<{ id: string; name: string; controller: ShellController } | { error: string }> => {
    const result = await createWorktree(srcId, branch);
    if ("error" in result) return result;
    setActiveId(result.id);
    return { id: result.id, name: result.name, controller: result.controller };
  };

  /** What the removal dialog is currently asking about (null = closed). */
  const [pendingRemove, setPendingRemove] = useState<
    | { kind: "tab"; id: string; name: string }
    | { kind: "remove"; id: string; name: string }
    | { kind: "closed"; id: string; name: string; worktrees: number }
    | { kind: "unopened"; path: string; name: string; repoRoot: string; parentId: string }
    | null
  >(null);

  /** Stop what a closing tab started, as Close always did. `staying` is every
   *  tab that stays open. */
  const stopServicesFor = (tab: Tab, deleteFromDisk: boolean, staying: Tab[]) => {
    if (!tab.cwd) return;
    // Its servers go with it. A worktree whose folder is about to be deleted
    // loses all of them: anything still serving from it is broken anyway and only
    // holds RAM and a port. A plain project, or a worktree whose folder is kept,
    // keeps the servers you started yourself (the Services panel still lists
    // them) and drops the ones an agent or QA started for it.
    const stopped = serviceStore.stopUnder(tab.cwd, {
      onlyStartedFor: !(tab.worktree && deleteFromDisk),
      keepUnder: staying.map((t) => t.cwd),
    });
    // A worktree kept on disk loses its framework caches (one `.next-e2e` ran to
    // 862 MB): the next build makes them again, and the checkout stays. Not
    // while a server you started still serves from it, nor once the folder is
    // open in a tab again (reopened while the servers were stopping). A reopen
    // keeps the id, so the check compares controllers.
    if (tab.worktree && !deleteFromDisk) {
      const root = normPath(tab.cwd);
      const under = (p: string) => normPath(p) === root || normPath(p).startsWith(`${root}/`);
      void stopped.then(() => {
        const serving = serviceStore.getSnapshot().some((s) => s.status !== "exited" && under(s.cwd));
        const reopened = tabsRef.current.some((t) => t.controller !== tab.controller && under(t.cwd));
        if (!serving && !reopened) capture(tab.cwd, removeBuildDirsScript()).catch(() => {});
      });
    }
  };

  /** Take tabs off the bar; focus moves as removeTab says. */
  const dropTabs = (ids: string[]) =>
    setTabs((prev) => {
      let next = { tabs: prev, activeId };
      for (const id of ids) next = removeTab(next.tabs, id, next.activeId);
      if (next.activeId !== activeId) setActiveId(next.activeId);
      return next.tabs;
    });

  /** Close a project: stop its processes and keep everything else (history,
   *  agent session, mode, worktree, journal) in the Closed list. A repo takes
   *  its open worktrees with it, as one entry. Never asks (H13). */
  const closeProject = (id: string) => {
    if (tabs.length <= 1) return; // never close the last project
    const group = closeGroup(
      tabs.map((t) => ({ id: t.id, name: t.name, cwd: t.cwd, worktree: t.worktree })),
      id,
      Date.now(),
    );
    if (!group) return;
    const closing = new Set(group.closedIds);
    const staying = tabs.filter((t) => !closing.has(t.id));
    for (const tab of tabs) {
      if (!closing.has(tab.id)) continue;
      // Never stop what another open tab on the same folder still uses.
      if (!staying.some((t) => t.cwd.toLowerCase() === tab.cwd.toLowerCase())) stopServicesFor(tab, false, staying);
      // Writes a save still pending, so the newest blocks are kept (H11).
      tab.controller.dispose();
    }
    const { list, dropped } = addClosed(closedRef.current, group.entry);
    commitClosed(list, dropped);
    dropTabs(group.closedIds);
  };

  /** Remove from OctoShell, after a confirm. A worktree gets today's dialog,
   *  with the option to delete it from disk. */
  const requestRemove = (id: string) => {
    if (tabs.length <= 1) return;
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    setPendingRemove({ kind: tab.worktree ? "tab" : "remove", id, name: tab.name });
  };

  /** What Close did before lane 2: stop the tab and forget it. */
  const removeProject = (id: string, deleteFromDisk: boolean) => {
    if (tabs.length <= 1) return; // never close the last project
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    // Tear the shell down FIRST: on Windows a running pty holds the worktree dir
    // as its cwd, so `git worktree remove` would block until the process exits.
    // No save on the way out, then forget: a save written first would bring the
    // keys and the history row back (S13).
    tab.controller.dispose({ save: false });
    forgetSession(id);
    // Isolated worktree → remove it from git AND sweep the folder (best-effort,
    // off the UI thread) — see removeWorktreeScript for why both.
    // Never sweep a directory another tab is still sitting in. Removal is
    // `--force` plus `rm -rf`, so closing one of several tabs that share a
    // worktree would delete the checkout out from under the others, taking any
    // uncommitted work with it. Duplicate tabs can no longer be created, but ones
    // made before that fix are restored from storage, so the check has to stay.
    const staying = tabs.filter((t) => t.id !== id);
    const sharedByOther = staying.some((t) => t.cwd.toLowerCase() === tab.cwd.toLowerCase());
    if (!sharedByOther) stopServicesFor(tab, deleteFromDisk, staying);
    if (tab.worktree && !sharedByOther && deleteFromDisk) {
      capture(tab.worktree.repoRoot, removeWorktreeScript(tab.cwd)).catch(() => {});
      // The folder is gone, so is the journal of what was done in it.
      taskJournal.clear(tab.cwd);
    }
    dropTabs([id]);
  };

  // Auto-clean (Settings → Workspace = "onMerge"): periodically ask GitHub whether
  // each worktree's PR has merged/closed and, if so, remove the worktree. Reads via
  // refs so the long-lived interval always sees the latest tabs/close handler.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // The auto-clean poll calls the immediate form: those worktrees are already
  // merged and the user opted into having them swept, so a dialog per repository
  // every five minutes would be the opposite of what they asked for.
  const removeProjectRef = useRef(removeProject);
  removeProjectRef.current = removeProject;
  useEffect(() => {
    const tick = async () => {
      if (settingsStore.getSnapshot().workspace.autoClean !== "onMerge") return;
      // Only while OctoShell is the window you are actually looking at. The test
      // bridge's shorter period skips this: a test build sits behind other windows.
      //
      // `gh` occasionally starts a second `gh` (a token refresh, seen once after
      // hours idle), whose `tzutil` child allocates its own console -- and on a
      // machine with Windows Terminal as the default terminal application, that
      // opens a real terminal window for a moment. One `gh` every five minutes
      // makes that rare, but rare is not never, and the moment it lands over a
      // full-screen game is the moment it is worst. Nothing here is time
      // critical: it decides when an already-finished worktree leaves the
      // sidebar, which nobody is waiting on while looking at something else.
      if (!debugOverrides.autoCleanMs && (document.hidden || !document.hasFocus())) return;
      const trees = tabsRef.current.filter((t) => t.worktree);
      if (!trees.length) return;

      // ONE capture per repository, not one per worktree.
      //
      // The old loop ran a fresh PowerShell per open worktree, each starting
      // `git` and then `gh`. That is visible on Windows: `gh` starts a second
      // `gh` (its git credential helper), which starts `tzutil`, which allocates
      // its own console -- and with Windows Terminal as the default terminal
      // application, allocating a console opens a real terminal window. With
      // nineteen projects open that flashed a window across whatever you were
      // doing, every two minutes.
      const byRepo = new Map<string, typeof trees>();
      for (const t of trees) {
        const root = t.worktree!.repoRoot;
        const list = byRepo.get(root);
        if (list) list.push(t);
        else byRepo.set(root, [t]);
      }

      for (const [root, group] of byRepo) {
        let out = "";
        try {
          out = await captureOut(root, pollCommand());
        } catch {
          continue; // gh missing / not authed / no remote — skip silently
        }
        const finished = new Set(parseMergedWorktrees(out));
        if (!finished.size) continue;
        for (const t of group) {
          if (finished.has(normPath(t.cwd))) removeProjectRef.current(t.id, true);
        }
      }
    };
    // Five minutes rather than two: this only decides when a finished worktree
    // disappears, and every tick costs two subprocesses per repository. Checked
    // every 5 s against that, so a test's `debug_set autoCleanMs` applies at once.
    let last = Date.now();
    const iv = setInterval(() => {
      if (Date.now() - last < (debugOverrides.autoCleanMs ?? 300000)) return;
      last = Date.now();
      void tick();
    }, 5000);
    return () => clearInterval(iv);
  }, []);

  // Workspace keyboard shortcuts: Ctrl+… on Windows/Linux, ⌘… on macOS.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!hasModKey(e)) return;
      if (e.key === "t") { e.preventDefault(); void newProject(); }
      else if (e.key === "w") { e.preventDefault(); closeProject(activeId); }
      else if (e.shiftKey && (e.key === "K" || e.key === "k")) { e.preventDefault(); active.controller.clear(); }
      else if (/^[1-9]$/.test(e.key)) {
        const i = Number(e.key) - 1;
        if (i < tabs.length) { e.preventDefault(); setActiveId(tabs[i].id); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeId]);

  // Attach the managed-services event stream once, so the bottom ServiceBar shows
  // any server OctoShell starts (from the shell offer or, later, QA mode).
  useEffect(() => {
    serviceStore.init();
    modStore.start();
    // Space left by history deleted in an earlier run, once startup is over.
    autoVacuumSoon(60_000);
  }, []);

  // Answer the mobile server's questions about live state. Registered once and
  // reading tabs through the ref, so it never re-subscribes as projects change.
  useEffect(() => startMobileBridge(() => tabsRef.current), []);

  // "While you were away": watches the window's focus and sums up the project
  // tabs on the way back.
  useEffect(() => startAwayWatch(() => tabsRef.current.filter((t) => t.id !== initial.sessionId)), [initial.sessionId]);

  // The unattended run's test driver (src/testbridge). Only a debug build has
  // `__TEST_BRIDGE__` set (vite.config.ts), so a release bundle drops this block
  // and the module with it. It starts once the saved projects are restored, so
  // the driver never opens a folder that restore is about to bring back.
  const activeIdRef = useRef(active.id);
  activeIdRef.current = active.id;

  // The orchestrator's chats: the registry reads the stored chats once and
  // takes the phone's chat list. Its host reads the tabs through refs, so it is
  // handed over once.
  const orchestratorOpsRef = useRef({ createWorktreeForAgent, requestRemove });
  orchestratorOpsRef.current = { createWorktreeForAgent, requestRemove };
  useEffect(() => {
    void sessionRegistry.start({
      tabs: () =>
        tabsRef.current
          .filter((t) => t.id !== initial.sessionId)
          .map((t) => ({ id: t.id, name: t.name, controller: t.controller })),
      activeId: () => activeIdRef.current,
      select: setActiveId,
      createWorktree: (src, branch) => orchestratorOpsRef.current.createWorktreeForAgent(src, branch),
      requestRemove: (id) => orchestratorOpsRef.current.requestRemove(id),
    });
  }, [initial.sessionId]);
  // Workspace memory records each finished agent turn and review verdict once
  // for the whole app, however many chats are open (H6).
  const recorderRef = useRef<TurnRecorder | null>(null);
  useEffect(() => {
    const rec = startTurnRecorder(() => tabsRef.current.filter((t) => t.id !== initial.sessionId), turnRecorderDeps);
    recorderRef.current = rec;
    rec.tabsChanged();
    return () => {
      rec.stop();
      recorderRef.current = null;
    };
  }, [initial.sessionId]);
  // The orchestrator's chats and the recorder listen to the open tabs: tell
  // them when the list changes.
  useEffect(() => {
    sessionRegistry.tabsChanged();
    recorderRef.current?.tabsChanged();
  }, [tabs]);
  const openProjectRef = useRef(openProject);
  openProjectRef.current = openProject;
  const projectOpsRef = useRef({ closeProject, removeProject, reopenClosed, reopenAt, removeClosed });
  projectOpsRef.current = { closeProject, removeProject, reopenClosed, reopenAt, removeClosed };
  useEffect(() => {
    if (!__TEST_BRIDGE__ || !hydrated) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void import("./testbridge/testBridge").then((m) => {
      if (gone) return;
      stop = m.startTestBridge({
        tabs: () => tabsRef.current.filter((t) => t.id !== initial.sessionId),
        activeId: () => activeIdRef.current,
        select: setActiveId,
        open: (cwd, name) => openProjectRef.current(cwd, name),
        close: (id) => projectOpsRef.current.closeProject(id),
        reopen: ({ id, cwd }) =>
          (id ? projectOpsRef.current.reopenClosed(id) : cwd && projectOpsRef.current.reopenAt(cwd)) || Promise.resolve(null),
        // What Remove from OctoShell does once confirmed; the bridge skips the dialog.
        remove: (id, deleteFromDisk) => {
          const ops = projectOpsRef.current;
          if (id !== initial.sessionId && tabsRef.current.some((t) => t.id === id)) {
            if (tabsRef.current.length <= 1) return [];
            ops.removeProject(id, deleteFromDisk);
            return [id];
          }
          const entry = closedRef.current.find((e) => e.root.id === id);
          if (!entry) return [];
          ops.removeClosed(id);
          return allTabIds(entry);
        },
        closed: () => closedRows(closedRef.current).map((r) => (missingRef.current.has(r.id) ? { ...r, missing: true } : r)),
      });
    });
    return () => { gone = true; stop?.(); };
  }, [hydrated, initial.sessionId]);


  // Each column's content, by id. Built here rather than inline in the loop so
  // the JSX below is the layout and nothing else.
  const panels: Record<ColumnId, React.ReactNode> = {
    projects: (
      <ProjectSidebar
        tabs={projects.map((t) => ({ id: t.id, name: t.name, parentId: t.worktree?.parentId, controller: t.controller }))}
        activeId={active.id}
        onSelect={setActiveId}
        onClose={closeProject}
        onRemove={requestRemove}
        closed={closedList}
        onReopen={(rootId) => void reopenFromList(rootId)}
        onRemoveClosed={requestRemoveClosed}
        onNew={newProject}
        onNewWorktree={newWorktree}
        onOpenSettings={() => { setSettingsInit(null); setSettingsOpen(true); }}
        onOpenProjectScripts={(cwd) => { setSettingsInit({ tab: "projects", focusCwd: cwd }); setSettingsOpen(true); }}
        onManualTesting={(id) => void startManualTesting(id)}
        unopened={unopened}
        onOpenWorktree={async (w) => {
          try {
            const tab = await adoptWorktree(w.path, w.name, w.repoRoot, w.parentId);
            setActiveId(tab.id);
          } catch (e) {
            // A closed worktree that won't start again stays in the Closed list; say so.
            active.controller.setInput(`# Open worktree: ${e instanceof Error ? e.message : String(e)}`);
          }
        }}
        onRemoveWorktree={(w) =>
          setPendingRemove({
            kind: "unopened",
            path: w.path,
            name: w.name,
            repoRoot: w.repoRoot,
            parentId: w.parentId,
          })
        }
        stats={gitStats}
        groups={groupsState.groups}
        assign={groupsState.assign}
        onAssign={assignGroup}
        onCreateGroup={createGroup}
        onReorder={reorderProject}
        onReorderGroup={reorderGroup}
        onSetGroupColor={setGroupColor}
        onRenameGroup={renameGroup}
        onDeleteGroup={deleteGroup}
        palette={GROUP_COLORS}
        width={eff.projects}
      />
    ),
    // Every project's center panel stays mounted (so switching back doesn't
    // rebuild it), but inactive ones use display:none so they're excluded from
    // layout — otherwise the browser reflows every project's blocks on any DOM
    // change, which froze the UI. Each panel virtualizes its own feed, so the
    // live laid-out DOM stays ≈ one viewport.
    work: (
      <div className="relative flex-1 overflow-hidden rounded-xl border border-edge bg-panel">
        {projects.length === 0 ? (
          <EmptyWorkspace onNew={newProject} />
        ) : (
          projects.map((t) => (
            <CenterPanel key={t.id} controller={t.controller} active={t.id === active.id} />
          ))
        )}
      </div>
    ),
    orchestrator: (
      <AiSidebar
        tabs={projects.map((t) => ({ id: t.id, name: t.name, controller: t.controller }))}
        activeId={active.id}
        onSelect={setActiveId}
        onCreateWorktree={createWorktreeForAgent}
        onCloseProject={requestRemove}
        onOpenStrategy={() => setStrategyOpen(true)}
        width={eff.orchestrator}
      />
    ),
  };

  /** Which panel a handle resizes, and in which direction. `i` is the index of
   *  the column to the handle's right. */
  const handleTarget = (i: number): { panel: keyof PanelWidths; sign: 1 | -1 } | null => {
    const before = columns[i - 1];
    if (before !== "work") return { panel: before, sign: 1 };
    const after = columns[i];
    if (after !== "work") return { panel: after, sign: -1 };
    return null; // cannot happen: only one column is the work panel
  };

  const resizeAt = (i: number, dx: number) => {
    const t = handleTarget(i);
    if (!t) return;
    const [min, max] = WIDTH_BOUNDS[t.panel];
    setLayout((l) => ({ ...l, [t.panel]: clamp(l[t.panel] + t.sign * dx, min, max) }));
  };

  const resetAt = (i: number) => {
    const t = handleTarget(i);
    if (t) setLayout((l) => ({ ...l, [t.panel]: DEFAULT_WIDTHS[t.panel] }));
  };

  // Strategy Mode covers the side the work panel is on and leaves the
  // orchestrator column visible beside it, whichever side that now is. Each
  // column counted here is preceded by a handle, and the workspace has its own
  // padding, which is what the two constants add up.
  const strategyInset = (() => {
    const orchAt = columns.indexOf("orchestrator");
    const px = (ids: ColumnId[]) =>
      EDGE_PX + ids.reduce((n, id) => n + (id === "work" ? 0 : eff[id]) + HANDLE_PX, 0);
    return columns.indexOf("work") < orchAt
      ? { left: EDGE_PX, right: px(columns.slice(orchAt)) }
      : { left: px(columns.slice(0, orchAt + 1)), right: EDGE_PX };
  })();

  return (
    <div className="flex h-full flex-col">
      <ThemeApplier />
      {onboarding && <OnboardingOverlay onDone={() => setOnboarding(false)} />}
      {!onboarding && preloading && <StartupOverlay progress={preloadProgress} count={tabs.length} />}
      <Titlebar />
      <div className="relative flex flex-1 flex-col overflow-hidden bg-well">
        <AwayCard onOpen={(id) => { if (tabsRef.current.some((t) => t.id === id)) setActiveId(id); }} />
        <div className="relative flex flex-1 overflow-hidden p-2">
          {columns.map((id, i) => (
            <Fragment key={id}>
              {/* A handle sits between two columns and resizes whichever of them is
                  a sidebar: the one on its left grows with the drag, the one on its
                  right shrinks. With two sidebars side by side the left one wins,
                  which keeps the direction of a drag predictable. */}
              {i > 0 && <ResizeHandle onDrag={(dx) => resizeAt(i, dx)} onReset={() => resetAt(i)} />}
              {panels[id]}
            </Fragment>
          ))}
        {strategyOpen && (
          <StrategyPanel
            projects={tabs
              .filter((t) => t.id !== initial.sessionId)
              .map((t) => ({ id: t.id, name: t.name, controller: t.controller }))}
            inset={strategyInset}
            onClose={() => setStrategyOpen(false)}
          />
        )}
        </div>
        {settingsOpen && (
          <div className="absolute inset-0 z-40">
            <SettingsPage
              initialTab={settingsInit?.tab}
              focusProjectCwd={settingsInit?.focusCwd}
              projects={tabs.map((t) => ({ id: t.id, name: t.name, cwd: t.controller.getCwd(), parentId: t.worktree?.parentId }))}
            onApplyProfileToAll={(profileId) => {
              // Only onto the projects whose agent logs in with that kind of
              // account: a Claude profile goes to Claude tabs, a Codex account
              // to Codex tabs. "Default" is the default provider's own, so it
              // goes to tabs of that provider's kind. A provider with no account
              // kind (OpenCode, Cursor, Copilot, Gemini) is skipped.
              const { profiles, agent } = settingsStore.getSnapshot();
              const profile = profiles.find((p) => p.id === profileId);
              const kind = profile ? accountKind(profile) : accountKindFor(agent.provider);
              const dir = settingsStore.configDirFor(profileId);
              let applied = 0;
              for (const t of projects) {
                const tabKind = accountKindFor(t.controller.getSnapshot().agentProvider);
                if (!kind || tabKind !== kind) continue;
                t.controller.setAgentConfigDir(dir);
                applied++;
              }
              return { applied, skipped: projects.length - applied };
            }}
              onClose={() => setSettingsOpen(false)}
              onShowOnboarding={() => {
                setSettingsOpen(false);
                setOnboarding(true);
              }}
              onSandboxLogin={() => {
                // Run the one-time sandbox login in the active project's terminal
                // (OctoShell renders the CLI's interactive TUI); the user does
                // the browser device-code step there. Provider-aware: uses the
                // active project's agent CLI, falling back to the Claude adapter
                // when that provider has no sandbox login (e.g. native providers).
                const provider = active.controller.getSnapshot().agentProvider;
                const cmd = sandboxLoginCommandFor(provider) ?? sandboxLoginCommandFor("acp-claude");
                if (!cmd) return;
                active.controller.setMode("shell");
                active.controller.submit(cmd);
                setSettingsOpen(false);
              }}
            />
          </div>
        )}
        <UpdatePrompt />
        {pendingRemove?.kind === "tab" && (
          <ConfirmRemove
            title={`Remove the worktree "${pendingRemove.name}"?`}
            message="OctoShell forgets its history and agent session either way. What happens to the checkout is up to you."
            diskOption={{
              label: "Delete the worktree from disk too",
              hint: "Runs git worktree remove --force and deletes the folder. Anything in there that is not committed is gone. Unticked, the worktree stays on disk and you can open it again later.",
            }}
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={(fromDisk) => {
              const { id } = pendingRemove;
              setPendingRemove(null);
              removeProject(id, fromDisk);
            }}
          />
        )}
        {pendingRemove?.kind === "remove" && (
          <ConfirmRemove
            title={`Remove "${pendingRemove.name}" from OctoShell?`}
            message="Its history, agent conversation and settings are deleted. The folder stays on disk."
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={() => {
              const { id } = pendingRemove;
              setPendingRemove(null);
              removeProject(id, false);
            }}
          />
        )}
        {pendingRemove?.kind === "closed" && (
          <ConfirmRemove
            title={`Remove "${pendingRemove.name}" from OctoShell?`}
            message={`Its history, agent conversation and settings are deleted. The folder stays on disk.${
              pendingRemove.worktrees
                ? ` Its ${pendingRemove.worktrees} closed worktree${pendingRemove.worktrees === 1 ? "" : "s"} ${
                    pendingRemove.worktrees === 1 ? "goes" : "go"
                  } too. Their folders stay on disk.`
                : ""
            }`}
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={() => {
              const { id } = pendingRemove;
              setPendingRemove(null);
              removeClosed(id);
            }}
          />
        )}
        {pendingRemove?.kind === "unopened" && (
          <ConfirmRemove
            title={`Delete the worktree "${pendingRemove.name}"?`}
            message="This worktree is not open anywhere, so removing it means deleting it: git worktree remove --force, then the folder itself. Anything in there that is not committed is gone."
            confirmLabel="Delete"
            onCancel={() => setPendingRemove(null)}
            onConfirm={() => {
              const w = pendingRemove;
              setPendingRemove(null);
              void capture(w.repoRoot, removeWorktreeScript(w.path)).catch(() => {});
              setUnopened((u) => ({
                ...u,
                [w.parentId]: (u[w.parentId] ?? []).filter((x) => x.path !== w.path),
              }));
            }}
          />
        )}
      </div>
    </div>
  );
}

/** Full-window startup splash shown while every project's history is mounted into
 *  memory, so the app proper opens already-warm (zero lag on later switches). */
function StartupOverlay({ progress, count }: { progress: number; count: number }) {
  const pct = Math.round(progress * 100);
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-5 bg-ink">
      <div className="octo-spinner text-5xl">🐙</div>
      <div className="text-sm font-medium text-gray-200">Loading OctoShell…</div>
      <div className="h-1.5 w-64 overflow-hidden rounded-full bg-edge">
        <div
          className="h-full rounded-full bg-accent transition-[width] duration-150 ease-out"
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="text-[11px] text-muted">
        {count} project{count === 1 ? "" : "s"} · {pct}%
      </div>
    </div>
  );
}

/** Applies the Appearance settings to the document root: the colour theme, the
 *  root font size everything else scales from, the monospace font CSS variable
 *  (terminal/feed pick it up) and the PCB trace-speed class. */
function ThemeApplier() {
  const { appearance } = useSettings();
  useEffect(() => {
    const root = document.documentElement;
    // `--font-mono` is the Tailwind theme key behind the `font-mono` class on
    // <body>, so overriding it here is what actually changes the whole UI.
    // Setting it on the root element beats the @theme declaration (same
    // property, higher specificity), and removing it falls back to that.
    if (appearance.fontFamily) {
      root.style.setProperty(
        "--font-mono",
        `"${appearance.fontFamily}", "JetBrains Mono", "Cascadia Code", Consolas, monospace`,
      );
    } else {
      root.style.removeProperty("--font-mono");
    }
    root.classList.remove("trace-fast", "trace-normal", "trace-stealth", "trace-static");
    if (appearance.traceSpeed !== "normal") root.classList.add(`trace-${appearance.traceSpeed}`);
  }, [appearance.fontFamily, appearance.traceSpeed]);

  // The root font size: every rem in the app (and so nearly every size and gap
  // in it) is relative to this, which is why one number can resize the whole UI.
  useEffect(() => {
    document.documentElement.style.fontSize = `${appearance.fontSize}px`;
  }, [appearance.fontSize]);

  // The palette, and the code highlighting that came from the same theme file.
  // Both are async (a theme is a lazy chunk) and both are best-effort: a theme
  // that fails to load leaves the current colours alone rather than clearing
  // them, so a bad load is a no-op instead of an unstyled window.
  useEffect(() => {
    void applyTheme(appearance.theme);
    void setHighlightTheme(appearance.theme);
  }, [appearance.theme]);
  return null;
}

/** What the workspace looks like before the first project: an invitation, not a
 *  terminal sitting in the home folder that leads nowhere. */
function EmptyWorkspace({ onNew }: { onNew: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 p-8 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-edge bg-card text-2xl">
        📁
      </div>
      <div>
        <h2 className="text-lg font-semibold text-gray-100">No projects yet</h2>
        <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted">
          Add a folder and OctoShell opens a terminal in it, follows its git branches, and gives it
          its own coding agent. Add a few and the orchestrator can work across all of them.
        </p>
      </div>
      <button
        onClick={onNew}
        className="rounded-lg bg-accent/25 px-4 py-2 text-sm font-semibold text-gray-100 transition-colors hover:bg-accent/35"
      >
        ＋ Add your first project
      </button>
      <p className="text-xs text-muted/70">Any folder works. A git repository gets worktrees too.</p>
    </div>
  );
}

/** Center column: top bar (cwd + macros) · feed · input — for one session.
 *  Kept mounted even when not `active`; hidden via display:none so its state and
 *  built DOM persist across project switches. */
const CenterPanel = memo(function CenterPanel({
  controller,
  active,
}: {
  controller: ShellController;
  active: boolean;
}) {
  const { blocks, cwd, busy, input, altScreen, interacting, mode, agentBusy, agentOrchestrated, agentModel, agentEffort, agentThought, agentStartedAt, agentLastEventAt, agentActivity, agentProvider, agentConfigDir, agentTokens, agentContext, agentSessionId, agentProgress, agentApiKey, agentRateReset, agentApproval, agentMcp } = useShell(controller);
  const reviewSnap = useReview(controller);
  const [view, setView] = useState<CenterView>("coding");
  // The Review view only exists while a review agent is active; fall back to Coding
  // if it's gone (or was never started).
  const showReview = view === "review" && reviewSnap.active;

  return (
    <section
      className={`absolute inset-0 flex-col gap-2 overflow-hidden p-2 ${active ? "flex" : "hidden"}`}
    >
      <div className="flex shrink-0 items-center gap-2 rounded-lg border border-edge bg-card px-3 py-1.5">
        {/* Task progress lives up top: a trace bar that fills as the agent completes
            its planned steps. Empty when there's no active plan (the cwd path now
            lives under the Shell/Agent switch in the input bar). */}
        <div className="min-w-0 flex-1">
          {agentProgress && agentProgress.length > 0 && <TraceProgress steps={agentProgress} busy={agentBusy} />}
        </div>
      </div>
      {/* Chat panel — the conversation feed with the command input pinned below.
          In Review view it swaps to the review agent's feed + reviewer input. When a
          review agent exists, a thin header strip holds the Coding⇄Review switch in
          its own top-right panel (in the layout, so content never falls under it). */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-edge bg-card">
      {reviewSnap.active && (
        <div className="flex shrink-0 justify-end border-b border-edge bg-chrome/40 px-2 py-1.5">
          <ReviewSwitch view={view} onChange={setView} busy={reviewSnap.busy} />
        </div>
      )}
      {showReview ? (
        <ReviewPanel controller={controller} snap={reviewSnap} />
      ) : (
      <>
      <Feed blocks={blocks} controller={controller} altScreen={altScreen} interacting={interacting} />
      <InputBar
        controller={controller}
        cwd={cwd}
        busy={busy}
        value={input}
        altScreen={altScreen}
        interacting={interacting}
        mode={mode}
        agentBusy={agentBusy}
        agentOrchestrated={agentOrchestrated}
        agentModel={agentModel}
        agentEffort={agentEffort}
        agentThought={agentThought}
        agentStartedAt={agentStartedAt}
        agentLastEventAt={agentLastEventAt}
        agentActivity={agentActivity}
        agentProvider={agentProvider}
        agentConfigDir={agentConfigDir}
        agentTokens={agentTokens}
        agentContext={agentContext}
        agentSessionId={agentSessionId}
        agentApiKey={agentApiKey}
        agentRateReset={agentRateReset}
        agentMcp={agentMcp}
        agentApproval={agentApproval}
      />
      </>
      )}
      </div>
    </section>
  );
});
