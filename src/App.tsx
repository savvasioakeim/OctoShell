import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { ShellController } from "./shell/ShellController";
import { sandboxLoginCommandFor } from "./agents/providers";
import { useShell } from "./shell/useShell";
import { Feed, pendingMountCount, setMountBudget } from "./blocks/Feed";
import { ReviewPanel, ReviewSwitch, useReview, type CenterView } from "./review/ReviewView";
import { InputBar } from "./blocks/InputBar";
import { AiSidebar } from "./ai/AiSidebar";
import { TraceProgress } from "./blocks/TraceProgress";
import { FrameHint } from "./blocks/FrameHint";
import { ProjectSidebar } from "./projects/ProjectSidebar";
import { Titlebar, type BarPart } from "./chrome/Titlebar";
import { CommandPalette, type PaletteItem } from "./chrome/CommandPalette";
import { EMPTY_NAV, step, target, visit, type NavHistory } from "./util/navHistory";
import { BACK_KEYS, FORWARD_KEYS, ORCHESTRATOR_KEYS, PROJECTS_KEYS, shortcutKeys } from "./settings/shortcuts";
import { OrchestratorRail, ProjectsRail } from "./chrome/Rails";
import { modalOpen, useDismiss } from "./util/useDismiss";
import { serviceStore } from "./services/serviceStore";
import { taskJournal } from "./tasks/taskJournal";
import { SETTINGS_TABS, SettingsPage } from "./settings/SettingsPage";
import { UpdatePrompt } from "./updates/UpdatePrompt";
import { ConfirmRemove } from "./ui/ConfirmRemove";
import { StrategyPanel } from "./strategy/StrategyPanel";
import { startMobileBridge } from "./mobile/mobileBridge";
import { modStore } from "./mods/modStore";
import { normPath, parseMergedWorktrees, pollCommand } from "./projects/worktreePrs";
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
import { hasModKey, isMac, platform } from "./platform/platform";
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
import { BrandGradient, Icon } from "./ui/icons";

interface Tab {
  id: string;
  name: string;
  cwd: string;
  controller: ShellController;
  /** Set when this project is an isolated git worktree: which repo to clean up
   *  on close, and which project it was branched from (for nested display). */
  worktree?: { repoRoot: string; parentId: string };
}

/** A worktree that exists in the repo but isn't open as a tab. */
export interface WorktreeRef {
  path: string;
  name: string;
  /** Branch it has checked out — the reason the base repo can't check it out. */
  branch: string;
  repoRoot: string;
  parentId: string;
}

interface SavedProject {
  id: string;
  name: string;
  cwd: string;
  worktree?: { repoRoot: string; parentId: string };
}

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
/** A folded sidebar's rail (w-11), and the work panel's floor before a sidebar
 *  folds to give it room: below about 480px the feed wraps every few words. */
