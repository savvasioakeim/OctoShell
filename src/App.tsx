import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { forgetSession, ShellController } from "./shell/ShellController";
import { configDirEnvFor, sandboxLoginCommandFor } from "./agents/providers";
import { useShell } from "./shell/useShell";
import { Feed, pendingMountCount, setMountBudget } from "./blocks/Feed";
import { atWork } from "./shell/agentStatus";
import { ReviewPanel, ReviewSwitch, useReview, type CenterView } from "./review/ReviewView";
import { InputBar } from "./blocks/InputBar";
import { AwayCard } from "./away/AwayCard";
import { AiSidebar } from "./ai/AiSidebar";
import { TraceProgress } from "./blocks/TraceProgress";
import { addClosed, closedAt, dropClosed, listedClosed, samePath, type ClosedProject, type SavedProject } from "./projects/closedProjects";
import { addTo, alsoIn, dropChat, dropProject, give, leftOn, projectsOf, readChatProjects, startChat, takeFrom, type ChatProjects } from "./projects/chatProjects";
import { orchestratorControl } from "./strategy/orchestratorBridge";
import { ProjectPicker } from "./projects/ProjectPicker";
import { applyFonts } from "./util/fonts";
import { ProjectSidebar } from "./projects/ProjectSidebar";
import { Titlebar } from "./chrome/Titlebar";
import { serviceStore } from "./services/serviceStore";
import { SettingsPage, type TabId } from "./settings/SettingsPage";
import { UpdatePrompt } from "./updates/UpdatePrompt";
import { ConfirmRemove } from "./ui/ConfirmRemove";
import { PortBusyDialog } from "./services/PortBusyDialog";
import { RestartServersDialog } from "./services/RestartServersDialog";
import { StrategyPanel } from "./strategy/StrategyPanel";
import { startMobileBridge } from "./mobile/mobileBridge";
import { modStore } from "./mods/modStore";
import { normPath, parseFinishedWorktrees } from "./projects/worktreePrParse";
import { pollCommand } from "./projects/worktreePrs";
import { TogetherDialog } from "./qa/TogetherDialog";
import { WorktreeDialog } from "./projects/WorktreeDialog";
import {
  settingsStore,
  useSettings,
  type ColumnId,
} from "./settings/settingsStore";
import { KEY, loadJSON, saveJSON } from "./util/persist";
import { applyTheme } from "./util/theme";
import { setHighlightTheme } from "./util/highlight";
import { OnboardingOverlay } from "./onboarding/OnboardingOverlay";
import { FirstSteps } from "./onboarding/FirstSteps";
import { MainHub } from "./hub/MainHub";
import { HubBar } from "./hub/HubBar";
import { useSeen } from "./hub/agentCounts";
import { readWorkspace, type WorkspaceId } from "./hub/workspaces";
import { MediaWorkspace } from "./recording/MediaWorkspace";
import { hasModKey, isTestBuild } from "./platform/platform";
import type { BridgeHost } from "./testbridge/testBridge";
import {
  copyDependencyDirsScript,
  copyEnvFilesScript,
  createWorktreeScript,
  gitProbeScript,
} from "./platform/shellScripts";
import { capture, captureOut, type Captured } from "./util/capture";
import logoUrl from "./assets/logo.png";
import { FolderIcon, PlusIcon } from "./ui/icons";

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

const DEFAULT_WIDTHS: PanelWidths = { projects: 216, orchestrator: 516 };
/** What the orchestrator was before. Every workspace has a width saved, so this one
 *  counts as never dragged. */
