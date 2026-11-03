import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { forgetSession, ShellController, storeAgentConfigDir, storedAgent } from "./shell/ShellController";
import { sandboxLoginCommandFor } from "./agents/providers";
import { useShell } from "./shell/useShell";
import { Feed, pendingMountCount, setMountBudget } from "./blocks/Feed";
import { ReviewPanel, ReviewSwitch, useReview, type CenterView } from "./review/ReviewView";
import { InputBar } from "./blocks/InputBar";
import { AiSidebar } from "./ai/AiSidebar";
import { sessionRegistry, turnRecorderDeps } from "./orchestrator/engineDeps";
import { startTurnRecorder, type TurnRecorder } from "./memory/turnRecorder";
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
import { RestartServers } from "./services/RestartServers";
import { StrategyPanel } from "./strategy/StrategyPanel";
import { startMobileBridge } from "./mobile/mobileBridge";
import { modStore } from "./mods/modStore";
import { normPath, parseFinishedWorktrees, pollCommand } from "./projects/worktreePrs";
import { findByCwd, findByPath, insertWorktreeTab, parseUnopened, samePath, toSaved } from "./projects/tabList";
import type { SavedProject, WorktreeRef } from "./projects/tabList";
import {
  addClosed,
  allTabIds,
  closedRows,
  closeGroup,
  dropFromClosed,
  findClosedByPath,
  removeGroup,
  takeClosed,
} from "./projects/closedProjects";
import type { ClosedProject, ClosedRow } from "./projects/closedProjects";
import { sessionStore } from "./sessions/sessionStore";
import {
  activeAfterClose,
  activeAfterSwitch,
  cwdsInOpenSessions,
  openToSave,
  forgetAfterLateBuild,
  tabsFromRow,
  tabToBuild,
  worktreeInUseElsewhere,
  type Owned,
} from "./sessions/sessionTabs";
import type { SessionProjects } from "./sessions/sessionTypes";
import {
  accountKind,
  accountKindFor,
  settingsStore,
  useSettings,
  type ColumnId,
} from "./settings/settingsStore";
import { KEY, loadJSON, saveJSON } from "./util/persist";
import { DRAFT, dropDraft, saveDraft } from "./util/drafts";
import { launchMode, launchPlace, setPlaceTabs } from "./util/place";
import { agentQueue } from "./agents/agentQueue";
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
import { keptReason, parseWorktreeRemoval, sweepSteps } from "./platform/worktreeRemoval";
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
  /** Built the first time the tab is shown, or when an action needs it (Task
   *  4.3b). Until then the tab is its row's data and costs nothing else. */
  controller?: ShellController;
  /** Set when this project is an isolated git worktree: which repo to clean up
   *  on close, and which project it was branched from (for nested display). */
  worktree?: { repoRoot: string; parentId: string };
  /** The chat that owns this tab (Task 4.3). The home scratch tab belongs to
   *  none: "" here, and it never shows as a project. */
  session: string;
}

/** A tab whose controller is built. */
type BuiltTab = Tab & { controller: ShellController };
const isBuilt = (t: Tab): t is BuiltTab => !!t.controller;

/** A tab as a chat's projects store it. */
const savedOf = (t: Tab): SavedProject => ({ id: t.id, name: t.name, cwd: t.cwd, worktree: t.worktree });

/** "2 open worktrees", "1 closed worktree". */
const worktreeCount = (n: number, kind: string) => `${n} ${kind} worktree${n === 1 ? "" : "s"}`;
/** The Remove dialogs' option for a repo's worktree folders: ticked, and each
 *  folder still gets the safe-delete check. */
const worktreeDiskOption = (n: number) => ({
  label: n === 1 ? "Delete its worktree folder too" : "Delete their worktree folders too",
  hint:
    (n === 1
      ? "Deleted only when nothing in it is uncommitted and every commit is on origin. Otherwise it stays on disk and OctoShell says why."
      : "Each one is deleted only when nothing in it is uncommitted and every commit is on origin. Otherwise it stays on disk and OctoShell says why.") +
    " The repo folder always stays.",
});