const RAIL_PX = 44;
const WORK_MIN = 480;
/** The outer p-2 padding plus the two resize handles. */
const CHROME_PX = 40;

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
  const [paletteOpen, setPaletteOpen] = useState(false);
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

  // Folding a sidebar into a rail: by hand (remembered), or on its own while the
  // window is too narrow for three columns, orchestrator first. Only the display
  // changes; widening the window brings a column back at its saved width.
  const [folded, setFolded] = useState<Record<keyof PanelWidths, boolean>>(() => ({
    projects: false,
    orchestrator: false,
    ...loadJSON<Partial<Record<keyof PanelWidths, boolean>>>(KEY.folded, {}),
  }));
  useEffect(() => { saveJSON(KEY.folded, folded); }, [folded]);
  const fold = useMemo<Record<keyof PanelWidths, boolean>>(() => {
    const f = { ...folded };
    const work = () =>
      winW - CHROME_PX - (f.projects ? RAIL_PX : layout.projects) - (f.orchestrator ? RAIL_PX : layout.orchestrator);
    if (!f.orchestrator && work() < WORK_MIN) f.orchestrator = true;
    if (!f.projects && work() < WORK_MIN) f.projects = true;
    return f;
  }, [winW, folded, layout.projects, layout.orchestrator]);
  /** Whether unfolding this sidebar would leave the work panel room. */
  const canUnfold = (id: keyof PanelWidths) =>
    winW - CHROME_PX - layout[id] - (id === "projects" ? (fold.orchestrator ? RAIL_PX : layout.orchestrator) : (fold.projects ? RAIL_PX : layout.projects)) >= WORK_MIN;
  // A folded sidebar opened from its rail, over the work panel.
  const [peek, setPeek] = useState<keyof PanelWidths | null>(null);
  const peekRef = useRef<HTMLDivElement>(null);
  useDismiss(peek !== null, peekRef, () => setPeek(null));
  useEffect(() => { if (peek && !fold[peek]) setPeek(null); }, [peek, fold]);

  const eff = useMemo<PanelWidths>(() => {
    // The work panel keeps a readable column of text and nothing more; below
    // this the sides start giving way instead. It is deliberately small so a
    // user who wants the feed narrow can drag the sides over it.
    const CENTER_MIN = 180;
    const avail = winW - CHROME_PX;
    let l = fold.projects ? RAIL_PX : layout.projects;
    let r = fold.orchestrator ? RAIL_PX : layout.orchestrator;
    const over = l + r + CENTER_MIN - avail;
    if (over > 0) {
      const side = l + r;
      l = Math.max(150, l - (over * l) / side);
      r = Math.max(220, r - (over * r) / side);
    }
    // A folded sidebar opens over the work panel at its saved width, as wide as
    // the window allows.
    const opened = (w: number) => Math.min(w, Math.max(160, winW - 120));
    return {
      projects: Math.round(fold.projects ? opened(layout.projects) : l),
      orchestrator: Math.round(fold.orchestrator ? opened(layout.orchestrator) : r),
    };
  }, [winW, layout.projects, layout.orchestrator, fold]);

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

  // Back and Forward (title bar): every project shown is recorded, in memory
  // only. Back and Forward set the history first, so recording the project
  // they land on changes nothing.
  const [nav, setNav] = useState<NavHistory>(EMPTY_NAV);
  useEffect(() => {
    if (active.id !== initial.sessionId) setNav((h) => visit(h, active.id));
  }, [active.id, initial.sessionId]);
  const isOpenProject = (id: string) => id !== initial.sessionId && tabs.some((t) => t.id === id);
  const goNav = (dir: -1 | 1) => {
    const h = step(nav, dir, isOpenProject);
    if (h) { setNav(h); setActiveId(h.ids[h.at]); }
  };
  const navName = (dir: -1 | 1) => {
    const id = target(nav, dir, isOpenProject);
    return tabs.find((t) => t.id === id)?.name ?? null;
  };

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
    const seen = new Set<string>();
    const unique = saved.filter((p) => p.cwd && !seen.has(p.cwd) && (seen.add(p.cwd), true));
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
    const seen = new Set<string>();
    const saved: SavedProject[] = tabs
      .filter((t) => t.id !== initial.sessionId && t.cwd && !seen.has(t.cwd) && (seen.add(t.cwd), true))
      .map((t) => ({ id: t.id, name: t.name, cwd: t.cwd, worktree: t.worktree }));
    saveJSON(KEY.projects, saved);
  }, [tabs, hydrated, initial.sessionId]);

  const newProject = async () => {
    const folder = await open({ directory: true, multiple: false, title: "Pick a project folder" });
    if (typeof folder !== "string") return;
    await openProject(folder);
  };

  /** Open `folder` as a project tab and focus it. Shared by the folder picker
   *  and the test bridge. */
  const openProject = async (folder: string, name = basename(folder)): Promise<Tab> => {
    // Already open? Just focus it instead of spawning a duplicate.
    const existing = tabsRef.current.find((t) => t.cwd === folder);
    if (existing) { setActiveId(existing.id); return existing; }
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
    return adoptWorktree(wtPath, dirName, repoRoot, src.id);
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
    const existing = tabsRef.current.find(
      (t) => t.cwd.replace(/\\/g, "/").toLowerCase() === wtPath.replace(/\\/g, "/").toLowerCase(),
    );
    if (existing) return existing;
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
    setTabs((t) => {
      const arr = [...t];
      let idx = arr.findIndex((x) => x.id === parentId);
      if (idx < 0) { arr.push(tab); return arr; }
      idx += 1;
      while (idx < arr.length && arr[idx].worktree?.parentId === parentId) idx += 1;
      arr.splice(idx, 0, tab);
      return arr;
    });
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
      const found: Record<string, WorktreeRef[]> = {};
      for (const root of roots) {
        let out = "";
        try {
          out = await captureOut(root.cwd, listWorktreesScript());
        } catch {
          continue; // not a repo (or git unavailable) — nothing to surface
        }
        const list: WorktreeRef[] = [];
        // Porcelain: blank-line separated records, "worktree <path>" + "branch <ref>".
        // The first record is always the main checkout; every other one is a
        // worktree, wherever it lives. Matching on "/.octoshell/worktrees/" missed
        // sibling roots (`<repo>--wt/…`) and the ones agents make with plain git.
        const records = out.split(/\r?\n\r?\n/);
        for (const rec of records.slice(1)) {
          const path = rec.match(/^worktree (.+)$/m)?.[1]?.trim().replace(/\\/g, "/");
          if (!path) continue;
          const open = tabs.some((t) => t.cwd.replace(/\\/g, "/").toLowerCase() === path.toLowerCase());
          if (open) continue;
          list.push({
            path,
            name: path.split("/").pop() || path,
            branch: rec.match(/^branch (.+)$/m)?.[1]?.replace("refs/heads/", "").trim() ?? "",
            repoRoot: root.cwd.replace(/\\/g, "/"),
            parentId: root.id,
          });
        }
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
  }, [tabs]);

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
    | { kind: "unopened"; path: string; name: string; repoRoot: string; parentId: string }
    | null
  >(null);

  /** Close a project tab. A worktree tab asks first, because saying yes deletes
   *  the checkout: `git worktree remove --force` plus a recursive delete take
   *  uncommitted work with them. Everything else closes straight away. */
  const closeProject = (id: string) => {
    if (tabs.length <= 1) return;
    const tab = tabs.find((t) => t.id === id);
    if (tab?.worktree) {
      setPendingRemove({ kind: "tab", id, name: tab.name });
      return;
    }
    closeProjectNow(id, false);
  };

  const closeProjectNow = (id: string, deleteFromDisk: boolean) => {
    if (tabs.length <= 1) return; // never close the last project
    const tab = tabs.find((t) => t.id === id);
    // Tear the shell down FIRST: on Windows a running pty holds the worktree dir
    // as its cwd, so `git worktree remove` would block until the process exits.
    tab?.controller.forget();
    tab?.controller.dispose();
    // Isolated worktree → remove it from git AND sweep the folder (best-effort,
    // off the UI thread) — see removeWorktreeScript for why both.
    // Never sweep a directory another tab is still sitting in. Removal is
    // `--force` plus `rm -rf`, so closing one of several tabs that share a
    // worktree would delete the checkout out from under the others, taking any
    // uncommitted work with it. Duplicate tabs can no longer be created, but ones
    // made before that fix are restored from storage, so the check has to stay.
    const sharedByOther =
      !!tab && tabs.some((t) => t.id !== tab.id && t.cwd.toLowerCase() === tab.cwd.toLowerCase());
    // Its servers go with it. A worktree whose folder is about to be deleted
    // loses all of them: anything still serving from it is broken anyway and only
    // holds RAM and a port. A plain project, or a worktree whose folder is kept,
    // keeps the servers you started yourself (the Services panel still lists
    // them) and drops the ones an agent or QA started for it.
    if (tab?.cwd && !sharedByOther) {
      const stopped = serviceStore.stopUnder(tab.cwd, {
        onlyStartedFor: !(tab.worktree && deleteFromDisk),
        keepUnder: tabs.filter((t) => t.id !== tab.id).map((t) => t.cwd),
      });
      // A worktree kept on disk loses its framework caches (one `.next-e2e` ran to
      // 862 MB): the next build makes them again, and the checkout stays. Not
      // while a server you started still serves from it, nor once the folder is
      // open in a tab again (reopened while the servers were stopping).
      if (tab.worktree && !deleteFromDisk) {
        const root = normPath(tab.cwd);
        const under = (p: string) => normPath(p) === root || normPath(p).startsWith(`${root}/`);
        void stopped.then(() => {
          const serving = serviceStore.getSnapshot().some((s) => s.status !== "exited" && under(s.cwd));
          const reopened = tabsRef.current.some((t) => t.id !== tab.id && under(t.cwd));
          if (!serving && !reopened) capture(tab.cwd, removeBuildDirsScript()).catch(() => {});
        });
      }
    }
    if (tab?.worktree && !sharedByOther && deleteFromDisk) {
      capture(tab.worktree.repoRoot, removeWorktreeScript(tab.cwd)).catch(() => {});
      // The folder is gone, so is the journal of what was done in it.
      taskJournal.clear(tab.cwd);
    }
    setTabs((prev) => {
      if (prev.length <= 1) return prev;
      const remaining = prev.filter((t) => t.id !== id);
      if (id === activeId && !remaining.some((t) => t.id === activeId)) {
        setActiveId(remaining[remaining.length - 1].id);
      }
      return remaining;
    });
  };

  // Auto-clean (Settings → Workspace = "onMerge"): periodically ask GitHub whether
  // each worktree's PR has merged/closed and, if so, remove the worktree. Reads via
  // refs so the long-lived interval always sees the latest tabs/close handler.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // The auto-clean poll calls the immediate form: those worktrees are already
  // merged and the user opted into having them swept, so a dialog per repository
  // every five minutes would be the opposite of what they asked for.
  const closeProjectRef = useRef(closeProjectNow);
  closeProjectRef.current = closeProjectNow;
  // The chain below exists only while there is something it could sweep.
  const autoCleanPending = useSettings().workspace.autoClean === "onMerge" && tabs.some((t) => t.worktree);
  useEffect(() => {
    if (!autoCleanPending) return;
    const tick = async () => {
      if (settingsStore.getSnapshot().workspace.autoClean !== "onMerge") return;
      // Only while OctoShell is the window you are actually looking at (the
      // chain below waits for focus). The test bridge's shorter period skips
      // that: a test build sits behind other windows.
      //
      // `gh` occasionally starts a second `gh` (a token refresh, seen once after
      // hours idle), whose `tzutil` child allocates its own console -- and on a
      // machine with Windows Terminal as the default terminal application, that
      // opens a real terminal window for a moment. One `gh` every five minutes
      // makes that rare, but rare is not never, and the moment it lands over a
      // full-screen game is the moment it is worst. Nothing here is time
      // critical: it decides when an already-finished worktree leaves the
      // sidebar, which nobody is waiting on while looking at something else.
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
          if (finished.has(normPath(t.cwd))) closeProjectRef.current(t.id, true);
        }
      }
    };
    // Five minutes rather than two: this only decides when a finished worktree
    // disappears, and every tick costs two subprocesses per repository. One
    // timeout at a time, armed again after each check, and only while a
    // worktree could be swept. Out of focus the chain stops at its next turn,
    // and focus arms it again for whatever is left of the period (at once, if
    // it's overdue). The period is read each time it's armed, so a test's
    // `debug_set autoCleanMs` applies from the next arming (focus, a check, or
    // a worktree opening or closing).
    const period = () => debugOverrides.autoCleanMs ?? 300_000;
    let alive = true;
    let last = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(run, Math.max(0, last + period() - Date.now()));
    };
    const run = async () => {
      timer = undefined;
      if (!debugOverrides.autoCleanMs && (document.hidden || !document.hasFocus())) return; // focus re-arms
      last = Date.now();
      try { await tick(); } finally { if (alive) arm(); }
    };
    const onFocus = () => { if (timer === undefined) arm(); };
    window.addEventListener("focus", onFocus);
    arm();
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [autoCleanPending]);

  // Workspace keyboard shortcuts: Ctrl+… on Windows/Linux, ⌘… on macOS. The
  // list on Settings > Shortcuts (settings/shortcuts.ts) names each of them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The title bar's keys (round 11). Windows and Linux leave Alt+arrows,
      // Ctrl+K and Ctrl+B to a terminal's shell, and never use Ctrl+[, which
      // is Escape there. ⌘⌥B prints "∫" on a Mac, hence the key code.
      const mac = isMac();
      const bar: BarKey | null =
        !mac && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")
          ? (e.key === "ArrowLeft" ? "back" : "forward")
          : !hasModKey(e) || e.shiftKey ? null
          : mac && !e.altKey && (e.key === "[" || e.code === "BracketLeft") ? "back"
          : mac && !e.altKey && (e.key === "]" || e.code === "BracketRight") ? "forward"
          : !e.altKey && e.key.toLowerCase() === "k" ? "find"
          : (mac ? e.code === "KeyB" : e.key.toLowerCase() === "b") ? (e.altKey ? "orchestrator" : "projects")
          : null;
      if (bar && !mac && (e.target instanceof Element ? e.target : document.activeElement)?.closest(".xterm")) return;
      if (!bar && !hasModKey(e)) return;
      const slash = e.key === "/" || e.code === "Slash";
      // Behind Settings, onboarding or a dialog these would act on a page the
      // user can't see (⌘W closed the project behind Settings). They're still
      // taken, so a key meant for the window never reaches the field in focus.
      if (settingsOpen || onboarding || modalOpen()) {
        if (slash || /^[twj1-9]$/.test(e.key) || (e.shiftKey && /^k$/i.test(e.key)) || (bar && hasModKey(e))) e.preventDefault();
        return;
      }
      if (bar) {
        e.preventDefault();
        barKey.current(bar);
        return;
      }
      if (slash) {
        e.preventDefault();
        setSettingsInit({ tab: "keyboard" });
        setSettingsOpen(true);
        return;
      }
      if (e.key === "t") { e.preventDefault(); void newProject(); }
      else if (e.key === "w") { e.preventDefault(); closeProject(activeId); }
      else if (e.shiftKey && (e.key === "K" || e.key === "k")) { e.preventDefault(); active.controller.clear(); }
      else if (e.key === "j" && !e.shiftKey) {
        // Shell ⇄ Agent for the active tab, from anywhere in the window except
        // the orchestrator column (its root is the window's one <aside>), where
        // flipping a tab you aren't typing in was a surprise.
        const from = e.target instanceof Element ? e.target : document.activeElement;
        if (from?.closest("aside")) return;
        e.preventDefault();
        flipMode();
      }
      else if (/^[1-9]$/.test(e.key)) {
        // Count projects only: the scratch session at tabs[0] is never shown,
        // so counting it made ⌘2 open the first project and hid the ninth.
        const i = Number(e.key) - 1;
        if (i < projects.length) { e.preventDefault(); setActiveId(projects[i].id); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeId, settingsOpen, onboarding]);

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
  const openProjectRef = useRef(openProject);
  openProjectRef.current = openProject;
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
      });
    });
    return () => { gone = true; stop?.(); };
  }, [hydrated, initial.sessionId]);


  // The fold button in a sidebar's header: fold an open column into its rail,
  // or, when it's open over the work panel from a rail, keep it open again if
  // the window has room for it.
  const foldControl = (id: keyof PanelWidths) => {
    const side = columns.indexOf(id) < columns.indexOf("work") ? ("left" as const) : ("right" as const);
    return !fold[id]
      ? { folded: false, side, onClick: () => setFolded((f) => ({ ...f, [id]: true })) }
      : folded[id] && canUnfold(id)
      ? { folded: true, side, onClick: () => { setFolded((f) => ({ ...f, [id]: false })); setPeek(null); } }
      : undefined;
  };

  // The title bar (round 11): its layout toggles, the keys the window's
  // shortcut handler hands it, and the command palette's rows, built only
  // while the palette is open.
  type BarKey = "back" | "forward" | "find" | BarPart;
  const flipMode = () => active.controller.setMode(active.controller.getSnapshot().mode === "agent" ? "shell" : "agent");
  // Projects and the orchestrator fold or unfold as their header button does;
  // folded on their own (no room), they open over the work panel instead.
  const togglePart = (part: BarPart) => {
    if (part === "strategy") setStrategyOpen((o) => !o);
    else if (peek === part) setPeek(null);
    else (foldControl(part)?.onClick ?? (() => setPeek(part)))();
  };
  const barPanel = (id: keyof PanelWidths) => ({
    shown: !fold[id] || peek === id,
    peeking: peek === id,
    side: columns.indexOf(id) < columns.indexOf("work") ? ("left" as const) : ("right" as const),
  });
  const barKey = useRef<(k: BarKey) => void>(() => {});
  barKey.current = (k) =>
    k === "back" ? goNav(-1) : k === "forward" ? goNav(1) : k === "find" ? setPaletteOpen(true) : togglePart(k);
  const paletteItems = (): { projects: PaletteItem[]; commands: PaletteItem[] } => {
    // A pick shows its result, so it closes Settings if the palette was opened
    // over it; a Settings section opens it again on that section.
    const pick = (run: (text?: string) => void) => (text?: string) => { setSettingsOpen(false); run(text); };
    const openSettings = (tab: string | null) => () => { setSettingsInit(tab ? { tab } : null); setSettingsOpen(true); };
    const nameOf = (id: string) => tabs.find((t) => t.id === id)?.name ?? "a project";
    const back = navName(-1);
    const forward = navName(1);
    const projectsShown = barPanel("projects").shown;
    const orchestratorShown = barPanel("orchestrator").shown;
    return {
      // chats join when feat/projects merges
      projects: projects.map((t, i) => ({
        id: t.id,
        label: t.name,
        detail: t.worktree ? `worktree of ${nameOf(t.worktree.parentId)}` : gitStats.get(t.id)?.branch || undefined,
        icon: t.worktree ? "worktree" : "folder",
        brand: !!t.worktree,
        keys: i < 9 ? `Mod+${i + 1}` : undefined,
        run: pick(() => setActiveId(t.id)),
      })),
      commands: [
        { id: "new", label: "New project", icon: "folder-plus", keys: shortcutKeys("Open a project"), run: pick(() => void newProject()) },
        { id: "worktree", label: "New worktree", detail: `off ${active.name}`, icon: "worktree", brand: true, ask: "Branch name for the new worktree", run: pick((b) => { if (b) void newWorktree(b); }) },
        { id: "close", label: "Close this project", icon: "x", keys: shortcutKeys("Close this project"), run: pick(() => closeProject(activeId)) },
        { id: "mode", label: "Shell or Agent for this tab", icon: "shell", keys: shortcutKeys("Shell or Agent for this tab"), run: pick(flipMode) },
        { id: "clear", label: "Clear this tab's feed", icon: "eraser", keys: shortcutKeys("Clear this tab's feed"), run: pick(() => active.controller.clear()) },
        { id: "settings", label: "Open Settings", icon: "settings", run: openSettings(null) },
        ...SETTINGS_TABS.map((t): PaletteItem => ({
          id: `settings:${t.id}`,
          label: t.label,
          detail: "Settings",
          icon: "settings",
          keys: t.id === "keyboard" ? shortcutKeys("This page") : undefined,
          run: openSettings(t.id),
        })),
        { id: "strategy", label: strategyOpen ? "Close Strategy" : "Open Strategy", icon: "strategy", run: pick(() => togglePart("strategy")) },
        { id: "projects", label: projectsShown ? "Fold Projects" : "Show Projects", icon: "panel-left", keys: PROJECTS_KEYS, run: pick(() => togglePart("projects")) },
        { id: "orchestrator", label: orchestratorShown ? "Fold the orchestrator" : "Show the orchestrator", icon: "panel-right", keys: ORCHESTRATOR_KEYS, run: pick(() => togglePart("orchestrator")) },
        { id: "back", label: "Back", detail: back ? `to ${back}` : "nowhere to go yet", icon: "arrow-left", keys: BACK_KEYS, run: pick(() => goNav(-1)) },
        { id: "forward", label: "Forward", detail: forward ? `to ${forward}` : "nowhere to go yet", icon: "arrow-right", keys: FORWARD_KEYS, run: pick(() => goNav(1)) },
      ],
    };
  };

  // Each column's content, by id. Built here rather than inline in the loop so
  // the JSX below is the layout and nothing else.
  const panels: Record<ColumnId, React.ReactNode> = {
    projects: (
      <ProjectSidebar
        tabs={projects.map((t) => ({ id: t.id, name: t.name, parentId: t.worktree?.parentId, controller: t.controller }))}
        activeId={active.id}
        onSelect={setActiveId}
        onClose={closeProject}
        onNew={newProject}
        onNewWorktree={newWorktree}
        onOpenSettings={() => { setSettingsInit(null); setSettingsOpen(true); }}
        onOpenProjectScripts={(cwd) => { setSettingsInit({ tab: "projects", focusCwd: cwd }); setSettingsOpen(true); }}
        onManualTesting={(id) => void startManualTesting(id)}
        unopened={unopened}
        onOpenWorktree={async (w) => {
          const tab = await adoptWorktree(w.path, w.name, w.repoRoot, w.parentId);
          setActiveId(tab.id);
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
        fold={foldControl("projects")}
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
        onCloseProject={closeProject}
        onOpenStrategy={() => setStrategyOpen(true)}
        width={eff.orchestrator}
        fold={foldControl("orchestrator")}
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
      EDGE_PX + ids.reduce((n, id) => n + (id === "work" ? 0 : fold[id] ? RAIL_PX : eff[id]) + HANDLE_PX, 0);
    return columns.indexOf("work") < orchAt
      ? { left: EDGE_PX, right: px(columns.slice(orchAt)) }
      : { left: px(columns.slice(0, orchAt + 1)), right: EDGE_PX };
  })();

  // A sidebar column. Folded, it shows its rail, and the column itself opens
  // from the rail over the work panel on its own side, resizable from its inner
  // edge. Either way the column sits at the same place in the tree, so folding
  // never remounts it (the orchestrator's turn lives in it).
  const renderSide = (id: keyof PanelWidths, side: "left" | "right") => {
    const railTabs = projects.map((t) => ({ id: t.id, name: t.name, parentId: t.worktree?.parentId, controller: t.controller }));
    const open = () => setPeek((p) => (p === id ? null : id));
    const [min, max] = WIDTH_BOUNDS[id];
    const isFolded = fold[id];
    return (
      <>
        {isFolded &&
          (id === "projects" ? (
            <ProjectsRail tabs={railTabs} activeId={active.id} side={side} onSelect={setActiveId} onOpen={open} />
          ) : (
            <OrchestratorRail tabs={railTabs} side={side} onOpen={open} />
          ))}
        <div
          ref={isFolded && peek === id ? peekRef : undefined}
          className={
            // A real box, not `display: contents`: checkVisibility() reports a
            // contents box as hidden, so the test bridge would skip the column.
            !isFolded
              ? "flex min-h-0 shrink-0"
              : `absolute inset-y-2 z-30 rounded-xl shadow-2xl ${peek === id ? "flex" : "hidden"} ${
                  side === "left" ? "left-2 flex-row" : "right-2 flex-row-reverse"
                }`
          }
        >
          {panels[id]}
          {isFolded && (
            <ResizeHandle
              onDrag={(dx) => setLayout((l) => ({ ...l, [id]: clamp(l[id] + (side === "left" ? dx : -dx), min, max) }))}
              onReset={() => setLayout((l) => ({ ...l, [id]: DEFAULT_WIDTHS[id] }))}
            />
          )}
        </div>
      </>
    );
  };

  return (
    <div className="flex h-full flex-col">
      <ThemeApplier />
      <BrandGradient />
      {onboarding && <OnboardingOverlay onDone={() => setOnboarding(false)} />}
      {!onboarding && preloading && <StartupOverlay progress={preloadProgress} count={tabs.length} />}
      <Titlebar
        project={projects.length ? { name: active.name, branch: gitStats.get(active.id)?.branch ?? "" } : null}
        back={navName(-1)}
        forward={navName(1)}
        // Like a palette pick, a bar control shows its result, so it closes
        // Settings rather than act on the page hidden behind it.
        onNav={(d) => { setSettingsOpen(false); goNav(d); }}
        panels={{ projects: barPanel("projects"), orchestrator: barPanel("orchestrator"), strategy: strategyOpen }}
        onToggle={(p) => { setSettingsOpen(false); togglePart(p); }}
        paletteOpen={paletteOpen}
        onFind={() => setPaletteOpen((o) => !o)}
        palette={paletteOpen && <CommandPalette {...paletteItems()} onClose={() => setPaletteOpen(false)} />}
      />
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
              {id === "work" ? panels.work : renderSide(id, i < columns.indexOf("work") ? "left" : "right")}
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
              // A new section asked for while it's open (from the palette)
              // opens on that section.
              key={settingsInit?.tab}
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
            message="The project closes either way. What happens to the checkout is up to you."
            diskOption={{
              label: "Delete the worktree from disk too",
              hint: "Runs git worktree remove --force and deletes the folder. Anything in there that is not committed is gone. Unticked, the worktree stays on disk and you can open it again later.",
            }}
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={(fromDisk) => {
              const { id } = pendingRemove;
              setPendingRemove(null);
              closeProjectNow(id, fromDisk);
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
      <Icon name="orchestrator" brand className="h-12 w-12 animate-spin [animation-duration:2.4s] motion-reduce:animate-none" />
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
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-edge bg-card text-muted">
        <Icon name="folder" className="h-7 w-7" />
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
        className="inline-flex items-center gap-2 rounded-lg bg-accent/25 px-4 py-2 text-sm font-semibold text-gray-100 transition-colors hover:bg-accent/35"
      >
        <Icon name="plus" className="h-4 w-4" />
        Add your first project
      </button>
      <p className="text-xs text-muted">Any folder works. A git repository gets worktrees too.</p>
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
  const { blocks, cwd, busy, input, altScreen, interacting, mode, agentBusy, agentOrchestrated, agentModel, agentEffort, agentThought, agentStartedAt, agentLastEventAt, agentActivity, agentProvider, agentConfigDir, agentProgress, agentApproval, agentMcp } = useShell(controller);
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
            its planned steps. With no plan it shows one short hint instead of
            sitting empty, at the trace's height so the feed doesn't move when a
            plan arrives. */}
        <div className="flex min-h-[1.9rem] min-w-0 flex-1 flex-col justify-center">
          {agentProgress && agentProgress.length > 0 ? (
            <TraceProgress steps={agentProgress} busy={agentBusy} />
          ) : (
            <FrameHint />
          )}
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
        agentMcp={agentMcp}
        agentApproval={agentApproval}
      />
      </>
      )}
      </div>
    </section>
  );
});