const OLD_ORCHESTRATOR = 344;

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
  const [settingsInit, setSettingsInit] = useState<{ tab: TabId; focusCwd?: string } | null>(null);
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
  const [firstSteps, setFirstSteps] = useState(() => loadJSON<boolean>(KEY.firstSteps, false));
  const showFirstSteps = useCallback((on: boolean) => {
    saveJSON(KEY.firstSteps, on);
    setFirstSteps(on);
  }, []);
  const [workspace, setWorkspace] = useState(() => readWorkspace(loadJSON(KEY.openWorkspace, ""), loadJSON<unknown[]>(KEY.projects, []).length > 0));
  const hadKeys = useRef<Element | null>(null);
  const goTo = useCallback((to: WorkspaceId | null) => {
    if (!to) hadKeys.current = document.activeElement;
    saveJSON(KEY.openWorkspace, to ?? "hub");
    setWorkspace(to);
  }, []);
  const closeFirstSteps = useCallback(() => showFirstSteps(false), [showFirstSteps]);
  // User-resizable panel widths (px), persisted across restarts. Keyed by PANEL
  // rather than by side, because either sidebar can now be on either side (see
  // the column order below) and a width belongs to the panel, not to the place
  // it happens to sit. The older {left,right} shape is read once and carried
  // over so an existing workspace keeps the widths it was dragged to.
  // The projects default fits its three tabs at the 17px root font; it can still
  // be dragged down to 160, where the labels truncate.
  const [layout, setLayout] = useState<PanelWidths>(() => {
    const saved = loadJSON<Partial<PanelWidths & { left: number; right: number }>>(KEY.layout, {});
    const orchestrator = saved.orchestrator ?? saved.right ?? OLD_ORCHESTRATOR;
    return {
      projects: saved.projects ?? saved.left ?? DEFAULT_WIDTHS.projects,
      orchestrator: orchestrator === OLD_ORCHESTRATOR ? DEFAULT_WIDTHS.orchestrator : orchestrator,
    };
  });

  useEffect(() => { saveJSON(KEY.layout, layout); }, [layout]);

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

  // Which projects each orchestrator chat has. The ref is ahead of the state, for
  // what has to know at once (a chat can change while a folder is opening).
  const [book, setBook] = useState<ChatProjects>(() =>
    readChatProjects(loadJSON(KEY.chatProjects, null), loadJSON<SavedProject[]>(KEY.projects, []).map((p) => p.id)),
  );
  const bookRef = useRef(book);
  const edit = (change: (b: ChatProjects) => ChatProjects) => {
    bookRef.current = change(bookRef.current);
    setBook(bookRef.current);
  };
  useEffect(() => { saveJSON(KEY.chatProjects, book); }, [book]);

  // Everything except the scratch session that exists before any project is
  // opened. It points at the home folder and leads nowhere, so it is not a
  // project and is never shown as one.
  const all = tabs.filter((t) => t.id !== initial.sessionId);
  const inChat = new Set(projectsOf(book, book.open));
  const projects = all.filter((t) => inChat.has(t.id));
  const others = all.filter((t) => !inChat.has(t.id));
  // The project in front: the one picked, or where this chat was left. The scratch
  // session stands in only while the chat has none.
  const active =
    projects.find((t) => t.id === activeId) ??
    projects.find((t) => t.id === book.last[book.open ?? ""]) ??
    projects[0] ??
    tabs[0];
  useEffect(() => {
    if (active.id !== activeId) setActiveId(active.id);
    else if (active.id !== initial.sessionId) edit((b) => leftOn(b, b.open, active.id));
  }, [active.id, activeId, initial.sessionId]);

  useSeen(workspace === "coding" ? active.controller : null);

  /** Another chat is on screen. */
  const openChat = (chat: string) => {
    edit((b) => ({ ...b, open: chat }));
    const on = bookRef.current.last[chat];
    if (on) setActiveId(on);
  };
  /** The projects of a chat are being chosen: a new one, or the one on screen. */
  const [picking, setPicking] = useState<"new" | "open" | null>(null);
  /** The projects window opens to make a worktree of this one. */
  const [worktreeOf, setWorktreeOf] = useState<string | null>(null);
  /** Put a project in a chat, and in front there. */
  const bring = (id: string, chat = bookRef.current.open) => {
    edit((b) => leftOn(addTo(b, chat, id), chat, id));
    if (chat === bookRef.current.open) setActiveId(id);
  };
  /** Go to a project, in this chat or in one that has it. */
  const reveal = (id: string) => {
    goTo("coding");
    const b = bookRef.current;
    const chat = projectsOf(b, b.open).includes(id) ? null : alsoIn(b, id);
    if (chat) {
      edit((x) => leftOn(x, chat, id));
      if (orchestratorControl()?.switchChat(chat)) return;
    }
    bring(id);
  };

  // Keep each controller's display name in sync (used in agent notifications).
  useEffect(() => {
    tabs.forEach((t) => { t.controller.displayName = t.name; });
  }, [tabs]);

  const gitStats = useGitStats(tabs, activeId);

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
      const restored = await Promise.all(unique.map(async (p): Promise<Tab> => {
        const controller = new ShellController(p.id);
        await controller.init(p.cwd);
        return { id: p.id, name: p.name, cwd: p.cwd, controller, worktree: p.worktree };
      }));
      if (!cancelled && restored.length) {
        setTabs((t) => {
          const have = new Set(t.map((x) => x.cwd));
          return [...t, ...restored.filter((r) => !have.has(r.cwd))];
        });
        const last = loadJSON<string | null>(KEY.activeProject, null);
        if (restored.some((r) => r.id === last)) setActiveId(last!);
      }
      if (!cancelled) setHydrated(true);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The projects are on screen before their terminals run. The one in front starts at
  // once, the rest one after another behind it: together they hold each other up.
  useEffect(() => {
    if (hydrated) void tabsRef.current.find((t) => t.id === activeId)?.controller.openShell();
  }, [hydrated, activeId]);
  useEffect(() => {
    if (!hydrated) return;
    void (async () => {
      const at = tabsRef.current.findIndex((t) => t.id === activeId);
      const inTurn = [...tabsRef.current.slice(Math.max(at, 0)), ...tabsRef.current.slice(0, Math.max(at, 0))];
      for (const t of inTurn) if (t.id !== initial.sessionId) await t.controller.shellReady();
      // Last, so that opening OctoShell does not wait for them.
      const { devServers } = settingsStore.getSnapshot().system;
      if (devServers !== "ask") serviceStore.takeBack(devServers === "restart" ? serviceStore.leftRunning().map((s) => s.id) : []);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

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
  useEffect(() => {
    if (hydrated && activeId !== initial.sessionId) saveJSON(KEY.activeProject, activeId);
  }, [activeId, hydrated, initial.sessionId]);

  // Closed projects keep their id, so opening one again finds its history.
  const [closed, setClosed] = useState<ClosedProject[]>(() => loadJSON<ClosedProject[]>(KEY.closedProjects, []));
  const closedRef = useRef(closed);
  closedRef.current = closed;
  useEffect(() => { saveJSON(KEY.closedProjects, closed); }, [closed]);
  /** The last write of each closed project: opening it again reads after that. */
  const keeping = useRef(new Map<string, Promise<unknown>>());
  /** Folders being opened now, so a second click does not open a second tab. */
  const opening = useRef(new Map<string, Promise<Tab>>());

  /** The tab of a folder: the open one, the closed one with its history, or a new one.
   *  `later` leaves its terminal for the caller to start. */
  const tabFor = (want: Omit<SavedProject, "id"> & { id?: string }, later = false): Promise<Tab> => {
    const existing = tabsRef.current.find((t) => samePath(t.cwd, want.cwd));
    if (existing) return Promise.resolve(existing);
    const key = normPath(want.cwd);
    const under = opening.current.get(key);
    if (under) return under;
    const run = (async () => {
      const was = closedAt(closedRef.current, want.cwd);
      if (was) await keeping.current.get(was.id);
      const controller = new ShellController(was?.id ?? want.id ?? crypto.randomUUID());
      await controller.init(want.cwd);
      if (!later) void controller.openShell();
      const tab: Tab = {
        id: controller.sessionId,
        name: was?.name ?? want.name,
        cwd: want.cwd,
        controller,
        worktree: want.worktree ?? was?.worktree,
      };
      const parentId = tab.worktree?.parentId;
      setTabs((t) => {
        // A worktree goes right after its parent and the parent's other ones.
        let at = parentId ? t.findIndex((x) => x.id === parentId) : -1;
        if (at < 0) return [...t, tab];
        at += 1;
        while (at < t.length && t[at].worktree?.parentId === parentId) at += 1;
        return [...t.slice(0, at), tab, ...t.slice(at)];
      });
      setClosed((list) => dropClosed(list, tab));
      return tab;
    })().finally(() => opening.current.delete(key));
    opening.current.set(key, run);
    return run;
  };

  const openClosed = async (p: ClosedProject) => {
    const chat = bookRef.current.open;
    if (await invoke<boolean>("dir_exists", { path: p.cwd })) bring((await tabFor(p)).id, chat);
    else setPendingRemove({ kind: "forget", project: p, missing: true });
  };

  const pickFolder = async () => {
    const folder = await open({ directory: true, multiple: false, title: "Pick a project folder" });
    return typeof folder === "string" ? { id: crypto.randomUUID(), name: basename(folder), cwd: folder } : null;
  };
  /** The window has the projects that are here already, and adds new ones. With none
   *  here there is only the folder to ask for. */
  const newProject = async () => {
    if (all.length || closed.length) return setPicking("open");
    const folder = await pickFolder();
    if (folder) await openProject(folder.cwd);
  };

  const openProject = async (folder: string) => {
    const chat = bookRef.current.open;
    bring((await tabFor({ name: basename(folder), cwd: folder })).id, chat);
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

  const createWorktree = (srcId: string, branch: string): Promise<Tab | { error: string }> => {
    const inFlight = creatingRef.current.get(`${srcId}::${branch.trim()}`);
    if (inFlight) return inFlight;
    const run = createWorktreeOnce(srcId, branch);
    creatingRef.current.set(`${srcId}::${branch.trim()}`, run);
    return run.finally(() => creatingRef.current.delete(`${srcId}::${branch.trim()}`));
  };

  const createWorktreeOnce = async (srcId: string, branch: string): Promise<Tab | { error: string }> => {
    const src = tabs.find((t) => t.id === srcId);
    if (!src?.cwd) return { error: "not a git project (home is not a repo)" };
    const branchName = branch.trim().replace(/[^A-Za-z0-9._/-]/g, "-").replace(/^-+|-+$/g, "");
    if (!branchName) return { error: "invalid branch name" };
    const dirName = branchName.replace(/\//g, "-");
    // New worktrees branch off the configured base branch (Settings → Workspace),
    // or the main worktree's HEAD when unset. Sanitised the same way as the branch.
    const baseBranch = settingsStore.getSnapshot().workspace.baseBranch.trim().replace(/[^A-Za-z0-9._/-]/g, "");
    // Resolve the MAIN worktree, ignore the managed folder locally, create the
    // worktree + branch, and print its path (or ERR:…). One script round-trip;
    // the script itself lives in shellScripts.ts (PowerShell + sh).
    const script = createWorktreeScript({ dirName, branchName, baseBranch });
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
    const repoRoot = wtPath.split("/.octoshell/")[0];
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
    return tabFor({ name, cwd: wtPath, worktree: { repoRoot, parentId } });
  };

  // Worktrees that exist in a repo but have NO tab — created in an earlier
  // session, or left behind when a tab was closed without removing them. They
  // were completely invisible here while still holding their branch checked out,
  // so `git checkout <branch>` in the base repo failed with "already used by
  // worktree at …" pointing at something the user couldn't see anywhere.
  /** Folders being deleted now. */
  const deleting = useRef(new Set<string>());
  const [unopened, setUnopened] = useState<Record<string, WorktreeRef[]>>({});
  useEffect(() => {
    let cancelled = false;
    const scan = async () => {
      const roots = tabs.filter((t) => !t.worktree && t.cwd);
      const found: Record<string, WorktreeRef[]> = {};
      const lists = await invoke<{ path: string; branch: string }[][]>("list_worktrees", { roots: roots.map((r) => r.cwd) });
      roots.forEach((root, i) => {
        const list = lists[i]
          // Only the ones OctoShell keeps, and not one that is on its way out.
          .filter((w) => /\/\.octoshell\/worktrees\//i.test(w.path) && !deleting.current.has(normPath(w.path)))
          .filter((w) => !tabs.some((t) => samePath(t.cwd, w.path)))
          .map((w) => ({ ...w, name: w.path.split("/").pop() || w.path, repoRoot: root.cwd.replace(/\\/g, "/"), parentId: root.id }));
        if (list.length) found[root.id] = list;
      });
      if (!cancelled) setUnopened(found);
    };
    void scan();
    // Reads a few small files. Worktrees also appear from agents running git
    // directly, not just from OctoShell's own creation path.
    const t = setInterval(() => void scan(), 20000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [tabs]);

  /** Orchestrator worktree-dispatch: branch off `srcId`, focus it, and hand the
   *  new session back so the assistant can run an agent in it. On failure returns
   *  the git error VERBATIM — the caller renders it, so a dispatch that can't land
   *  says why (e.g. "worktree already exists") instead of failing silently. */
  const createWorktreeForAgent = async (
    srcId: string,
    branch: string,
    chat: string | null,
  ): Promise<{ id: string; name: string; controller: ShellController } | { error: string }> => {
    const result = await createWorktree(srcId, branch);
    if ("error" in result) return result;
    bring(result.id, chat);
    return { id: result.id, name: result.name, controller: result.controller };
  };

  /** The project whose pull requests are being picked, to try them together. */
  const [together, setTogether] = useState<{ id: string; name: string; cwd: string; chat: string | null } | null>(null);

  /** What the removal dialog is currently asking about (null = closed). */
  const [pendingRemove, setPendingRemove] = useState<
    | { kind: "tab"; id: string; name: string; path: string }
    /** A worktree's folder is still there after trying. */
    | { kind: "stuck"; name: string; path: string; repoRoot: string; lose: boolean; why: string }
    | { kind: "forget"; project: SavedProject; missing?: boolean }
    | { kind: "unopened"; path: string; name: string; repoRoot: string; parentId: string }
    | null
  >(null);

  /** Close a project tab. A worktree tab asks first what becomes of its folder.
   *  Everything else closes straight away, and waits under Closed with its history. */
  const closeProject = (id: string) => {
    if (tabs.length <= 1) return;
    const tab = tabs.find((t) => t.id === id);
    if (tab?.worktree) {
      setPendingRemove({ kind: "tab", id, name: tab.name, path: tab.cwd });
      return;
    }
    closeProjectNow(id);
  };

  /** Close a project in this chat. It goes on running if another chat has it too. */
  const closeHere = (id: string) => {
    if (alsoIn(bookRef.current, id)) edit((b) => takeFrom(b, b.open, id));
    else closeProject(id);
  };

  /** Not at work, so closing it stops nothing. */
  const atRest = (t: Tab) => {
    const s = t.controller.getSnapshot();
    return !atWork(s) && !s.busy && !t.controller.review.getSnapshot().busy;
  };
  /** Close what no chat has any more, unless it is working. */
  const closeUnused = (ids: string[]) => {
    for (const t of tabsRef.current)
      if (ids.includes(t.id) && !projectsOf(bookRef.current, bookRef.current.open).includes(t.id) && !alsoIn(bookRef.current, t.id) && atRest(t)) closeProjectNow(t.id);
  };

  /** Give the projects that were picked to the chat on screen, or to a new one. The
   *  closed ones open behind it, their terminals one after another as at a start. */
  const applyPick = async (ids: string[], added: SavedProject[]) => {
    const had = projectsOf(bookRef.current, bookRef.current.open);
    if (picking === "new") orchestratorControl()?.newChat();
    edit((b) => give(b, b.open, ids));
    if (picking === "open") closeUnused(had.filter((id) => !ids.includes(id)));
    setPicking(null);
    setWorktreeOf(null);
    const opened: Tab[] = [];
    for (const { id, name, cwd } of added) opened.push(await tabFor({ id, name, cwd }, true));
    if (opened.length) setActiveId(opened[0].id);
    for (const p of closedRef.current.filter((x) => ids.includes(x.id))) {
      if (await invoke<boolean>("dir_exists", { path: p.cwd })) opened.push(await tabFor(p, true));
      else setPendingRemove({ kind: "forget", project: p, missing: true });
    }
    for (const t of opened) await t.controller.shellReady();
  };

  /** Drop a project that is not open, and all that is stored for it. */
  const forgetClosed = (p: SavedProject) => {
    edit((b) => dropProject(b, p.id));
    forgetSession(p.id);
    assignGroup(p.id, null);
    setClosed((list) => dropClosed(list, p));
  };

  /** Delete the folder of a worktree that is not open, and then its history. The
   *  history stays while the folder does. `from` is the tab that was just closed. */
  const deleteWorktree = async (w: { name: string; path: string; repoRoot: string }, lose: boolean, from?: string) => {
    const key = normPath(w.path);
    // Never a folder that some other tab is in.
    if (deleting.current.has(key) || tabsRef.current.some((t) => t.id !== from && samePath(t.cwd, w.path))) return;
    deleting.current.add(key);
    setUnopened((u) => Object.fromEntries(Object.entries(u).map(([id, list]) => [id, list.filter((x) => !samePath(x.path, w.path))])));
    try {
      const id = from ?? closedAt(closedRef.current, w.path)?.id;
      if (id) await keeping.current.get(id);
      await invoke("remove_worktree", { repo: w.repoRoot, path: w.path, lose });
      const was = closedAt(closedRef.current, w.path);
      if (was) forgetClosed(was);
    } catch (e) {
      setPendingRemove({ kind: "stuck", name: w.name, path: w.path, repoRoot: w.repoRoot, lose, why: String(e) });
    } finally {
      deleting.current.delete(key);
    }
  };

  /** Close a worktree's tab and delete its folder. */
  const closeAndDelete = (id: string, lose: boolean) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab?.worktree || tabsRef.current.length <= 1) return;
    closeProjectNow(id);
    void deleteWorktree({ name: tab.name, path: tab.cwd, repoRoot: tab.worktree.repoRoot }, lose, id);
  };

  const closeProjectNow = (id: string, forget = false) => {
    if (tabs.length <= 1) return; // never close the last project
    const tab = tabs.find((t) => t.id === id);
    if (tab && forget) {
      tab.controller.forget();
      assignGroup(id, null);
      edit((b) => dropProject(b, id));
    } else if (tab) {
      keeping.current.set(id, tab.controller.keep());
      setClosed((list) => addClosed(list, tab, Date.now()));
    }
    tab?.controller.dispose();
    setTabs((prev) => prev.filter((t) => t.id !== id));
    if (id === activeId) setActiveId(projects.filter((t) => t.id !== id).pop()?.id ?? initial.sessionId);
  };

  // Auto-clean (Settings → Workspace = "onMerge"): periodically ask GitHub whether
  // each worktree's PR has merged/closed and, if so, remove the worktree. Reads via
  // refs so the long-lived interval always sees the latest tabs/close handler.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const cleanRef = useRef(closeAndDelete);
  cleanRef.current = closeAndDelete;

  // The test driver, only in a test build (see src/testbridge). It starts once
  // the saved projects are back, so it never opens a folder restore is about to.
  const bridgeHost = useRef<BridgeHost>(null!);
  bridgeHost.current = { tabs, activeId, select: reveal, open: openProject, close: closeProject };
  useEffect(() => {
    if (!__TEST_BRIDGE__ || !hydrated || !isTestBuild()) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void import("./testbridge/testBridge").then((m) => {
      if (!gone) stop = m.startTestBridge(() => bridgeHost.current);
    });
    return () => {
      gone = true;
      stop?.();
    };
  }, [hydrated]);
  useEffect(() => {
    const tick = async () => {
      if (settingsStore.getSnapshot().workspace.autoClean !== "onMerge") return;
      // Only while OctoShell is the window you are actually looking at.
      //
      // `gh` occasionally starts a second `gh` (a token refresh, seen once after
      // hours idle), whose `tzutil` child allocates its own console -- and on a
      // machine with Windows Terminal as the default terminal application, that
      // opens a real terminal window for a moment. One `gh` every five minutes
      // makes that rare, but rare is not never, and the moment it lands over a
      // full-screen game is the moment it is worst. Nothing here is time
      // critical: it decides when an already-finished worktree leaves the
      // sidebar, which nobody is waiting on while looking at something else.
      if (document.hidden || !document.hasFocus()) return;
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
        const finished = parseFinishedWorktrees(out);
        for (const t of group) {
          const prHead = finished.get(normPath(t.cwd));
          if (!prHead || !atRest(t)) continue;
          // One with work of its own stays, for the user to decide.
          if (await invoke<boolean>("worktree_is_spent", { path: t.cwd, prHead })) cleanRef.current(t.id, false);
        }
      }
    };
    // Five minutes rather than two: this only decides when a finished worktree
    // disappears, and every tick costs two subprocesses per repository.
    const iv = setInterval(() => void tick(), 300000);
    return () => clearInterval(iv);
  }, []);

  // Workspace keyboard shortcuts: Ctrl+… on Windows/Linux, ⌘… on macOS.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // From the hub they would act on projects that are not on screen.
      if (!hasModKey(e) || workspace !== "coding") return;
      if (e.key === "t") { e.preventDefault(); void newProject(); }
      else if (e.key === "w") { e.preventDefault(); if (projects.length) closeHere(activeId); }
      else if (e.shiftKey && (e.key === "K" || e.key === "k")) { e.preventDefault(); active.controller.clear(); }
      else if (/^[1-9]$/.test(e.key)) {
        const i = Number(e.key) - 1;
        if (i < projects.length) { e.preventDefault(); setActiveId(projects[i].id); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, book, activeId, workspace]);

  // Going out of sight took the keyboard from whatever had it: a terminal, an input.
  useEffect(() => {
    if (workspace !== "coding") return;
    const had = hadKeys.current;
    hadKeys.current = null;
    if (had instanceof HTMLElement && had !== document.body && had.isConnected) had.focus();
    else if (!active.controller.getSnapshot().interacting) active.controller.focusInput?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace]);

  // Attach the managed-services event stream once, so the bottom ServiceBar shows
  // any server OctoShell starts (from the shell offer or, later, QA mode).
  useEffect(() => {
    serviceStore.init();
    modStore.start();
  }, []);

  // Answer the mobile server's questions about live state. Registered once and
  // reading tabs through the ref, so it never re-subscribes as projects change.
  useEffect(() => startMobileBridge(() => tabsRef.current), []);


  // Each column's content, by id. Built here rather than inline in the loop so
  // the JSX below is the layout and nothing else.
  const asTab = (t: Tab) => ({ id: t.id, name: t.name, parentId: t.worktree?.parentId, controller: t.controller });
  const panels: Record<ColumnId, React.ReactNode> = {
    projects: (
      <ProjectSidebar
        tabs={projects.map(asTab)}
        others={others.map(asTab)}
        onPick={() => setPicking("open")}
        onCloseAll={closeProject}
        isShared={(id) => !!alsoIn(book, id)}
        activeId={active.id}
        onSelect={setActiveId}
        onClose={closeHere}
        onRemove={(id) => {
          const project = tabs.find((t) => t.id === id);
          if (project) setPendingRemove({ kind: "forget", project });
        }}
        closed={listedClosed(closed, projects.map((t) => t.id))}
        onOpenClosed={(p) => void openClosed(p)}
        onRemoveClosed={(project) => setPendingRemove({ kind: "forget", project })}
        onNew={newProject}
        onNewWorktree={(id) => { setWorktreeOf(id); setPicking("open"); }}
        onBring={(id) => bring(id)}
        onOpenSettings={() => { setSettingsInit({ tab: "agents" }); setSettingsOpen(true); }}
        onOpenProjectScripts={(cwd) => { setSettingsInit({ tab: "projects", focusCwd: cwd }); setSettingsOpen(true); }}
        onTestTogether={(id) => {
          const t = tabs.find((x) => x.id === id);
          if (t) setTogether({ id, name: t.name, cwd: t.cwd, chat: bookRef.current.open });
        }}
        unopened={unopened}
        onOpenWorktree={async (w) => {
          const chat = bookRef.current.open;
          const tab = await adoptWorktree(w.path, w.name, w.repoRoot, w.parentId);
          bring(tab.id, chat);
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
        // Not the groups whose projects are all closed or in other chats.
        groups={groupsState.groups.filter((g) => projects.some((t) => groupsState.assign[t.id] === g.id) || ![...others, ...closed].some((t) => groupsState.assign[t.id] === g.id))}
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
      <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-edge bg-panel">
        {firstSteps && <FirstSteps controller={active.controller} project={projects.length ? active.name : null} onFolder={newProject} onClose={closeFirstSteps} />}
        <div className={`relative min-h-0 flex-1 ${firstSteps && projects.length === 0 ? "hidden" : ""}`}>
        {projects.length === 0 && <EmptyWorkspace onNew={newProject} onPick={others.length || closed.length ? () => setPicking("open") : undefined} />}
        {/* Those of other chats too, so changing chat only shows and hides. */}
        {all.map((t) => (
          <CenterPanel key={t.id} controller={t.controller} active={t.id === active.id} />
        ))}
        <AwayCard tabs={() => tabsRef.current} onOpen={reveal} />
        </div>
      </div>
    ),
    orchestrator: (
      <AiSidebar
        tabs={projects.map(asTab)}
        all={all.map(asTab)}
        lastChat={book.open}
        projectsIn={(chat) => bookRef.current.chats[chat] ?? []}
        onOpenChat={openChat}
        onNewChat={(chat) => edit((b) => startChat(b, chat))}
        onPickNew={() => setPicking("new")}
        onDeleteChat={(chat) => {
          const had = bookRef.current.chats[chat] ?? [];
          edit((b) => dropChat(b, chat));
          closeUnused(had);
        }}
        activeId={active.id}
        onSelect={setActiveId}
        onCreateWorktree={createWorktreeForAgent}
        onCloseProject={closeProject}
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
      {onboarding && (
        <OnboardingOverlay
          onDone={(first) => {
            setOnboarding(false);
            if (first) showFirstSteps(true);
          }}
        />
      )}
      {!onboarding && preloading && <StartupOverlay progress={preloadProgress} count={tabs.length} />}
      <Titlebar />
      <div className="relative flex flex-1 flex-col overflow-hidden bg-well">
        {/* Out of sight and not taken away while the hub is in front: agents and terminals
            go on, and coming back has nothing to lay out again. */}
        <div className={`relative flex flex-1 overflow-hidden p-2 ${workspace === "coding" ? "" : "invisible"}`}>
          {columns.map((id, i) => (
            <Fragment key={id}>
              {/* A handle sits between two columns and resizes whichever of them is
                  a sidebar: the one on its left grows with the drag, the one on its
                  right shrinks. With two sidebars side by side the left one wins,
                  which keeps the direction of a drag predictable. */}
              {i > 0 && <ResizeHandle onDrag={(dx) => resizeAt(i, dx)} onReset={() => resetAt(i)} />}
              {/* Every column has the same wrapper, so that a new order moves them
                  and doesn't make them again. */}
              <div className={`grid min-h-0 ${i === 1 ? "grid-rows-[auto_minmax(0,1fr)]" : "grid-rows-[minmax(0,1fr)]"} ${id === "work" ? "min-w-0 flex-1 grid-cols-[minmax(0,1fr)]" : "shrink-0"}`}>
                {i === 1 && <HubBar key="hub" projects={all.map((t) => t.controller)} workspace={workspace} onOpen={goTo} />}
                <Fragment key="panel">{panels[id]}</Fragment>
              </div>
            </Fragment>
          ))}
        {strategyOpen && (
          <StrategyPanel
            projects={projects.map(asTab)}
            inset={strategyInset}
            onClose={() => setStrategyOpen(false)}
          />
        )}
        </div>
        {workspace === "media" && (
          <div className="absolute inset-0 flex flex-col p-2">
            <HubBar projects={all.map((t) => t.controller)} workspace={workspace} onOpen={goTo} />
            <MediaWorkspace onSettings={() => { setSettingsInit({ tab: "promos" }); setSettingsOpen(true); }} />
          </div>
        )}
        {!workspace && <MainHub projects={all.map((t) => t.controller)} onOpen={goTo} />}
        {settingsOpen && (
          <div className="absolute inset-0 z-40">
            <SettingsPage
              initialTab={settingsInit?.tab}
              focusProjectCwd={settingsInit?.focusCwd}
              projects={tabs.map((t) => ({ id: t.id, name: t.name, cwd: t.controller.getCwd(), parentId: t.worktree?.parentId, configDir: t.controller.getSnapshot().agentConfigDir }))}
            onApplyProfileToAll={(profileId) => {
              const { provider } = settingsStore.getSnapshot().agent;
              const dir = settingsStore.configDirFor(profileId, provider);
              for (const t of tabs) if (configDirEnvFor(t.controller.ownProvider()) === configDirEnvFor(provider)) t.controller.setAgentConfigDir(dir);
            }}
              onClose={() => setSettingsOpen(false)}
              onShowOnboarding={() => {
                setSettingsOpen(false);
                setOnboarding(true);
              }}
              onShowFirstSteps={() => {
                setSettingsOpen(false);
                goTo("coding");
                showFirstSteps(true);
              }}
              onCodexLogin={(dir) => {
                if (!active.controller.signInToCodex(dir)) return false;
                setSettingsOpen(false);
                goTo("coding");
                return true;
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
                goTo("coding");
              }}
            />
          </div>
        )}
        <UpdatePrompt />
        {picking && (
          <ProjectPicker
            fresh={picking === "new"}
            list={[
              ...all.map((t) => ({ id: t.id, name: t.name, cwd: t.cwd, parentId: t.worktree?.parentId, open: true, working: atWork(t.controller.getSnapshot()) })),
              ...closed.filter((p) => !p.worktree).map((p) => ({ id: p.id, name: p.name, cwd: p.cwd, open: false, working: false })),
            ]}
            current={projects.map((t) => t.id)}
            groups={groupsState.groups}
            assign={groupsState.assign}
            onAssign={assignGroup}
            onCreateGroup={createGroup}
            onRenameGroup={renameGroup}
            onSetGroupColor={setGroupColor}
            palette={GROUP_COLORS}
            onDeleteGroup={deleteGroup}
            worktreeOf={worktreeOf}
            front={active.worktree?.parentId ?? active.id}
            onWorktree={(id, branch) => createWorktreeForAgent(id, branch, bookRef.current.open)}
            onFolder={pickFolder}
            onDone={(ids, added) => void applyPick(ids, added)}
            onCancel={() => { setPicking(null); setWorktreeOf(null); }}
          />
        )}
        {together && (
          <TogetherDialog
            key={together.id}
            name={together.name}
            cwd={together.cwd}
            worktree={(branch) => createWorktreeForAgent(together.id, branch, together.chat)}
            onClose={() => setTogether(null)}
          />
        )}
        {pendingRemove?.kind === "tab" && (
          <WorktreeDialog
            open
            name={pendingRemove.name}
            path={pendingRemove.path}
            onCancel={() => setPendingRemove(null)}
            onConfirm={(fromDisk, lose) => {
              const { id } = pendingRemove;
              setPendingRemove(null);
              if (fromDisk) closeAndDelete(id, lose);
              else closeProjectNow(id);
            }}
          />
        )}
        {pendingRemove?.kind === "forget" && (
          <ConfirmRemove
            title={pendingRemove.missing ? `The folder of "${pendingRemove.project.name}" is not there` : `Remove "${pendingRemove.project.name}" from OctoShell?`}
            message={
              pendingRemove.missing
                ? `${pendingRemove.project.cwd} was moved, renamed or deleted, so it can't be opened. If it will not come back, remove it here. That deletes its history in OctoShell.`
                : "This deletes its history and its agent's conversation in OctoShell, and can't be undone. The project's files are not touched."
            }
            onCancel={() => setPendingRemove(null)}
            onConfirm={() => {
              const { project } = pendingRemove;
              setPendingRemove(null);
              if (tabs.some((t) => t.id === project.id)) closeProjectNow(project.id, true);
              else forgetClosed(project);
            }}
          />
        )}
        {pendingRemove?.kind === "unopened" && (
          <WorktreeDialog
            open={false}
            name={pendingRemove.name}
            path={pendingRemove.path}
            onCancel={() => setPendingRemove(null)}
            onConfirm={(_, lose) => {
              setPendingRemove(null);
              void deleteWorktree(pendingRemove, lose);
            }}
          />
        )}
        <PortBusyDialog />
        {hydrated && <RestartServersDialog />}
        {pendingRemove?.kind === "stuck" && (
          <ConfirmRemove
            title={`"${pendingRemove.name}" was not deleted`}
            message={`${pendingRemove.path}: ${pendingRemove.why}.`}
            confirmLabel="Try again"
            onCancel={() => setPendingRemove(null)}
            onConfirm={() => {
              setPendingRemove(null);
              void deleteWorktree(pendingRemove, pendingRemove.lose);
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
      <img src={logoUrl} alt="" className="h-16 w-16 animate-pulse" />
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
    root.classList.remove("trace-fast", "trace-normal", "trace-stealth", "trace-static");
    if (appearance.traceSpeed !== "normal") root.classList.add(`trace-${appearance.traceSpeed}`);
  }, [appearance.traceSpeed]);
  useEffect(() => applyFonts(appearance), [appearance]);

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
function EmptyWorkspace({ onNew, onPick }: { onNew: () => void; onPick?: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 overflow-y-auto p-8 text-center">
      <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-edge bg-card text-2xl">
        <FolderIcon />
      </div>
      <div>
        <h2 className="text-lg font-semibold text-gray-100">{onPick ? "This chat has no projects" : "No projects yet"}</h2>
        <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted">
          {onPick
            ? "The orchestrator sees only the projects you add here. What other chats have stays open there, and its agents go on working."
            : "Add a folder and OctoShell opens a terminal in it, follows its git branches, and gives it its own coding agent. Add a few and the orchestrator can work across all of them."}
        </p>
      </div>
      {onPick && (
        <button onClick={onPick} className="rounded-lg border border-edge bg-card px-4 py-2 text-sm font-semibold text-gray-100 hover:border-accent">
          Choose projects
        </button>
      )}
      {!onPick && (
        <button
          onClick={onNew}
          className="rounded-lg bg-accent/25 px-4 py-2 text-sm font-semibold text-gray-100 transition-colors hover:bg-accent/35"
        >
          <PlusIcon /> Add your first project
        </button>
      )}
      {!onPick && <p className="text-xs text-muted">Any folder works. A git repository gets worktrees too.</p>}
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
  const { taskSteps } = useSettings().workspace;
  const { blocks, cwd, busy, input, altScreen, interacting, mode, agentBusy, agentChecking, agentOrchestrated, agentQueue, agentModel, agentEffort, agentThought, agentProvider, agentLent, agentConfigDir, agentTokens, agentContext, agentSessionId, agentProgress, agentApiKey, agentMcp, agentInTerminal, agentApproval } = useShell(controller);
  const reviewSnap = useReview(controller);
  const [view, setView] = useState<CenterView>("coding");
  // The Review view only exists while a review agent is active; fall back to Coding
  // if it's gone (or was never started).
  const showReview = view === "review" && reviewSnap.active;

  return (
    <section
      className={`absolute inset-0 flex-col gap-2 overflow-hidden p-2 ${active ? "flex" : "hidden"}`}
    >
      {/* A trace bar that fills as the agent completes its planned steps. */}
      {taskSteps !== "off" && agentProgress && agentProgress.length > 0 && (
        <div className="shrink-0 rounded-lg border border-edge bg-card px-3 py-1.5">
          <TraceProgress steps={agentProgress} busy={agentBusy} />
        </div>
      )}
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
        agentChecking={agentChecking}
        agentOrchestrated={agentOrchestrated}
        agentQueue={agentQueue}
        agentModel={agentModel}
        agentEffort={agentEffort}
        agentThought={agentThought}
        agentProvider={agentProvider}
        agentLent={agentLent}
        agentConfigDir={agentConfigDir}
        agentTokens={agentTokens}
        agentContext={agentContext}
        agentSessionId={agentSessionId}
        agentApiKey={agentApiKey}
        agentMcp={agentMcp}
        agentInTerminal={agentInTerminal}
        agentApproval={agentApproval}
      />
      </>
      )}
      </div>
    </section>
  );
});