/** The chat in front, read now (a switch from the registry lands before React renders it). */
const frontId = (): string => sessionStore.getSnapshot().foregroundId ?? "";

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
        // A tab not built yet was touched by nobody (4.3b).
        (t) => t.id === activeRef.current || !!t.controller?.getSnapshot().touched,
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
  /** The home scratch tab: built, in no chat, never shown as a project. */
  const homeRef = useRef<BuiltTab>({ id: initial.sessionId, name: "home", cwd: "", controller: initial, session: "" });
  const home = homeRef.current;
  // Every tab App holds, in every chat that came to the front, plus the home
  // scratch tab first. A chat's tabs come in as data from its row the first
  // time it comes to the front (Task 4.3); a tab's controller is built when the
  // tab is first shown or an action needs it, and stays after that (4.3b).
  // Only the chat in front renders its tabs.
  const [tabs, setTabs] = useState<Tab[]>([home]);
  const [activeId, setActiveIdState] = useState(initial.sessionId);
  /** The chat in front. App re-renders when it changes, not when another
   *  chat's row does (a background chat's status re-renders nothing here). */
  const fgId = useSyncExternalStore(sessionStore.subscribe, frontId);
  /** The tabs App holds by id, built or not, current at once (state lags a
   *  render): who owns a tab, and what is open in a chat, for code that runs
   *  between renders. */
  const liveRef = useRef(new Map<string, Tab>());
  /** Builds in flight by tab id, so two callers share one controller. */
  const buildingRef = useRef(new Map<string, Promise<BuiltTab | null>>());
  /** Tab ids App forgot for good (Remove, a Closed row dropped, a chat
   *  deleted). A build that finishes late forgets only these again. Ids are
   *  never reused, so the set only grows, by one id per removed tab. */
  const forgottenRef = useRef(new Set<string>());
  /** Forget tab `id`'s stored history and keys, and remember that it was. */
  const forget = (id: string) => {
    forgottenRef.current.add(id);
    forgetSession(id);
  };
  /** Chats whose tabs are being loaded from their row, and the ones that are
   *  done. Only a done chat's projects are saved, so a half-loaded chat can
   *  never overwrite its row with fewer tabs. */
  const builtRef = useRef(new Map<string, Promise<void>>());
  const readyRef = useRef(new Set<string>());
  const [readyVer, setReadyVer] = useState(0);
  /** Chats deleted while their tabs were being built. */
  const deletedRef = useRef(new Set<string>());
  /** The stored chats are read (no project edit lands before that). */
  const [regReady, setRegReady] = useState(false);
  /** The registry's start, for code that must not run before it is done. */
  const startedRef = useRef<Promise<void> | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const hydratedRef = useRef(false);
  // Settings or Strategy open as they were left (System, On launch).
  const [settingsOpen, setSettingsOpen] = useState(() => launchPlace().overlay === "settings");
  // When opening Settings from a deep link (e.g. right-click → Project scripts),
  // which tab to land on and which project row to scroll to / highlight.
  const [settingsInit, setSettingsInit] = useState<{ tab: string; focusCwd?: string } | null>(() => {
    const { overlay, settingsTab } = launchPlace();
    return overlay === "settings" && settingsTab ? { tab: settingsTab } : null;
  });
  const [strategyOpen, setStrategyOpen] = useState(() => launchPlace().overlay === "strategy");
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

  // The chat in front's tabs: what the sidebar, the work panel, the
  // orchestrator column and the bridges see. The scratch session that exists
  // before any project is opened belongs to no chat, so it is never here: it
  // points at the home folder and leads nowhere.
  const visible = useMemo(() => (fgId ? tabs.filter((t) => t.session === fgId) : []), [tabs, fgId]);
  const projects = visible;
  /** The chat in front's built tabs: what renders a panel, and what anything
   *  that reads a live controller sees (4.3b). */
  const visibleBuilt = useMemo(() => visible.filter(isBuilt), [visible]);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  /** The chat `visible` was rendered for (the test bridge's switch timing). */
  const visibleOfRef = useRef(fgId);
  visibleOfRef.current = fgId;
  const visibleBuiltRef = useRef(visibleBuilt);
  visibleBuiltRef.current = visibleBuilt;
  // The tab on screen: the one picked in this chat, else the one it had when
  // it was last in front, else its first, else the scratch session. Derived,
  // so a switch never shows a frame of the chat it left.
  const remembered = fgId ? (sessionRegistry.projectsOf(fgId)?.activeTabId ?? null) : null;
  const wantId = visible.some((t) => t.id === activeId)
    ? activeId
    : activeAfterSwitch({ tabIds: visible.map((t) => t.id), activeTabId: remembered });
  /** The chat in front's tab on screen, built or still starting. */
  const shown = wantId ? visible.find((t) => t.id === wantId) : undefined;
  const shownId = shown?.id ?? home.id;
  /** The tab on screen when it is built, else the scratch session: what the
   *  few app-wide actions that need a live shell act on. */
  const active: BuiltTab = shown && isBuilt(shown) ? shown : home;
  // ...and the state and the chat's row follow it.
  useEffect(() => {
    if (shownId === activeId) return;
    setActiveIdState(shownId);
    if (fgId && shownId !== initial.sessionId) sessionRegistry.setActiveTab(fgId, shownId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownId, activeId]);
  // The tab on screen is built if it isn't yet (4.3b): a click, Cmd+1 to 9, a
  // banner, a chat switch or the tab a close moved to. Its panel shows once
  // its shell is up.
  useEffect(() => {
    if (shown && !isBuilt(shown)) void buildTab(shown.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  /** Pick tab `id` in its chat. The chat in front shows it at once; another
   *  chat remembers it for when it comes back. The scratch session is shown
   *  only when the chat in front has nothing. */
  const setActiveId = useCallback((id: string) => {
    const sid = liveRef.current.get(id)?.session;
    if (!sid) {
      setActiveIdState(id);
      return;
    }
    sessionRegistry.setActiveTab(sid, id);
    if (sid === frontId()) setActiveIdState(id);
  }, []);
  /** Show tab `id`, bringing its chat to the front first (a banner click, the
   *  away card). Nothing for a tab that has closed since. */
  const showTab = useCallback((id: string) => {
    const sid = liveRef.current.get(id)?.session;
    if (!sid) return;
    sessionRegistry.setActiveTab(sid, id);
    if (sid === frontId()) setActiveIdState(id);
    else sessionRegistry.setForeground(sid);
  }, []);

  // Notifications ask which tab is showing (a background tab is out of view
  // even in a focused window), and a clicked banner opens the tab it is about,
  // in its own chat, unless that tab has been closed since.
  useEffect(() => { setVisibleTab(shownId); }, [shownId]);
  // The box of the tab being left is written now, if it changed.
  useEffect(() => { const id = active.id; return () => void saveDraft(DRAFT.agent(id)); }, [active.id]);
  useEffect(() => routeNotificationClicks(showTab), [showTab]);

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
    tabs.forEach((t) => { if (t.controller) t.controller.displayName = t.name; });
  }, [tabs]);

  const gitStats = useGitStats(visible, shownId);

  // ...and its branch, from the same poll the sidebar badges use, so a banner
  // can say WHICH worktree wants something. The poll covers the chat in front.
  useEffect(() => {
    visibleBuilt.forEach((t) => t.controller.setBranch(gitStats.get(t.id)?.branch ?? ""));
  }, [visibleBuilt, gitStats]);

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
  const deleteGroup = (groupId: string) => {
    dropDraft(DRAFT.group(groupId));
    setGroupsState((s) => {
      const assign = { ...s.assign };
      for (const k of Object.keys(assign)) if (assign[k] === groupId) delete assign[k];
      return { groups: s.groups.filter((g) => g.id !== groupId), assign };
    });
  };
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

  /** A chat's tabs, built or not, in the order the sidebar shows them. */
  const tabsOf = (sid: string, list: Tab[] = tabsRef.current): Tab[] => list.filter((t) => t.session === sid);
  /** A chat's tabs, built or not, current at once (unordered), for code that awaited. */
  const liveOf = (sid: string): Tab[] => [...liveRef.current.values()].filter((t) => t.session === sid);
  /** Chat `sid`'s tabs, built or not, in the sidebar's order, for code that
   *  acts on them. The chat in front: the rendered list. A chat behind: the
   *  tabs App holds, in its row's order (any the row doesn't list yet go
   *  last). A chat behind can be loaded and acted on with no render in
   *  between (the test bridge's `session` arg), and the rendered list doesn't
   *  have its tabs yet then. */
  const heldTabs = (sid: string): Tab[] => {
    if (sid === frontId()) return tabsOf(sid);
    const order = sessionRegistry.projectsOf(sid)?.projects.open.map((t) => t.id) ?? [];
    const at = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
    return liveOf(sid).sort((x, y) => at(x.id) - at(y.id));
  };
  /** App holds a tab: it belongs to `tab.session` from now on. */
  const own = <T extends Tab>(tab: T): T => {
    liveRef.current.set(tab.id, tab);
    return tab;
  };

  // Projects that were closed, not removed, per chat: their tabs keep their
  // ids, so a reopen brings back the history and the agent session stored
  // under them. Each chat's list lives in its row; App holds the ones of the
  // chats whose tabs it built. The ref moves at once, the counter re-renders.
  const closedRef = useRef(new Map<string, ClosedProject[]>());
  const [closedVer, setClosedVer] = useState(0);
  const closedOf = (sid: string): ClosedProject[] => closedRef.current.get(sid) ?? [];

  /** Every chat with its projects: App's own for the chats whose tabs it
   *  holds, the stored rows for the rest (sessionTabs.ts reads these). */
  const ownedNow = (): Owned[] =>
    sessionRegistry.owned().map((o) =>
      readyRef.current.has(o.id) ? { id: o.id, projects: { open: liveOf(o.id).map(savedOf), closed: closedOf(o.id) } } : o,
    );

  /** Load chat `sid`'s tabs from its row, once: each tab as data, under its
   *  id, with no controller (4.3b). Nothing starts here; `showSession` and
   *  `buildTab` start a tab when it is shown or needed. */
  const loadSession = (sid: string): Promise<void> => {
    const have = builtRef.current.get(sid);
    if (have) return have;
    const run = (async () => {
      // A chat's projects are only known once the stored chats are read.
      await startedRef.current;
      const row = sessionRegistry.projectsOf(sid);
      if (!row || deletedRef.current.has(sid)) return;
      const { open, closed } = row.projects;
      // A tab id lives in one chat; never a second entry for it.
      const loaded: Tab[] = tabsFromRow(open, sid, (id) => liveRef.current.has(id));
      for (const t of loaded) own(t);
      closedRef.current.set(sid, closed);
      // What the row holds now, so the first save is only a real change.
      lastSavedRef.current.set(sid, JSON.stringify({ open: toSaved(open, initial.sessionId), closed }));
      // The tabs first, then the mark: any render that sees the chat as done
      // already has its tabs, so the save below never stores fewer.
      if (loaded.length) setTabs((t) => [...t, ...loaded]);
      readyRef.current.add(sid);
      setReadyVer((v) => v + 1);
      setClosedVer((v) => v + 1);
    })();
    builtRef.current.set(sid, run);
    return run;
  };

  /** Chat `sid` comes to the front (launch or a switch): its tabs load, and
   *  only the one it shows is built (H17, B4). A tab that won't start goes to
   *  the chat's Closed list and the next one it would show is tried. */
  const showSession = async (sid: string): Promise<void> => {
    await loadSession(sid);
    for (;;) {
      const row = sessionRegistry.projectsOf(sid);
      if (!row || deletedRef.current.has(sid)) return;
      // In the row's order, which is the sidebar's until the chat's next save.
      const tabIds = row.projects.open.map((t) => t.id).filter((id) => liveRef.current.get(id)?.session === sid);
      const id = tabToBuild({ tabIds, activeTabId: row.activeTabId }, (x) => !!liveRef.current.get(x)?.controller);
      if (!id || (await buildTab(id))) return;
    }
  };

  /** Build tab `id`'s controller, once: its shell starts and `init` reads its
   *  history and agent session by its id. The agent starts on its next turn,
   *  as always. Two callers share one build. A tab that won't start goes to
   *  its chat's Closed list, where a reopen can try again. Null when it isn't
   *  held, or couldn't start. */
  const buildTab = (id: string): Promise<BuiltTab | null> => {
    const t = liveRef.current.get(id);
    if (!t) return Promise.resolve(null);
    if (isBuilt(t)) return Promise.resolve(t);
    const have = buildingRef.current.get(id);
    if (have) return have;
    const run = buildOnce(t);
    buildingRef.current.set(id, run);
    void run.finally(() => {
      if (buildingRef.current.get(id) === run) buildingRef.current.delete(id);
    });
    return run;
  };
  const buildOnce = async (t: Tab): Promise<BuiltTab | null> => {
    let controller: ShellController | null = null;
    try {
      controller = new ShellController(t.id);
      await controller.init(t.cwd);
      // Its history first: a block written before it lands (an action's
      // dispatch) would stop the stored history from loading, and the next
      // save would store the tab without it.
      await controller.historyLoaded();
    } catch (e) {
      console.warn(`start of ${t.cwd} failed`, e);
      controller?.dispose({ save: false });
      if (liveRef.current.get(t.id) === t) {
        commitClosed(t.session, [{ root: savedOf(t), worktrees: [], closedAt: Date.now() }, ...closedOf(t.session)]);
        dropTabs([t.id], t.session);
      }
      return null;
    }
    const now = liveRef.current.get(t.id);
    if (!now || isBuilt(now)) {
      // Closed, removed or its chat deleted while it started (or reopened with
      // its own controller): this one goes, unsaved. A removed tab is
      // forgotten again, since this start may have written keys back. A tab
      // a reopen is bringing back sits in no list meanwhile, so "no one holds
      // it" never means forget (forgetAfterLateBuild).
      controller.dispose({ save: false });
      if (forgetAfterLateBuild(t.id, !!now, forgottenRef.current)) forgetSession(t.id);
      return now && isBuilt(now) ? now : null;
    }
    const built: BuiltTab = { ...now, controller };
    liveRef.current.set(t.id, built);
    setTabs((prev) => prev.map((x) => (x.id === t.id ? built : x)));
    return built;
  };
  /** Build tab `id` of any chat's open projects, loading that chat's tabs
   *  first when App doesn't hold them yet (an orchestrator action in a chat
   *  that never came to the front). */
  const buildAnywhere = async (id: string): Promise<BuiltTab | null> => {
    if (!liveRef.current.has(id)) {
      const sid = sessionRegistry.owned().find((o) => o.projects.open.some((t) => t.id === id))?.id;
      if (!sid) return null;
      await loadSession(sid);
    }
    return buildTab(id);
  };

  // The chat in front gets its tabs once the stored chats are read, and its
  // shown tab is built; the first one done is the app hydrated (the test
  // bridge waits for that).
  useEffect(() => {
    if (!regReady || !fgId) return;
    let gone = false;
    void showSession(fgId).then(() => {
      if (gone) return;
      // A fresh start opens the chat on its first tab, not the one it had.
      if (!hydratedRef.current && launchMode() === "fresh") {
        const first = sessionRegistry.projectsOf(fgId)?.projects.open[0];
        if (first) setActiveId(first.id);
      }
      hydratedRef.current = true;
      setHydrated(true);
    });
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regReady, fgId]);

  // Each loaded chat's projects go to its row when they change (the registry
  // saves it), and the chat in front's open tabs to `octoshell.projects` for a
  // rollback to an older build (risk 11). Deduped by folder, as always. A tab
  // not built yet is saved as stored, in its place (4.3b).
  const lastSavedRef = useRef(new Map<string, string>());
  useEffect(() => {
    if (!hydrated) return;
    for (const sid of readyRef.current) {
      const projects: SessionProjects = { open: openToSave(tabs, sid, initial.sessionId), closed: closedOf(sid) };
      const key = JSON.stringify(projects);
      if (lastSavedRef.current.get(sid) === key) continue;
      lastSavedRef.current.set(sid, key);
      void sessionRegistry.updateProjects(sid, projects);
    }
    // Not before the move into the chats is marked done: until then this list
    // is what the next launch moves, and the chat in front may not hold it all.
    // Nor when the chats couldn't be read from the database: the chat in front
    // is then a stand-in, and this list is the rollback copy of the real one.
    if (fgId && readyRef.current.has(fgId) && sessionRegistry.readFromDb() && loadJSON<boolean>(KEY.sessionsMigrated, false)) {
      saveJSON(KEY.projects, openToSave(tabs, fgId, initial.sessionId));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, closedVer, readyVer, hydrated, fgId, initial.sessionId]);

  /** A line for the user when the chat in front has no tab to put it in (H24
   *  makes an empty chat normal): the empty workspace shows it. Cleared when
   *  the chat in front or its tabs change. */
  const [emptyNote, setEmptyNote] = useState<string | null>(null);
  useEffect(() => setEmptyNote(null), [fgId, visible.length]);
  /** Tell the user `line` (a "# ..." note): in the tab on screen, or on the
   *  empty workspace when the chat in front has no tab. When its tabs are
   *  all still starting, the note waits for the one on screen (4.3b), which
   *  is being built anyway; one that won't start passes it on. */
  const tell = (line: string) => {
    const built = visibleBuiltRef.current;
    const now = built.find((t) => t.id === activeIdRef.current) ?? built[0];
    if (now) {
      now.controller.setInput(line);
      return;
    }
    // Held now (the ref lags a render): a tab that just failed is gone, so
    // passing the note on always ends.
    const tabs = visibleRef.current.filter((t) => liveRef.current.has(t.id));
    const next = tabs.find((t) => t.id === activeIdRef.current) ?? tabs[0];
    if (!next) {
      setEmptyNote(line.replace(/^#\s*/, ""));
      return;
    }
    void buildTab(next.id).then((t) => (t ? t.controller.setInput(line) : tell(line)));
  };
  /** Tell the user `line` in tab `tab`'s input when it is built, else as `tell` does. */
  const sayIn = (tab: Tab | undefined, line: string) => {
    if (tab?.controller) tab.controller.setInput(line);
    else tell(line);
  };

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

  /** Set chat `sid`'s closed list, and forget the tabs that left it for good
   *  (C18). The ref moves at once, so a second call in the same tick sees it. */
  const commitClosed = (sid: string, list: ClosedProject[], dropped: string[] = []) => {
    closedRef.current.set(sid, list);
    setClosedVer((v) => v + 1);
    for (const id of dropped) if (!liveRef.current.has(id)) forget(id);
  };

  /** A closed tab back under its old id, in chat `sid`; `init` reads its
   *  history and agent session by that id. A tab that fails to start is torn
   *  down again. */
  const reviveTab = async (saved: SavedProject, sid: string): Promise<BuiltTab> => {
    // A build of this id still running (closed while it started) disposes when
    // it lands, and that kills the pty and agent keyed by the id. Let it land
    // first so the new controller opens its own after.
    await buildingRef.current.get(saved.id)?.catch(() => null);
    const controller = new ShellController(saved.id);
    try {
      await controller.init(saved.cwd);
      await controller.historyLoaded();
    } catch (e) {
      controller.dispose({ save: false });
      throw e;
    }
    return { id: saved.id, name: saved.name, cwd: saved.cwd, controller, worktree: saved.worktree, session: sid };
  };
  const addRevived = (revived: BuiltTab[]) => {
    for (const t of revived) own(t);
    setTabs((prev) =>
      revived.reduce(
        (acc, tab) => (acc.some((t) => t.id === tab.id) ? acc : tab.worktree ? insertWorktreeTab(acc, tab) : [...acc, tab]),
        prev,
      ),
    );
  };

  /** Start `saved` (an entry's root first) in chat `sid`, add the tabs that
   *  came up, and put the ones that didn't back on its Closed list, so their
   *  history stays reachable. A failed root goes back with the failed worktrees
   *  under it; a failed worktree of a root that came up goes back on its own.
   *  Never rejects. */
  const reviveAll = async (saved: SavedProject[], closedAt: number, sid: string): Promise<BuiltTab[]> => {
    const results = await Promise.allSettled(saved.map((s) => reviveTab(s, sid)));
    const up: BuiltTab[] = [];
    const failed: SavedProject[] = [];
    results.forEach((r, i) => {
      if (r.status === "fulfilled") up.push(r.value);
      else {
        console.warn(`reopen of ${saved[i].cwd} failed`, r.reason);
        failed.push(saved[i]);
      }
    });
    // The chat was deleted meanwhile: nothing comes back, and nothing of
    // these tabs stays behind (they had left its Closed list already).
    if (deletedRef.current.has(sid)) {
      for (const t of up) t.controller.dispose({ save: false });
      for (const t of saved) forget(t.id);
      return [];
    }
    if (failed.length) {
      const back: ClosedProject[] =
        failed[0] === saved[0]
          ? [{ root: saved[0], worktrees: failed.slice(1), closedAt }]
          : failed.map((w) => ({ root: w, worktrees: [], closedAt }));
      commitClosed(sid, [...closedOf(sid), ...back].sort((a, b) => b.closedAt - a.closedAt));
    }
    addRevived(up);
    return up;
  };

  /** Reopens in flight, by tab id, so a second open of the same folder in the
   *  same chat waits for the first instead of making another tab. */
  const reopeningRef = useRef<Map<string, { cwd: string; sid: string; run: Promise<BuiltTab | null> }>>(new Map());
  const trackReopen = (id: string, cwd: string, sid: string, run: Promise<BuiltTab | null>) => {
    reopeningRef.current.set(id, { cwd, sid, run });
    void run.finally(() => {
      if (reopeningRef.current.get(id)?.run === run) reopeningRef.current.delete(id);
    });
  };
  const trackRevive = (saved: SavedProject[], sid: string, run: Promise<BuiltTab[]>) => {
    for (const s of saved) trackReopen(s.id, s.cwd, sid, run.then((up) => up.find((t) => t.id === s.id) ?? null));
  };
  const reopeningAt = (cwd: string, sid: string) =>
    [...reopeningRef.current.values()].find((r) => r.sid === sid && samePath(r.cwd, cwd))?.run;

  /** Reopen an entry of chat `sid`'s Closed list (the chat in front unless
   *  named): the repo and its worktrees, each under its old id. A folder
   *  that's gone stays listed and is marked missing; a missing repo reopens
   *  nothing. `vouched` is a tab whose folder the caller just had in hand
   *  (picked or listed by git), so it skips the check. */
  const reopenClosed = (rootId: string, vouched?: string, sid: string = frontId()): Promise<BuiltTab | null> => {
    const inFlight = reopeningRef.current.get(rootId);
    if (inFlight) return inFlight.run;
    const found = closedOf(sid).find((e) => e.root.id === rootId);
    if (!found) return Promise.resolve(null);
    const run = reopenClosedOnce(found, sid, vouched);
    trackReopen(rootId, found.root.cwd, sid, run);
    return run;
  };
  const reopenClosedOnce = async (found: ClosedProject, sid: string, vouched?: string): Promise<BuiltTab | null> => {
    const rootId = found.root.id;
    const all = [found.root, ...found.worktrees];
    const there = await Promise.all(
      all.map((t) => t.id === vouched || invoke<boolean>("dir_exists", { path: t.cwd }).catch(() => false)),
    );
    const gone = new Set(all.filter((_, i) => !there[i]).map((t) => t.id));
    markMissing(all.map((t) => t.id), gone);
    if (gone.has(rootId)) return null;
    // Read the list again: it may have changed while the folders were checked.
    const { entry, rest } = takeClosed(closedOf(sid), rootId);
    if (!entry) return null;
    // A worktree whose folder is gone stays behind as its own entry, the shape
    // a worktree closed on its own has.
    const left = entry.worktrees
      .filter((w) => gone.has(w.id))
      .map((w): ClosedProject => ({ root: w, worktrees: [], closedAt: entry.closedAt }));
    commitClosed(sid, [...rest, ...left].sort((a, b) => b.closedAt - a.closedAt));
    const back = [entry.root, ...entry.worktrees.filter((w) => !gone.has(w.id))];
    const run = reviveAll(back, entry.closedAt, sid);
    trackRevive(back, sid, run);
    const root = (await run).find((t) => t.id === rootId) ?? null;
    if (root) setActiveId(rootId);
    return root;
  };

  /** Reopen one closed tab of chat `sid` found by its folder, which the caller
   *  vouches for. A repo closed with worktrees comes back whole; anything else
   *  comes back alone, a worktree under `worktree` when the caller knows
   *  today's parent. Null when it couldn't start (it is back in the Closed
   *  list then). */
  const reopenFound = (
    hit: { entry: ClosedProject; tab: SavedProject },
    sid: string,
    worktree?: Tab["worktree"],
  ): Promise<BuiltTab | null> => {
    if (hit.tab.id === hit.entry.root.id && hit.entry.worktrees.length) return reopenClosed(hit.entry.root.id, hit.tab.id, sid);
    const inFlight = reopeningRef.current.get(hit.tab.id);
    if (inFlight) return inFlight.run;
    const { list, dropped } = dropFromClosed(closedOf(sid), hit.tab.id);
    commitClosed(sid, list, dropped);
    markMissing([hit.tab.id], new Set());
    const saved = { ...hit.tab, worktree: worktree ?? hit.tab.worktree };
    const run = reviveAll([saved], hit.entry.closedAt, sid);
    trackRevive([saved], sid, run);
    return run.then((up) => up[0] ?? null);
  };

  /** A reopen for `cwd` in chat `sid`: one already running, or a new one when
   *  the folder is in that chat's Closed list (H14). Undefined when it is
   *  neither. Another chat's Closed list is never looked at. */
  const reopenAt = (cwd: string, worktree?: Tab["worktree"], sid: string = frontId()): Promise<BuiltTab | null> | undefined => {
    const pending = reopeningAt(cwd, sid);
    if (pending) return pending;
    const hit = findClosedByPath(closedOf(sid), cwd);
    return hit ? reopenFound(hit, sid, worktree) : undefined;
  };

  /** Forget an entry of chat `sid`'s Closed list: every tab in it. With
   *  `deleteFromDisk`, each of its worktree folders that no other chat holds
   *  goes when that is safe (sweepWorktree); the rest stay on disk and show
   *  again as unopened rows. */
  const removeClosed = (rootId: string, sid: string = frontId(), deleteFromDisk = false) => {
    const { entry, rest } = takeClosed(closedOf(sid), rootId);
    if (!entry) return;
    commitClosed(sid, rest, allTabIds(entry));
    markMissing(allTabIds(entry), new Set());
    if (!deleteFromDisk) return;
    // The entry is gone from the list, so this is everyone else (H18).
    const owned = ownedNow();
    const notes = entry.worktrees
      .filter((w) => w.worktree && !worktreeInUseElsewhere(owned, "", w.cwd))
      .map((w) => sweepWorktree(w.worktree!.repoRoot, w.cwd, w.name, false, stopForFolder(w.cwd)).then((x) => x.note));
    void Promise.all(notes).then((n) => tellKept("Remove worktree", n));
  };
  /** Reopen from the Closed list. A folder that's gone shows on its row; a tab
   *  that won't start goes back in the list, and this says so. */
  const reopenFromList = async (rootId: string) => {
    const sid = frontId();
    const name = closedOf(sid).find((e) => e.root.id === rootId)?.root.name ?? "the project";
    if (await reopenClosed(rootId, undefined, sid)) return;
    const back = closedOf(sid).some((e) => e.root.id === rootId);
    if (back && !missingRef.current.has(rootId)) tell(`# Reopen: couldn't start ${name}. It's still in the Closed list.`);
  };
  const requestRemoveClosed = (rootId: string) => {
    const sid = frontId();
    const entry = closedOf(sid).find((e) => e.root.id === rootId);
    if (entry) setPendingRemove({ kind: "closed", id: rootId, name: entry.root.name, worktrees: entry.worktrees.length, sid });
  };

  /** What the Closed list shows: the chat in front's, with the
   *  missing-folder flag (S21). */
  const closedList: ClosedRow[] = useMemo(
    () => closedRows(fgId ? closedOf(fgId) : []).map((r) => (missing.has(r.id) ? { ...r, missing: true } : r)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [closedVer, fgId, missing],
  );

  const newProject = async () => {
    const folder = await open({ directory: true, multiple: false, title: "Pick a project folder" });
    if (typeof folder !== "string") return;
    try {
      await openProject(folder);
    } catch (e) {
      tell(`# Open folder: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Open `folder` as a project tab of the chat in front and focus it.
   *  Shared by the folder picker and the test bridge. The same folder open in
   *  another chat is that chat's own tab: this one gets its own. */
  const openProject = async (folder: string, name = basename(folder)): Promise<BuiltTab> => {
    const sid = frontId();
    // No edit before the chat's own tabs are back.
    await loadSession(sid);
    if (deletedRef.current.has(sid)) throw new Error("That chat was deleted.");
    // Already open here? Just focus it (built, as it is shown) instead of
    // spawning a duplicate.
    const existing = findByCwd(liveOf(sid), folder);
    if (existing) {
      const built = await buildTab(existing.id);
      if (!built) throw new Error(`Couldn't start ${existing.name}. It's in the Closed list now.`);
      setActiveId(built.id);
      return built;
    }
    // Closed earlier in this chat? Bring it back under its old id, with its
    // history (H14). Never a fresh tab instead: closing that one later would
    // forget the old.
    const reopening = reopenAt(folder, undefined, sid);
    if (reopening) {
      const back = await reopening;
      if (!back) throw new Error(`Couldn't reopen ${folder}. It's still in the Closed list.`);
      setActiveId(back.id);
      return back;
    }
    const controller = new ShellController(crypto.randomUUID());
    await controller.init(folder);
    if (deletedRef.current.has(sid)) {
      controller.dispose({ save: false });
      forget(controller.sessionId);
      throw new Error("That chat was deleted.");
    }
    const tab = own({ id: controller.sessionId, name, cwd: folder, controller, session: sid });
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
  const creatingRef = useRef<Map<string, Promise<BuiltTab | { error: string }>>>(new Map());

  const createWorktree = (srcId: string, branch: string, base?: string): Promise<BuiltTab | { error: string }> => {
    const inFlight = creatingRef.current.get(`${srcId}::${branch.trim()}`);
    if (inFlight) return inFlight;
    const run = createWorktreeOnce(srcId, branch, base);
    creatingRef.current.set(`${srcId}::${branch.trim()}`, run);
    return run.finally(() => creatingRef.current.delete(`${srcId}::${branch.trim()}`));
  };

  const createWorktreeOnce = async (srcId: string, branch: string, base?: string): Promise<BuiltTab | { error: string }> => {
    // The source lends its folder only: a tab not built yet stays so (4.3b).
    const src = liveRef.current.get(srcId);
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
    await runPostWorktree(wtPath);
    try {
      return await adoptWorktree(wtPath, dirName, repoRoot, src.id);
    } catch (e) {
      return { error: String(e) };
    }
  };

  /** Whatever the user wants run in a new worktree (Settings → Workspace), in
   *  one created here or one made elsewhere and opened here for the first time.
   *  Ours links the worktree's Claude memory dir at the parent project's, so an
   *  agent dispatched there starts with the project's context instead of a
   *  blank slate. Best-effort by design: the worktree is already usable, and a
   *  broken command must not cost the user the worktree. */
  const runPostWorktree = async (wtPath: string): Promise<void> => {
    const post = settingsStore.getSnapshot().workspace.postWorktreeCommand.trim();
    if (!post) return;
    try {
      await capture(wtPath, post.replaceAll("{path}", wtPath));
    } catch (e) {
      console.warn("post-worktree command failed", e);
    }
  };

  /** Open an existing worktree directory as its own nested project tab, in
   *  its parent's chat. Shared by worktree creation and by re-opening a
   *  worktree that already exists in the repo but has no tab (see
   *  `unopenedWorktrees`). */
  const adoptWorktree = async (
    wtPath: string,
    name: string,
    repoRoot: string,
    parentId: string,
  ): Promise<BuiltTab> => {
    const sid = liveRef.current.get(parentId)?.session ?? frontId();
    // One tab per directory in a chat, always. `createWorktreeScript` deliberately
    // REUSES a worktree that is already registered, so a repeated create succeeds
    // and hands back the same path — which used to become a second tab with its
    // own agent on the same files. Two agents editing one checkout corrupt each
    // other's edits ("File has been modified since read"), so the duplicate is
    // refused here, at the one place every caller goes through. Another chat on
    // the same folder is lane 8's to guard (risk 4).
    const existing = findByPath(liveOf(sid), wtPath);
    if (existing) {
      // Handed back to be shown or given work: built (4.3b).
      const built = await buildTab(existing.id);
      if (!built) throw new Error(`Couldn't start the worktree ${wtPath}. It's in the Closed list now.`);
      return built;
    }
    // A closed worktree comes back with its id and history, under today's parent (H14).
    const reopening = reopenAt(wtPath, { repoRoot, parentId }, sid);
    if (reopening) {
      const back = await reopening;
      if (!back) throw new Error(`Couldn't reopen the worktree ${wtPath}. It's still in the Closed list.`);
      return back;
    }
    const controller = new ShellController(crypto.randomUUID());
    await controller.init(wtPath);
    if (deletedRef.current.has(sid)) {
      controller.dispose({ save: false });
      forget(controller.sessionId);
      throw new Error("That chat was deleted.");
    }
    const tab = own({
      id: controller.sessionId,
      name,
      cwd: wtPath,
      controller,
      worktree: { repoRoot, parentId },
      session: sid,
    });
    // Insert right after the parent (and its existing worktrees) so it nests.
    setTabs((t) => insertWorktreeTab(t, tab));
    return tab;
  };

  // Worktrees that exist in a repo but have NO tab — created in an earlier
  // session, or left behind when a tab was closed without removing them. They
  // were completely invisible here while still holding their branch checked out,
  // so `git checkout <branch>` in the base repo failed with "already used by
  // worktree at …" pointing at something the user couldn't see anywhere.
  // Only the chat in front is scanned (as only it is shown).
  const [unopened, setUnopened] = useState<Record<string, WorktreeRef[]>>({});
  useEffect(() => {
    let cancelled = false;
    const scan = async () => {
      const roots = visible.filter((t) => !t.worktree && t.cwd);
      // A worktree this chat closed is in its Closed list, not unopened:
      // opening it there brings its history back (H15).
      const known = [...visible, ...(fgId ? closedOf(fgId) : []).flatMap((e) => [e.root, ...e.worktrees])];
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, closedVer, fgId]);

  /** Sidebar "New worktree" button: branch off the active project, focus the new
   *  tab, and on failure echo the git error into the source project's input. */
  const newWorktree = async (branch: string) => {
    const src = shown;
    const result = await createWorktree(src?.id ?? "", branch);
    if ("error" in result) {
      sayIn(src, `# Worktree error: ${result.error}`);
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
    const src = liveRef.current.get(id);
    if (!src?.cwd || manualBusyRef.current) return;
    const root = (src.worktree && liveRef.current.get(src.worktree.parentId)) || src;
    const fail = (why: string) => sayIn(src, `# Manual testing: ${why}`);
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
    sessionId?: string,
  ): Promise<{ id: string; name: string; controller: ShellController; session: string; worktree?: Tab["worktree"] } | { error: string }> => {
    // The new tab belongs to the chat that asked, so its source must be that
    // chat's too (Task 4.4): it nests under its parent. A chat that never came
    // to the front has its tabs loaded first (4.3b).
    if (sessionId !== undefined) await loadSession(sessionId);
    if (sessionId !== undefined && liveRef.current.get(srcId)?.session !== sessionId) {
      return { error: "that project isn't open in this chat" };
    }
    const result = await createWorktree(srcId, branch);
    if ("error" in result) return result;
    setActiveId(result.id);
    return { id: result.id, name: result.name, controller: result.controller, session: result.session, worktree: result.worktree };
  };

  /** What the removal dialog is currently asking about (null = closed). */
  const [pendingRemove, setPendingRemove] = useState<
    | { kind: "tab"; id: string; name: string }
    | { kind: "remove"; id: string; name: string; worktrees: number }
    | { kind: "closed"; id: string; name: string; worktrees: number; sid: string }
    | { kind: "unopened"; path: string; name: string; repoRoot: string; parentId: string }
    | null
  >(null);

  /** The folders of the open tabs in chats whose tabs App doesn't hold (their
   *  rows say what they hold). */
  const openCwdsNotLoaded = (): string[] =>
    cwdsInOpenSessions(sessionRegistry.owned().filter((o) => !readyRef.current.has(o.id)), "");

  /** Stop what a closing tab started, as Close always did. `keep` is every
   *  folder still open in any chat (H18): what serves from under one stays. */
  const stopServicesFor = (tab: Tab, deleteFromDisk: boolean, keep: string[]): Promise<unknown> => {
    if (!tab.cwd) return Promise.resolve();
    // Its servers go with it. A worktree whose folder is about to be deleted
    // loses all of them: anything still serving from it is broken anyway and only
    // holds RAM and a port. A plain project, or a worktree whose folder is kept,
    // keeps the servers you started yourself (the Services panel still lists
    // them) and drops the ones an agent or QA started for it.
    const stopped = serviceStore.stopUnder(tab.cwd, {
      onlyStartedFor: !(tab.worktree && deleteFromDisk),
      keepUnder: keep,
    });
    // A worktree kept on disk loses its framework caches (one `.next-e2e` ran to
    // 862 MB): the next build makes them again, and the checkout stays. Not
    // while a server you started still serves from it, nor once the folder is
    // open in a tab again, in any chat (reopened while the servers were
    // stopping). A reopen keeps the id but is a new entry, so the check
    // compares entries (a tab not built yet has no controller to compare).
    if (tab.worktree && !deleteFromDisk) {
      const root = normPath(tab.cwd);
      const under = (p: string) => normPath(p) === root || normPath(p).startsWith(`${root}/`);
      void stopped.then(() => {
        const serving = serviceStore.getSnapshot().some((s) => s.status !== "exited" && under(s.cwd));
        const reopened =
          [...liveRef.current.values()].some((t) => t !== tab && under(t.cwd)) ||
          openCwdsNotLoaded().some(under);
        if (!serving && !reopened) capture(tab.cwd, removeBuildDirsScript()).catch(() => {});
      });
    }
    return stopped;
  };

  /** Take tabs off chat `sid`'s bar. Focus moves as removeTab says, within
   *  that chat; closing its last tab leaves it with none (S17, H24). */
  const dropTabs = (ids: string[], sid: string) => {
    const isFront = sid === frontId();
    let order = heldTabs(sid).map((t) => t.id);
    let cur: string | null = isFront ? activeIdRef.current : (sessionRegistry.projectsOf(sid)?.activeTabId ?? null);
    for (const id of ids) {
      cur = activeAfterClose(order, id, cur);
      order = order.filter((x) => x !== id);
    }
    for (const id of ids) liveRef.current.delete(id);
    const gone = new Set(ids);
    setTabs((prev) => prev.filter((t) => !gone.has(t.id)));
    sessionRegistry.setActiveTab(sid, cur);
    if (isFront) setActiveIdState(cur ?? initial.sessionId);
  };

  /** Close a project: stop its processes and keep everything else (history,
   *  agent session, mode, worktree, journal) in its chat's Closed list. A repo
   *  takes its open worktrees with it, as one entry. Never asks (H13). A
   *  chat's last project closes too (H24); only the scratch session can't. */
  const closeProject = (id: string) => {
    const tab = liveRef.current.get(id);
    if (!tab || id === initial.sessionId) return;
    const sid = tab.session;
    const group = closeGroup(heldTabs(sid).map(savedOf), id, Date.now());
    if (!group) return;
    const closing = new Set(group.closedIds);
    // What stays open, in every chat.
    const keep = cwdsInOpenSessions(
      ownedNow().map((o) => (o.projects ? { ...o, projects: { ...o.projects, open: o.projects.open.filter((t) => !closing.has(t.id)) } } : o)),
      "",
    );
    for (const cid of group.closedIds) {
      const t = liveRef.current.get(cid);
      if (!t) continue;
      // Never stop what another open tab on the same folder still uses (H18).
      if (!keep.some((c) => samePath(c, t.cwd))) stopServicesFor(t, false, keep);
      // Writes a save still pending, so the newest blocks are kept (H11). A
      // tab not built yet has nothing to stop or save.
      t.controller?.dispose();
    }
    const { list, dropped } = addClosed(closedOf(sid), group.entry);
    commitClosed(sid, list, dropped);
    dropTabs(group.closedIds, sid);
  };

  /** Remove from OctoShell, after a confirm. A worktree gets today's dialog,
   *  with the option to delete it from disk. A repo's dialog says how many of
   *  its open worktrees go with it, with the same option for their folders. */
  const requestRemove = (id: string) => {
    const tab = liveRef.current.get(id);
    if (!tab || id === initial.sessionId) return;
    if (tab.worktree) setPendingRemove({ kind: "tab", id, name: tab.name });
    else {
      const worktrees = removeGroup(heldTabs(tab.session).map(savedOf), id).length - 1;
      setPendingRemove({ kind: "remove", id, name: tab.name, worktrees });
    }
  };

  /** What a folder with no open tab of its own (a Closed row's worktree, an
   *  unopened one) stops when it is about to be deleted: everything serving
   *  from it, servers you started included, except under folders still open
   *  in some chat. Kept, it stops nothing, as Close does. */
  const stopForFolder = (cwd: string) => (removing: boolean): Promise<unknown> =>
    removing ? serviceStore.stopUnder(cwd, { keepUnder: cwdsInOpenSessions(ownedNow(), "") }) : Promise.resolve();

  /** Delete worktree `cwd` from disk, only if nothing in it would be lost (see
   *  worktreeRemoval.ts); `merged` skips the on-a-remote test. In the order
   *  `sweepSteps` gives: it checks first, then `stop(removing)` stops what
   *  serves from it (everything when it is about to go, or when it is already
   *  gone; what a kept worktree loses otherwise), and it deletes only after
   *  that, so nothing serves from a deleted folder and a kept one keeps your
   *  servers. Another tab that took the folder meanwhile keeps it. Resolves to
   *  whether it went and, when it stayed, why (no note when another tab holds
   *  it). A few git commands, at remove time only. */
  const sweepWorktree = async (
    repoRoot: string,
    cwd: string,
    name: string,
    merged: boolean,
    stop: (removing: boolean) => Promise<unknown>,
  ): Promise<{ removed: boolean; note: string | null }> => {
    const run = async (check: boolean) => {
      try {
        return parseWorktreeRemoval((await capture(repoRoot, removeWorktreeScript(cwd, { merged, check }))).stdout);
      } catch {
        // Didn't run: nothing is known to be deleted, so it reads as kept.
        return parseWorktreeRemoval("");
      }
    };
    // Read again at each step: a tab may open the folder while this runs (H18).
    const r = await sweepSteps({ run, stop, held: () => worktreeInUseElsewhere(ownedNow(), "", cwd) });
    if (r.removed) {
      // The folder is gone, so is the journal of what was done in it.
      taskJournal.clear(cwd);
      return { removed: true, note: null };
    }
    return { removed: false, note: "held" in r || "safe" in r ? null : keptReason(name, r) };
  };
  /** Say once why worktree folders stayed on disk, if any did. */
  const tellKept = (label: string, notes: (string | null)[]) => {
    const kept = notes.filter((n): n is string => !!n);
    if (kept.length) tell(`# ${label}: ${kept.join("; ")}.`);
  };

  /** What Close did before lane 2: stop the tab and forget it. A worktree
   *  with `deleteFromDisk` also loses its folder when that is safe; resolves
   *  to why it stayed, or null. `going` is every tab removed with it (it
   *  included): none of them keeps a folder or a server. With `drop` false
   *  the caller takes the tabs off the bar, all at once. */
  const dropProject = (
    id: string,
    deleteFromDisk: boolean,
    { merged = false, going = new Set([id]), drop = true }: { merged?: boolean; going?: Set<string>; drop?: boolean } = {},
  ): Promise<string | null> => {
    const tab = liveRef.current.get(id);
    if (!tab || id === initial.sessionId) return Promise.resolve(null);
    // Read before the tab goes: what every chat holds, this tab included, and
    // none of the others going with it.
    const owned = ownedNow().map((o) =>
      o.projects ? { ...o, projects: { ...o.projects, open: o.projects.open.filter((t) => t.id === id || !going.has(t.id)) } } : o,
    );
    // Never sweep a directory any other tab sits in, open or closed, in any
    // chat (H18, Review Focus 4). Removal is `--force` plus `rm -rf`, so
    // removing one of several tabs that share a worktree would delete the
    // checkout out from under the others.
    const held = worktreeInUseElsewhere(owned, id, tab.cwd);
    // Services stay up for folders open in any chat.
    const keep = cwdsInOpenSessions(owned, id);
    const openElsewhere = keep.some((c) => samePath(c, tab.cwd));
    const sweep = !!tab.worktree && deleteFromDisk && !held;
    // Tear the shell down FIRST: on Windows a running pty holds the worktree dir
    // as its cwd, so `git worktree remove` would block until the process exits.
    // No save on the way out, then forget: a save written first would bring the
    // keys and the history row back (S13).
    tab.controller?.dispose({ save: false });
    forget(id);
    // Isolated worktree: remove it from git AND sweep the folder when nothing
    // in it would be lost (off the UI thread); see removeWorktreeScript. Its
    // servers stop once the check says whether the folder goes.
    const stop = (removing: boolean) => (openElsewhere ? Promise.resolve() : stopServicesFor(tab, removing, keep));
    const swept = sweep && tab.worktree ? sweepWorktree(tab.worktree.repoRoot, tab.cwd, tab.name, merged, stop).then((x) => x.note) : null;
    if (!swept) void stop(false);
    if (drop) dropTabs([id], tab.session);
    return swept ?? Promise.resolve(null);
  };
  /** Auto-clean's removal of one finished worktree; says why its folder
   *  stayed, if it did. */
  const removeProject = (id: string, deleteFromDisk: boolean, merged = false) => {
    void dropProject(id, deleteFromDisk, { merged }).then((n) => tellKept("Auto-clean", [n]));
  };
  /** Remove after the dialog: a repo takes its open worktree tabs first, each
   *  with its own safe delete and its own held-elsewhere check; the repo's
   *  folder always stays. Answers the tab ids removed. */
  const removeWithWorktrees = (id: string, deleteFromDisk: boolean): string[] => {
    const tab = liveRef.current.get(id);
    if (!tab || id === initial.sessionId) return [];
    const ids = removeGroup(heldTabs(tab.session).map(savedOf), id);
    const going = new Set(ids);
    const notes = ids.map((t) => dropProject(t, deleteFromDisk, { going, drop: false }));
    // One dropTabs for the group, as closeProject does: the bar's order is
    // only read once, so focus never lands on a tab already gone.
    dropTabs(ids, tab.session);
    void Promise.all(notes).then((n) => tellKept("Remove worktree", n));
    return ids;
  };

  /** A chat was deleted (the Chats list): its live tabs are disposed, every
   *  tab it owned, open or closed, is forgotten, and the services of folders
   *  no other chat has open stop. Worktree folders stay on disk. */
  const chatDeleted = (sid: string, projects: SessionProjects) => {
    deletedRef.current.add(sid);
    const live = liveOf(sid);
    const ids = new Set<string>([
      ...projects.open.map((t) => t.id),
      ...projects.closed.flatMap(allTabIds),
      ...live.map((t) => t.id),
      ...closedOf(sid).flatMap(allTabIds),
    ]);
    // The registry has dropped the chat already, so this is everyone else.
    const keep = [...cwdsInOpenSessions(ownedNow().filter((o) => o.id !== sid), "")];
    for (const t of live) {
      if (!keep.some((c) => samePath(c, t.cwd))) stopServicesFor(t, false, keep);
      t.controller?.dispose({ save: false });
      liveRef.current.delete(t.id);
    }
    for (const id of ids) forget(id);
    closedRef.current.delete(sid);
    readyRef.current.delete(sid);
    builtRef.current.delete(sid);
    lastSavedRef.current.delete(sid);
    setClosedVer((v) => v + 1);
    setTabs((prev) => prev.filter((t) => t.session !== sid));
  };
  const chatDeletedRef = useRef(chatDeleted);
  chatDeletedRef.current = chatDeleted;
  useEffect(() => sessionRegistry.onDelete((sid, projects) => chatDeletedRef.current(sid, projects)), []);
  // When memory is short, the agent queue may put idle sessions to sleep:
  // it asks for them here, only then.
  useEffect(() => {
    agentQueue.setIdleSource(() =>
      [...liveRef.current.values()].filter(isBuilt).flatMap((t) => {
        const snap = t.controller.getSnapshot();
        const info = t.controller.idleCompactInfo();
        if (snap.agentBusy || info.lastRequestAt === null) return [];
        const ttl = info.cacheTtl === "1h" || info.cacheTtl === "5m" ? info.cacheTtl : null;
        return [{ id: t.id, lastRequestAt: info.lastRequestAt, cacheTtl: ttl }];
      }),
    );
  }, []);
  // Feed spots are kept only for tabs some chat still has open.
  useEffect(() => {
    setPlaceTabs(() =>
      sessionRegistry.readFromDb()
        ? [initial.sessionId, ...sessionRegistry.owned().flatMap((o) => o.projects.open.map((t) => t.id))]
        : null,
    );
  }, []);

  // Auto-clean (Settings → Workspace = "onMerge"): periodically ask GitHub whether
  // each worktree's PR has merged/closed and, if so, remove the worktree. Reads via
  // refs so the timer chain below always sees the latest tabs/close handler.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // The auto-clean poll calls the immediate form: those worktrees are already
  // merged and the user opted into having them swept, so a dialog per repository
  // every five minutes would be the opposite of what they asked for.
  const removeProjectRef = useRef(removeProject);
  removeProjectRef.current = removeProject;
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
        const finished = new Map(parseFinishedWorktrees(out).map((w) => [w.path, w.merged]));
        if (!finished.size) continue;
        for (const t of group) {
          // Merged: its commits may be squashed off every remote, so only
          // uncommitted files keep the folder. Closed unmerged: the full check.
          const merged = finished.get(normPath(t.cwd));
          if (merged !== undefined) removeProjectRef.current(t.id, true, merged);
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
      else if (e.key === "w") { e.preventDefault(); closeProject(shownId); }
      else if (e.shiftKey && (e.key === "K" || e.key === "k")) { e.preventDefault(); (shown ?? active).controller?.clear(); }
      else if (e.key === "j" && !e.shiftKey) {
        // Shell ⇄ Agent for the tab on screen, from anywhere in the window except
        // the orchestrator column (its root is the window's one <aside>), where
        // flipping a tab you aren't typing in was a surprise. A tab still
        // starting switches once its shell is up (4.3b).
        const from = e.target instanceof Element ? e.target : document.activeElement;
        if (from?.closest("aside")) return;
        e.preventDefault();
        flipMode();
      }
      else if (/^[1-9]$/.test(e.key)) {
        // The chat in front's projects, in sidebar order.
        const i = Number(e.key) - 1;
        if (i < visible.length) { e.preventDefault(); setActiveId(visible[i].id); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, shown, active.id, settingsOpen, onboarding]);

  // Attach the managed-services event stream once, so the bottom ServiceBar shows
  // any server OctoShell starts (from the shell offer or, later, QA mode).
  useEffect(() => {
    serviceStore.init();
    modStore.start();
    // Space left by history deleted in an earlier run, once startup is over.
    autoVacuumSoon(60_000);
  }, []);

  // Answer the mobile server's questions about live state: the chat in front's
  // tabs. Registered once and reading them through the ref, so it never
  // re-subscribes as projects change. A task sent from the phone to a tab not
  // built yet builds it first.
  const buildTabRef = useRef(buildTab);
  buildTabRef.current = buildTab;
  useEffect(() => startMobileBridge(() => visibleRef.current, (id) => buildTabRef.current(id)), []);

  // "While you were away": watches the window's focus and sums up the chat in
  // front's built tabs on the way back (one not built yet did nothing).
  useEffect(() => startAwayWatch(() => visibleBuiltRef.current), []);

  // The unattended run's test driver (src/testbridge). Only a debug build has
  // `__TEST_BRIDGE__` set (vite.config.ts), so a release bundle drops this block
  // and the module with it. It starts once the saved projects are restored, so
  // the driver never opens a folder that restore is about to bring back.
  const activeIdRef = useRef(shownId);
  activeIdRef.current = shownId;

  // The orchestrator's chats: the registry reads the stored chats once and
  // takes the phone's chat list. Its host reads the tabs through refs, so it is
  // handed over once. It sees every built tab, in every chat, each naming its
  // chat (the app-wide checks and the tab hooks need them all); the registry
  // gives each chat a view of its own tabs only (Task 4.4), its unbuilt ones
  // from its row, and builds one through `build` (4.3b).
  // A chat's projects come back once the stored chats are read.
  const orchestratorOpsRef = useRef({ createWorktreeForAgent, requestRemove, buildAnywhere });
  orchestratorOpsRef.current = { createWorktreeForAgent, requestRemove, buildAnywhere };
  useEffect(() => {
    const engineTab = (t: BuiltTab) => ({ id: t.id, name: t.name, controller: t.controller, session: t.session, worktree: t.worktree });
    startedRef.current = sessionRegistry.start({
      tabs: () =>
        tabsRef.current
          .filter((t): t is BuiltTab => isBuilt(t) && t.id !== initial.sessionId)
          .map(engineTab),
      build: async (id) => {
        const t = await orchestratorOpsRef.current.buildAnywhere(id);
        return t && t.id !== initial.sessionId ? engineTab(t) : null;
      },
      activeId: () => activeIdRef.current,
      // Only a tab of the chat in front: an orchestrator never switches chats.
      select: (id) => {
        if (liveRef.current.get(id)?.session === frontId()) setActiveId(id);
      },
      createWorktree: (src, branch, sid) => orchestratorOpsRef.current.createWorktreeForAgent(src, branch, sid),
      requestRemove: (id) => orchestratorOpsRef.current.requestRemove(id),
    });
    void startedRef.current.then(() => setRegReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.sessionId]);
  // Workspace memory records each finished agent turn and review verdict once
  // for the whole app, however many chats are open (H6).
  const recorderRef = useRef<TurnRecorder | null>(null);
  useEffect(() => {
    const rec = startTurnRecorder(() => tabsRef.current.filter((t): t is BuiltTab => isBuilt(t) && t.id !== initial.sessionId), turnRecorderDeps);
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
  const projectOpsRef = useRef({ closeProject, removeWithWorktrees, reopenClosed, reopenAt, removeClosed, loadSession });
  projectOpsRef.current = { closeProject, removeWithWorktrees, reopenClosed, reopenAt, removeClosed, loadSession };
  useEffect(() => {
    if (!__TEST_BRIDGE__ || !hydrated) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void import("./testbridge/testBridge").then((m) => {
      if (gone) return;
      // The chat in front unless a call names another: its tabs, its Closed list.
      const inFront = (sid?: string) => !sid || sid === frontId();
      stop = m.startTestBridge({
        // Another chat's tabs as closeProject and dropTabs read them (heldTabs):
        // `load` adds them with setTabs, and the call that awaited it runs
        // before React renders them.
        tabs: (sid) => (inFront(sid) ? visibleRef.current : heldTabs(sid!)),
        activeId: (sid) => (inFront(sid) ? activeIdRef.current : (sessionRegistry.projectsOf(sid!)?.activeTabId ?? "")),
        front: () => visibleOfRef.current,
        load: (sid) => projectOpsRef.current.loadSession(sid),
        select: setActiveId,
        build: (id) => buildTabRef.current(id),
        open: (cwd, name) => openProjectRef.current(cwd, name),
        close: (id) => projectOpsRef.current.closeProject(id),
        reopen: ({ id, cwd }, sid) =>
          (id ? projectOpsRef.current.reopenClosed(id, undefined, sid) : cwd && projectOpsRef.current.reopenAt(cwd, undefined, sid)) ||
          Promise.resolve(null),
        // What Remove from OctoShell does once confirmed; the bridge skips the dialog.
        remove: (id, deleteFromDisk, sid = frontId()) => {
          const ops = projectOpsRef.current;
          if (id !== initial.sessionId && liveRef.current.get(id)?.session === sid) {
            return ops.removeWithWorktrees(id, deleteFromDisk);
          }
          const entry = closedRef.current.get(sid)?.find((e) => e.root.id === id);
          if (!entry) return [];
          ops.removeClosed(id, sid, deleteFromDisk);
          return allTabIds(entry);
        },
        closed: (sid = frontId()) =>
          closedRows(closedRef.current.get(sid) ?? []).map((r) => (missingRef.current.has(r.id) ? { ...r, missing: true } : r)),
        chats: {
          setForeground: (id) => sessionRegistry.setForeground(id),
          newSession: () => sessionRegistry.newSession().id,
          messageCount: (id) => sessionRegistry.row(id)?.messages.length ?? null,
          storedOpen: (id) => sessionRegistry.projectsOf(id)?.projects.open.length ?? 0,
        },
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
  // The tab on screen, built first if it isn't yet (4.3b).
  const flipMode = () => {
    const flip = (c: ShellController) => c.setMode(c.getSnapshot().mode === "agent" ? "shell" : "agent");
    const t = shown ?? active;
    if (isBuilt(t)) flip(t.controller);
    else void buildTab(t.id).then((b) => { if (b) flip(b.controller); });
  };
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
        tabs={projects.map((t) => ({ id: t.id, name: t.name, cwd: t.cwd, parentId: t.worktree?.parentId, controller: t.controller }))}
        activeId={shownId}
        onSelect={setActiveId}
        onBuild={(id) => buildTab(id).then((t) => t?.controller ?? null)}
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
            await runPostWorktree(w.path);
            const tab = await adoptWorktree(w.path, w.name, w.repoRoot, w.parentId);
            setActiveId(tab.id);
          } catch (e) {
            // A closed worktree that won't start again stays in the Closed list; say so.
            tell(`# Open worktree: ${e instanceof Error ? e.message : String(e)}`);
          }
        }}
        onRemoveWorktree={(w) => {
          // Listed as unopened in this chat, but another chat may hold it, open
          // or closed: then it is never deleted (H18), and nothing asks.
          if (worktreeInUseElsewhere(ownedNow(), "", w.path)) {
            tell(`# Delete worktree: another chat still has ${w.name}. Remove it there first.`);
            return;
          }
          setPendingRemove({
            kind: "unopened",
            path: w.path,
            name: w.name,
            repoRoot: w.repoRoot,
            parentId: w.parentId,
          });
        }}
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
    // Every project's center panel in the chat in front stays mounted (so
    // switching back doesn't rebuild it), but inactive ones use display:none so
    // they're excluded from layout — otherwise the browser reflows every
    // project's blocks on any DOM change, which froze the UI. Each panel
    // virtualizes its own feed, so the live laid-out DOM stays ≈ one viewport.
    // A chat that isn't in front renders nothing: its tabs keep running.
    work: (
      <div className="relative flex-1 overflow-hidden rounded-xl border border-edge bg-panel">
        {projects.length === 0 ? (
          <EmptyWorkspace onNew={newProject} note={emptyNote} />
        ) : (
          // Only built tabs mount anything (4.3b).
          visibleBuilt.map((t) => (
            <CenterPanel key={t.id} controller={t.controller} active={t.id === shownId} />
          ))
        )}
      </div>
    ),
    orchestrator: (
      <AiSidebar
        tabs={visibleBuilt.map((t) => ({ id: t.id, name: t.name, controller: t.controller }))}
        activeId={shownId}
        onSelect={setActiveId}
        onCreateWorktree={createWorktreeForAgent}
        onCloseProject={requestRemove}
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
    // One click puts a column back the way it was: folded by hand with room
    // for it, it opens in place; folded for lack of room, it opens over the
    // work panel instead.
    const open = () => {
      if (folded[id] && canUnfold(id)) {
        setFolded((f) => ({ ...f, [id]: false }));
        setPeek(null);
      } else setPeek((p) => (p === id ? null : id));
    };
    const [min, max] = WIDTH_BOUNDS[id];
    const isFolded = fold[id];
    return (
      <>
        {isFolded &&
          (id === "projects" ? (
            <ProjectsRail tabs={railTabs} activeId={shownId} side={side} onSelect={setActiveId} onOpen={open} />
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
        <AwayCard onOpen={showTab} />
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
            projects={visible.map((t) => ({ id: t.id, name: t.name, controller: t.controller }))}
            onBuild={(id) => buildTab(id).then((t) => t?.controller ?? null)}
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
              projects={visible.map((t) => ({ id: t.id, name: t.name, cwd: t.controller?.getCwd() ?? t.cwd, parentId: t.worktree?.parentId }))}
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
                // A tab not built yet gets the same stored keys its controller
                // would write, without starting it (4.3b).
                const tabKind = accountKindFor(t.controller ? t.controller.getSnapshot().agentProvider : storedAgent(t.id).provider);
                if (!kind || tabKind !== kind) continue;
                if (t.controller) t.controller.setAgentConfigDir(dir);
                else storeAgentConfigDir(t.id, dir);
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
        <RestartServers hydrated={hydrated} tabs={() => [...liveRef.current.values()]} />
        {pendingRemove?.kind === "tab" && (
          <ConfirmRemove
            title={`Remove the worktree "${pendingRemove.name}"?`}
            message="OctoShell forgets its history and agent session either way. What happens to the checkout is up to you."
            diskOption={{
              label: "Delete the worktree from disk too",
              hint: "Deleted only when nothing in it is uncommitted and every commit is on origin. Otherwise it stays on disk and OctoShell says why. Unticked, the worktree stays on disk and you can open it again later.",
            }}
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={(fromDisk) => {
              const { id } = pendingRemove;
              setPendingRemove(null);
              removeWithWorktrees(id, fromDisk);
            }}
          />
        )}
        {pendingRemove?.kind === "remove" && (
          <ConfirmRemove
            title={`Remove "${pendingRemove.name}" from OctoShell?`}
            message={`Its history, agent conversation and settings are deleted. The folder stays on disk.${
              pendingRemove.worktrees
                ? ` Its ${worktreeCount(pendingRemove.worktrees, "open")} ${pendingRemove.worktrees === 1 ? "goes" : "go"} too.`
                : ""
            }`}
            diskOption={pendingRemove.worktrees ? worktreeDiskOption(pendingRemove.worktrees) : undefined}
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={(fromDisk) => {
              const { id, worktrees } = pendingRemove;
              setPendingRemove(null);
              removeWithWorktrees(id, worktrees > 0 && fromDisk);
            }}
          />
        )}
        {pendingRemove?.kind === "closed" && (
          <ConfirmRemove
            title={`Remove "${pendingRemove.name}" from OctoShell?`}
            message={`Its history, agent conversation and settings are deleted. The folder stays on disk.${
              pendingRemove.worktrees
                ? ` Its ${worktreeCount(pendingRemove.worktrees, "closed")} ${pendingRemove.worktrees === 1 ? "goes" : "go"} too.`
                : ""
            }`}
            diskOption={pendingRemove.worktrees ? worktreeDiskOption(pendingRemove.worktrees) : undefined}
            confirmLabel="Remove"
            onCancel={() => setPendingRemove(null)}
            onConfirm={(fromDisk) => {
              const { id, sid, worktrees } = pendingRemove;
              setPendingRemove(null);
              removeClosed(id, sid, worktrees > 0 && fromDisk);
            }}
          />
        )}
        {pendingRemove?.kind === "unopened" && (
          <ConfirmRemove
            title={`Delete the worktree "${pendingRemove.name}"?`}
            message="This worktree is not open in any chat, so removing it means deleting it: git worktree remove, then the folder itself. That only happens when nothing in it is uncommitted and every commit is on origin. Otherwise it stays on disk and OctoShell says why."
            confirmLabel="Delete"
            onCancel={() => setPendingRemove(null)}
            onConfirm={() => {
              const w = pendingRemove;
              setPendingRemove(null);
              // Checked again: another chat may have opened it while the dialog was up.
              if (worktreeInUseElsewhere(ownedNow(), "", w.path)) {
                tell(`# Delete worktree: another chat still has ${w.name}. Remove it there first.`);
                return;
              }
              // The row stays until the folder is really gone.
              void sweepWorktree(w.repoRoot, w.path, w.name, false, stopForFolder(w.path)).then(({ removed, note }) => {
                if (!removed) {
                  if (note) tell(`# Delete worktree: ${note}.`);
                  return;
                }
                setUnopened((u) => ({
                  ...u,
                  [w.parentId]: (u[w.parentId] ?? []).filter((x) => x.path !== w.path),
                }));
              });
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
function EmptyWorkspace({ onNew, note }: { onNew: () => void; note?: string | null }) {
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
      {note && (
        <p role="status" className="max-w-md text-xs text-red-300">
          {note}
        </p>
      )}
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
  const { blocks, cwd, busy, input, altScreen, interacting, mode, agentBusy, agentOrchestrated, agentModel, agentEffort, agentThought, agentStartedAt, agentLastEventAt, agentActivity, agentProvider, agentConfigDir, agentProgress, agentApproval, agentMcp, agentMcpServers } = useShell(controller);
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
      <Feed blocks={blocks} controller={controller} altScreen={altScreen} interacting={interacting} active={active} />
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
        agentMcpServers={agentMcpServers}
        agentApproval={agentApproval}
      />
      </>
      )}
      </div>
    </section>
  );
});
