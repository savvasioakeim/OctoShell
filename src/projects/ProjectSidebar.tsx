import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import type { GitStat, Group, WorktreeRef } from "../App";
import type { ClosedRow } from "./closedProjects";
import type { ShellController, ShellSnapshot } from "../shell/ShellController";
import { statusOf, STATUS_COLOR as COLOR, STATUS_LABEL as LABEL } from "../shell/agentStatus";
import { useNow } from "../blocks/Vitals";
import { useDismiss } from "../util/useDismiss";
import { useAdapt, usePalette } from "../util/usePalette";
import { FoldButton, type FoldControl } from "../chrome/Rails";
import { Icon } from "../ui/icons";
import { MARK_CONTRAST, TEXT_CONTRAST } from "../util/theme";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { menuTaskKey } from "../util/drafts";
import { launchPlace } from "../util/place";
import { usePlacePart } from "../util/usePlacePart";
import { useDraft } from "../util/useDraft";
import { ServicesView } from "../services/ServicesView";
import { useServices, serviceStore } from "../services/serviceStore";
import { PortsView } from "../ports/PortsView";
import { projectConfigStore } from "./projectConfig";
import { orchestratorReady, requestWorktreeQa } from "../strategy/orchestratorBridge";
import { taskJournal } from "../tasks/taskJournal";
import { openManualTesting, useManualRun } from "../qa/manualTesting";
import { SmartPrButton } from "../macros/SmartPrButton";
import { SmartCommitItem } from "../macros/SmartCommitItem";

export interface ProjectTab {
  id: string;
  name: string;
  /** The project's folder as stored (the live one is the controller's). */
  cwd: string;
  /** If set, this project is a worktree nested under that parent project. */
  parentId?: string;
  /** Live controller — drives the board node's status color. Unset while the
   *  tab isn't built yet (Task 4.3b): its row shows from data, as idle. */
  controller?: ShellController;
}

interface Props {
  tabs: ProjectTab[];
  activeId: string;
  onSelect: (id: string) => void;
  /** Build a tab that isn't built yet, for an item that gives its agent work. */
  onBuild: (id: string) => Promise<ShellController | null>;
  onClose: (id: string) => void;
  /** Remove from OctoShell, after a confirm: forget the project's history and settings. */
  onRemove: (id: string) => void;
  /** Projects closed but kept, newest first. */
  closed: ClosedRow[];
  onReopen: (rootId: string) => void;
  /** Remove a Closed entry from OctoShell, after a confirm. */
  onRemoveClosed: (rootId: string) => void;
  onNew: () => void;
  onNewWorktree: (branch: string) => void;
  onOpenSettings: () => void;
  /** Open Settings on the Project Scripts tab, focused on this project's cwd. */
  onOpenProjectScripts: (cwd: string) => void;
  /** Merge the ready PRs into this project's `<branch>-testing` worktree and
   *  open a QA tab per PR. */
  onManualTesting: (id: string) => void;
  /** Worktrees present in each project's repo that have no tab, keyed by parent
   *  project id. Surfaced so a checked-out branch can never be invisible. */
  unopened?: Record<string, WorktreeRef[]>;
  onOpenWorktree?: (w: WorktreeRef) => void | Promise<void>;
  onRemoveWorktree?: (w: WorktreeRef) => void;
  width: number;
  /** The header's fold button; absent when the column can't fold or unfold. */
  fold?: FoldControl;
  stats: Map<string, GitStat>;
  groups: Group[];
  assign: Record<string, string>;
  onAssign: (projectId: string, groupId: string | null) => void;
  onCreateGroup: (name: string) => string;
  onReorder: (dragId: string, targetId: string, pos: "before" | "after") => void;
  onReorderGroup: (dragId: string, targetId: string, pos: "before" | "after") => void;
  onSetGroupColor: (groupId: string, color: string) => void;
  onRenameGroup: (groupId: string, name: string) => void;
  onDeleteGroup: (groupId: string) => void;
  palette: string[];
}

type Ctx = { x: number; y: number; kind: "project" | "group" | "blank"; id?: string };

// Agent status colors/labels/statusOf now live in shell/agentStatus, shared with
// the orchestrator's Agents panel.

/** Subscribe to every controller, but re-render ONLY when a field the board
 *  actually shows changes (busy / agentBusy / orchestrated status). Controllers
 *  emit on every streamed token/output line; re-rendering the whole board SVG
 *  that often (× every open project) was a real source of jank during agent
 *  runs. A cheap status signature filters those out. */
function useAllSnapshots(tabs: ProjectTab[]): Map<string, ShellSnapshot> {
  const [, force] = useReducer((x) => x + 1, 0);
  // Only built tabs are listened to; one not built yet reads as idle (4.3b).
  const built = tabs.filter((t): t is ProjectTab & { controller: ShellController } => !!t.controller);
  const ids = built.map((t) => t.id).join(",");
  const sigRef = useRef("");
  useEffect(() => {
    const computeSig = () => {
      let s = "";
      for (const t of built) {
        const x = t.controller.getSnapshot();
        s += `${t.id}:${x.busy ? 1 : 0}${x.agentBusy ? 1 : 0}${x.agentOrchestrated ? 1 : 0};`;
      }
      return s;
    };
    sigRef.current = computeSig();
    const recompute = () => {
      const s = computeSig();
      if (s !== sigRef.current) {
        sigRef.current = s;
        force();
      }
    };
    const unsubs = built.map((t) => t.controller.subscribe(recompute));
    return () => unsubs.forEach((u) => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  const m = new Map<string, ShellSnapshot>();
  for (const t of built) m.set(t.id, t.controller.getSnapshot());
  return m;
}

// ---------------------------------------------------------------------------
// Board geometry — a PCB-style spine with right-angle branches (group → project
// → worktree). All x's are px from the content's left edge; y's are measured.
// ---------------------------------------------------------------------------
const SPINE_X = 9; // the clean vertical bus
// Node x and row left-padding BY DEPTH (1-indexed). The spine connects only to
// depth-1 junctions (ungrouped projects + group nodes); deeper levels branch off
// their parent node, so groups read as distinct sub-trees.
//   depth 1 = ungrouped project / group node
//   depth 2 = grouped project / worktree of an ungrouped project
//   depth 3 = worktree of a grouped project
const X = [0, 30, 52, 74];
const PAD_X = [0, 40, 62, 84];
const GROUP_R = 5;
const NODE_R = 4.5;
const WT_R = 3.5;
const TRACE = "#3a3f58"; // neutral trace (ungrouped / spine)

/** "#RRGGBB" → "rgba(r,g,b,a)" for soft tints of the group palette colors. */
function hexToRgba(hex: string, a: number): string {
  const n = parseInt(hex.replace("#", ""), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
const WT_TRACE = "#454b63"; // worktree branch — neutral gray, a notch above the spine
const FLOW = "#b794f6"; // orchestrator "tentacle reaching" current (accent)
const ROOT_Y = 13; // the spine's root node sits here; items start below it
const ROOT_R = 5;

type Geo = { rows: Record<string, number>; groups: Record<string, number>; height: number };

/** An outline (no-fill) chevron: points right when collapsed, rotates down when
 *  open. Inherits color via currentColor. */
function Chevron({ open }: { open: boolean }) {
  return <Icon name="chevron-right" className={`h-3 w-3 transition-transform duration-[120ms] ${open ? "rotate-90" : ""}`} />;
}

/** When a project was closed, in at most six characters so the name keeps the
 *  room in a narrow panel: the time today (24-hour, as the feed shows it), the
 *  weekday within a week, else the date. Empty for an entry stored without a time. */
function closedWhen(ts: number, now = Date.now()): string {
  if (!ts) return "";
  const d = new Date(ts);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(d)) / 86_400_000);
  if (days <= 0) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (days < 7) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

/**
 * Left rail: a "circuit board" of projects organised into named, color-coded,
 * reorderable groups. A vertical spine runs down the left; group markers sit on
 * it, projects branch off with right-angle traces, and worktrees branch off
 * their project — each branch tipped with a live status node (idle/active/done/
 * error). Click or right-click a node like its row. Drag to reorder / regroup;
 * right-click for menus. Everything persists.
 */
export function ProjectSidebar(props: Props) {
  const {
    tabs, activeId, onSelect, onClose, onNew, onNewWorktree, onOpenSettings, width, fold, stats,
    groups: rawGroups, assign, onAssign, onReorder, onReorderGroup, unopened, onOpenWorktree,
    onRemoveWorktree, closed, onReopen, onRemoveClosed,
  } = props;

  // A group is told apart by its colour, and those eight colours were picked
  // against a near-black window. On a light theme the pale ones vanish, so
  // they are adapted here, once, rather than at each of the six places that
  // draws one (label, chevron, tint, spine trace, node fill, menu dot). On a
  // dark theme `adapt` returns them unchanged.
  const adapt = useAdapt();
  const adaptText = (hex: string) => adapt(hex, TEXT_CONTRAST);
  const lightWindow = usePalette().mode === "light";
  const groups = useMemo(
    () => rawGroups.map((g) => ({ ...g, color: adapt(g.color, MARK_CONTRAST) })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- adapt is new on every palette change, which is the point
    [rawGroups, adapt],
  );

  const snaps = useAllSnapshots(tabs);

  const [wtInput, setWtInput] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [dragGroup, setDragGroup] = useState<string | null>(null);
  const [overGroup, setOverGroup] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [rename, setRename] = useState("");
  // Which body the left panel shows: the project board, the managed services, or
  // the open-ports manager.
  const [leftTab, setLeftTab] = useState<"projects" | "services" | "ports">(() => launchPlace().leftTab ?? "projects");
  usePlacePart({ leftTab });
  const services = useServices();
  const [geo, setGeo] = useState<Geo>({ rows: {}, groups: {}, height: 0 });
  // Collapsed groups (hide their projects) and projects (hide their worktrees),
  // so a busy workspace can be tidied. Persisted.
  const [collapsed, setCollapsed] = useState<{ groups: string[]; projects: string[] }>(() =>
    loadJSON(KEY.collapsed, { groups: [], projects: [] }),
  );
  useEffect(() => { saveJSON(KEY.collapsed, collapsed); }, [collapsed]);
  const gCollapsed = new Set(collapsed.groups);
  const pCollapsed = new Set(collapsed.projects);
  const toggleGroup = (id: string) =>
    setCollapsed((c) => ({
      ...c,
      groups: c.groups.includes(id) ? c.groups.filter((x) => x !== id) : [...c.groups, id],
    }));
  const toggleProject = (id: string) =>
    setCollapsed((c) => ({
      ...c,
      projects: c.projects.includes(id) ? c.projects.filter((x) => x !== id) : [...c.projects, id],
    }));

  // Measure each row's and group header's center Y relative to the content box
  // (which the board SVG overlays and scrolls with), so traces align to rows.
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());
  const groupRefs = useRef<Map<string, HTMLElement>>(new Map());
  const rafRef = useRef(0);
  const lastRef = useRef("");
  const measure = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const box = contentRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const top = rect.top;
      const rows: Record<string, number> = {};
      const grps: Record<string, number> = {};
      rowRefs.current.forEach((el, id) => {
        const r = el.getBoundingClientRect();
        rows[id] = Math.round(r.top - top + r.height / 2);
      });
      groupRefs.current.forEach((el, id) => {
        const r = el.getBoundingClientRect();
        grps[id] = Math.round(r.top - top + r.height / 2);
      });
      const height = Math.round(rect.height);
      const key = JSON.stringify([rows, grps, height]);
      if (key !== lastRef.current) {
        lastRef.current = key;
        setGeo({ rows, groups: grps, height });
      }
    });
  }, []);

  useLayoutEffect(() => { measure(); }, [measure, tabs, groups, assign, stats, width, collapsed]);
  useEffect(() => {
    const box = contentRef.current;
    if (!box) return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  const groupOf = (id: string) => groups.find((g) => g.id === assign[id]) ?? null;
  // Worktrees nest under their parent; everything else is top-level.
  const isChild = (t: ProjectTab) => !!t.parentId && tabs.some((p) => p.id === t.parentId);
  const childrenOf = (id: string) => tabs.filter((t) => t.parentId === id && isChild(t));
  const topLevel = tabs.filter((t) => !isChild(t));
  const ungrouped = topLevel.filter((t) => !groupOf(t.id));
  // The group the active project belongs to (via its parent if it's a worktree),
  // so we can faintly tint the whole group while one of its projects is active.
  const activeTab = tabs.find((t) => t.id === activeId);
  const activeAnchorId = activeTab && isChild(activeTab) ? activeTab.parentId! : activeId;
  const activeGroupId = assign[activeAnchorId] || null;
  const endDrag = () => { setDragId(null); setOver(null); setDragGroup(null); setOverGroup(null); };
  const ctxId = ctx?.kind === "project" ? ctx.id : undefined;
  const openCtx = (e: React.MouseEvent, kind: Ctx["kind"], id?: string) => {
    e.preventDefault();
    e.stopPropagation();
    setCtx({ x: e.clientX, y: e.clientY, kind, id });
    if (kind === "group") setRename(groups.find((g) => g.id === id)?.name ?? "");
  };
  /** The same menu from the keyboard: the menu key or Shift+F10 on a focused
   *  row opens it under the row. True when the key was used. */
  const ctxKey = (e: React.KeyboardEvent<HTMLElement>, kind: Ctx["kind"], id?: string) => {
    if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return false;
    e.preventDefault();
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    setCtx({ x: r.left + 12, y: r.bottom, kind, id });
    if (kind === "group") setRename(groups.find((g) => g.id === id)?.name ?? "");
    return true;
  };

  const renderRow = (
    t: ProjectTab,
    depth: number,
    toggle?: { collapsed: boolean; onToggle: () => void },
  ) => {
    const active = t.id === activeId;
    const stat = stats.get(t.id);
    const isWt = !!t.parentId; // a worktree row (not draggable, gets the worktree mark)
    const style: React.CSSProperties = { paddingLeft: PAD_X[depth] ?? PAD_X[PAD_X.length - 1] };
    if (over?.id === t.id) {
      style.boxShadow = over.pos === "before" ? "inset 0 2px 0 #7E57C2" : "inset 0 -2px 0 #7E57C2";
    }
    return (
      <div
        key={t.id}
        draggable={!isWt}
        tabIndex={0}
        role="button"
        aria-current={active ? "true" : undefined}
        onClick={() => onSelect(t.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || ctxKey(e, "project", t.id)) return;
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(t.id); }
        }}
        onContextMenu={(e) => openCtx(e, "project", t.id)}
        onDragStart={(e) => { setDragId(t.id); e.dataTransfer.effectAllowed = "move"; }}
        onDragEnd={endDrag}
        onDragOver={(e) => {
          if (!dragId || dragId === t.id || isWt) return;
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          setOver({ id: t.id, pos: e.clientY < r.top + r.height / 2 ? "before" : "after" });
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (!isWt && dragId && dragId !== t.id) {
            onReorder(dragId, t.id, over?.pos ?? "before");
            onAssign(dragId, groupOf(t.id)?.id ?? null);
          }
          endDrag();
        }}
        style={style}
        className={`group cursor-pointer rounded-sm py-1 pr-2 transition-colors focus-visible:-outline-offset-2 ${
          dragId === t.id ? "opacity-50" : ""
        } ${active ? "bg-accent/25 text-gray-100" : "text-muted hover:bg-edge/60"} ${
          // The open context menu says which row it belongs to -- otherwise, with
          // the menu drawn wherever it fits, that is a guess.
          ctxId === t.id ? "bg-accent/15 text-gray-100 ring-1 ring-inset ring-accent/70" : ""
        }`}
      >
        {/* Measure the NAME line (not the whole row) so the board node lines up
            with the name even when a branch sub-line is shown below it. */}
        <div
          ref={(el) => { if (el) rowRefs.current.set(t.id, el); else rowRefs.current.delete(t.id); }}
          className="flex items-center gap-1.5 text-[13px]"
        >
          {isWt && <Icon name="worktree" brand title="git worktree" className="h-3 w-3" />}
          <span className="min-w-0 truncate" title={t.controller?.getCwd() ?? t.cwd}>{t.name}</span>
          {toggle && (
            <button
              onClick={(e) => { e.stopPropagation(); toggle.onToggle(); }}
              className="ml-0.5 flex shrink-0 items-center text-muted hover:text-gray-200"
              title={toggle.collapsed ? `Expand worktrees` : `Collapse worktrees`}
            >
              <Chevron open={!toggle.collapsed} />
            </button>
          )}
          <span className="flex-1" />
          {/* A chat's last project closes too: a chat with none is valid (H24). */}
          <button
            onClick={(e) => { e.stopPropagation(); onClose(t.id); }}
            className="opacity-0 transition-opacity hover:text-red-300 group-hover:opacity-100"
            title="Close project"
          >
            ×
          </button>
        </div>
        {stat && (
          <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted">
            <span className="inline-flex min-w-0 items-center gap-1"><Icon name="git-branch" className="h-3 w-3" /><span className="truncate">{stat.branch}</span></span>
            {(stat.added > 0 || stat.removed > 0) && (
              <span className="ml-auto flex shrink-0 gap-1 font-medium">
                {stat.added > 0 && <span className="text-green-400">+{stat.added}</span>}
                {stat.removed > 0 && <span className="text-red-400">−{stat.removed}</span>}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderGroupHeader = (g: Group, isCollapsed: boolean, onToggle: () => void) => (
    <div
      ref={(el) => { if (el) groupRefs.current.set(g.id, el); else groupRefs.current.delete(g.id); }}
      draggable
      tabIndex={0}
      onKeyDown={(e) => { if (e.target === e.currentTarget) ctxKey(e, "group", g.id); }}
      onContextMenu={(e) => openCtx(e, "group", g.id)}
      onDragStart={(e) => { setDragGroup(g.id); e.dataTransfer.effectAllowed = "move"; }}
      onDragEnd={endDrag}
      onDragOver={(e) => {
        if (dragGroup && dragGroup !== g.id) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          setOverGroup({ id: g.id, pos: e.clientY < r.top + r.height / 2 ? "before" : "after" });
        } else if (dragId) {
          e.preventDefault();
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (dragGroup && dragGroup !== g.id) onReorderGroup(dragGroup, g.id, overGroup?.pos ?? "before");
        else if (dragId) onAssign(dragId, g.id);
        endDrag();
      }}
      style={{
        paddingLeft: PAD_X[1],
        ...(overGroup?.id === g.id
          ? { boxShadow: overGroup.pos === "before" ? "inset 0 2px 0 #7E57C2" : "inset 0 -2px 0 #7E57C2" }
          : {}),
      }}
      className={`flex cursor-grab items-center gap-1 rounded-sm py-1 pr-1 focus-visible:-outline-offset-2 ${dragGroup === g.id ? "opacity-50" : ""}`}
      title="Drag to reorder · right-click for options"
    >
      <span
        className="min-w-0 truncate text-[10px] font-semibold uppercase tracking-wider"
        // 2.2:1 is enough for the dot beside it and nowhere near enough for
        // 10px letters; `adapt` only ever moves further, so asking twice is
        // safe and this is the one place that knows it is drawing text.
        style={{ color: adaptText(g.color) }}
      >
        {g.name}
      </span>
      <button
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className="ml-0.5 flex shrink-0 items-center hover:opacity-80"
        style={{ color: adaptText(g.color) }}
        title={isCollapsed ? "Expand group" : "Collapse group"}
      >
        <Chevron open={!isCollapsed} />
      </button>
      <span className="flex-1" />
    </div>
  );

  // A project at `depth` followed by its nested worktree children (collapsible).
  const renderProject = (t: ProjectTab, depth: number) => {
    const kids = childrenOf(t.id);
    const hidden = unopened?.[t.id] ?? [];
    const isCollapsed = pCollapsed.has(t.id);
    const hasChildren = kids.length > 0 || hidden.length > 0;
    return (
      <Fragment key={t.id}>
        {renderRow(t, depth, hasChildren ? { collapsed: isCollapsed, onToggle: () => toggleProject(t.id) } : undefined)}
        {!isCollapsed && kids.map((c) => renderRow(c, depth + 1))}
        {/* Worktrees that exist in the repo but aren't open. Shown dimmed so they
            can't hide: they still hold their branch checked out, which is what
            makes `git checkout <branch>` fail in the base repo. */}
        {!isCollapsed &&
          hidden.map((w) => (
            <div
              key={w.path}
              style={{ paddingLeft: (depth + 1) * 14 + 8 }}
              className="group flex items-center gap-1.5 rounded-sm py-0.5 pr-1 text-[12px] text-muted hover:bg-edge/40"
              title={`${w.path}\nNot open — click to open it as a project`}
            >
              <button
                onClick={() => void onOpenWorktree?.(w)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {/* Same worktree mark as an open worktree row, but grey instead of
                    the gradient: the same thing, not active. */}
                <Icon name="worktree" title="git worktree (not open)" className="h-3 w-3 text-muted" />
                <span className="truncate italic">{w.name}</span>
                {w.branch && <span className="shrink-0 text-[10px] text-muted">{w.branch}</span>}
              </button>
              <button
                onClick={() => onRemoveWorktree?.(w)}
                title="Remove this worktree (frees its branch)"
                className="shrink-0 rounded-sm px-1 text-muted opacity-0 transition-opacity hover:text-red-300 group-hover:opacity-100"
              >
                <Icon name="trash-2" className="h-3 w-3" />
              </button>
            </div>
          ))}
      </Fragment>
    );
  };

  return (
    <nav
      className="relative flex shrink-0 flex-col overflow-hidden rounded-xl border border-edge bg-panel"
      style={{ width }}
    >
      {/* Left-packed underline tabs. Plain words with no pill or letter spacing,
          which is what lets all three fit the default 216px in a monospace font;
          they truncate rather than overflow at the narrowest (160px), with the
          name in the tooltip, and a badge never truncates. The current one is
          marked twice, by colour and by the line under it. */}
      <div className="flex h-[2.1rem] items-stretch gap-3 border-b border-edge px-3">
        {([
          { id: "projects", label: "Projects" },
          { id: "services", label: "Services", badge: services.length || undefined },
          { id: "ports", label: "Ports" },
        ] as const).map((t) => (
          <button
            key={t.id}
            onClick={() => setLeftTab(t.id)}
            title={t.label}
            aria-current={leftTab === t.id ? "page" : undefined}
            className={`-mb-px flex min-w-0 items-center gap-1 border-b-2 text-[11px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
              leftTab === t.id ? "border-accent text-accent" : "border-transparent text-muted hover:text-gray-200"
            }`}
          >
            <span className="truncate">{t.label}</span>
            {"badge" in t && t.badge ? (
              <span className="shrink-0 rounded-full bg-accent/25 px-1 text-[9px] text-accent">{t.badge}</span>
            ) : null}
          </button>
        ))}
      </div>

      {leftTab === "services" && <ServicesView />}
      {leftTab === "ports" && <PortsView onOpenSettings={onOpenSettings} />}

      <div
        ref={scrollRef}
        className={`flex-1 overflow-y-auto p-2 ${leftTab === "projects" ? "flex flex-col" : "hidden"}`}
        onContextMenu={(e) => openCtx(e, "blank")}
      >
        {/* The board fills what the Closed list leaves, so its spine still runs to
            the bottom and stops above the list. */}
        <div ref={contentRef} className="relative flex-1">
          <Board
            tabs={tabs}
            activeId={activeId}
            snaps={snaps}
            groups={groups}
            assign={assign}
            geo={geo}
            childrenOf={childrenOf}
            groupOf={groupOf}
            onSelect={onSelect}
            openCtx={openCtx}
            ctxId={ctxId}
          />

          <div className="space-y-0.5 pt-5">
            {/* Drop target to un-assign a project from its group. Labelled only when
                groups exist (otherwise the panel header already says "Projects"). */}
            <div
              className="min-h-[14px] py-1 text-[10px] uppercase tracking-wider text-muted"
              style={{ paddingLeft: PAD_X[1] }}
              onDragOver={(e) => { if (dragId) e.preventDefault(); }}
              onDrop={(e) => { e.preventDefault(); if (dragId) onAssign(dragId, null); endDrag(); }}
            >
              {groups.length > 0 ? "Ungrouped" : ""}
            </div>
            {tabs.length === 0 && (
              // Without this the panel is a bare trace line hanging in the dark,
              // which reads as broken rather than empty.
              <p className="px-3 py-2 text-[11px] leading-relaxed text-muted">
                No projects yet. Add a folder below and it appears here, with its branches and
                worktrees underneath it.
              </p>
            )}
            {ungrouped.map((t) => renderProject(t, 1))}

            {groups.map((g) => {
              const members = topLevel.filter((t) => assign[t.id] === g.id);
              const isCollapsed = gCollapsed.has(g.id);
              return (
                <div
                  key={g.id}
                  className="rounded-lg pt-2 pb-1 transition-colors"
                  // Whole group softly tinted in ITS color; a bit stronger while
                  // one of its projects is active.
                  style={{
                    // Half strength on a light window: the same wash that is a
                    // hint over near-black is a stripe over white.
                    background: hexToRgba(
                      g.color,
                      (activeGroupId === g.id ? 0.1 : 0.05) * (lightWindow ? 0.5 : 1),
                    ),
                  }}
                >
                  {renderGroupHeader(g, isCollapsed, () => toggleGroup(g.id))}
                  {!isCollapsed && members.map((t) => renderProject(t, 2))}
                </div>
              );
            })}
          </div>
        </div>
        {/* Closed projects keep their history and agent session. A row shows when
            it closed; hover or focus turns that into Reopen. */}
        {closed.length > 0 && (
          <section
            aria-label="Closed projects"
            className="mt-3 shrink-0 border-t border-edge pt-2"
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
          >
            {/* Flush left, not under the board's names: the panel can be 160px wide,
                and the board's 40px indent would leave a closed name no room. */}
            <h3 className="px-2 pb-1 text-[11px] font-normal text-muted">Closed</h3>
            {closed.map((c) => (
              <div
                key={c.id}
                onClick={() => onReopen(c.id)}
                className="group/closed flex cursor-pointer items-center gap-1 rounded-sm py-1 pr-1 pl-2 text-[12px] text-muted transition-colors focus-within:text-gray-200 hover:bg-edge/60 hover:text-gray-200"
              >
                <span className="min-w-0 flex-1 truncate" title={c.name}>{c.name}</span>
                {/* Both labels share one cell, so the slot keeps its width when it
                    swaps and the name never moves. A missing folder keeps saying
                    so; a click still tries again, in case it came back. */}
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); onReopen(c.id); }}
                  aria-label={`Reopen ${c.name}`}
                  title={c.missing ? "Folder not found" : undefined}
                  className="grid shrink-0 rounded-sm px-1 text-right tabular-nums"
                >
                  {c.missing ? (
                    <span>Not found</span>
                  ) : (
                    <>
                      <span className="[grid-area:1/1] group-focus-within/closed:invisible group-hover/closed:invisible">
                        {closedWhen(c.closedAt)}
                      </span>
                      {/* Not the accent: violet on the hover tint is 3.1:1. */}
                      <span className="invisible [grid-area:1/1] group-focus-within/closed:visible group-hover/closed:visible">
                        Reopen
                      </span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); onRemoveClosed(c.id); }}
                  aria-label={`Remove ${c.name} from OctoShell`}
                  title="Remove from OctoShell"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity group-focus-within/closed:opacity-100 group-hover/closed:opacity-100 hover:text-red-300"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3" aria-hidden>
                    <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
                  </svg>
                </button>
              </div>
            ))}
          </section>
        )}
      </div>

      <div className="m-2 space-y-1.5">
        {leftTab === "projects" && (<>
        {wtInput !== null ? (
          <input
            autoFocus
            value={wtInput}
            // While a branch name is typed, Escape clears this field first,
            // before an open panel's Escape (useDismiss) gets it.
            data-own-escape={wtInput ? "" : undefined}
            onChange={(e) => setWtInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && wtInput.trim()) { onNewWorktree(wtInput); setWtInput(null); }
              else if (e.key === "Escape") { e.preventDefault(); setWtInput(null); }
            }}
            onBlur={() => setWtInput(null)}
            placeholder="branch name… (Enter)"
            className="w-full rounded-md border border-edge bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden focus:border-accent placeholder:text-muted"
          />
        ) : (
          <button
            onClick={() => setWtInput("")}
            title="Create an isolated git worktree (new branch) off the active project"
            className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-edge px-3 text-xs text-muted transition-colors hover:border-accent/50 hover:text-gray-100"
          >
            <Icon name="worktree" brand className="h-4 w-4" />
            New worktree
          </button>
        )}
        <button
          onClick={onNew}
          className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-accent/60 bg-accent/25 px-3 text-xs font-semibold text-gray-100 transition-colors hover:bg-accent/30"
        >
          <Icon name="plus" className="h-4 w-4" />
          New project
        </button>
        </>)}
        {/* The fold button sits beside Settings: the tab row above has no room
            left at the default 216px. It takes the column's outer side, so it
            lands where the rail's open button is once the column folds. */}
        <div className={`flex gap-1.5 ${fold?.side === "left" ? "flex-row-reverse" : ""}`}>
        <button
          onClick={onOpenSettings}
          title="Settings (agent & orchestrator defaults)"
          className="inline-flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-edge px-3 text-xs text-muted transition-colors hover:border-accent/50 hover:text-gray-100"
        >
          <Icon name="settings" className="h-4 w-4" />
          Settings
        </button>
        <FoldButton fold={fold} framed />
        </div>
      </div>

      {ctx && (
        <ContextMenu
          ctx={ctx}
          close={() => setCtx(null)}
          {...props}
          rename={rename}
          setRename={setRename}
        />
      )}
    </nav>
  );
}

/**
 * The circuit-board overlay: an SVG sized to the content box, drawn behind the
 * rows (pointer-events pass through except the nodes). It routes the spine and
 * orthogonal branches from the measured row/group geometry, and renders one
 * interactive status node per group / project / worktree.
 */
function Board({
  tabs, activeId, snaps, groups, assign, geo, childrenOf, groupOf, onSelect, openCtx, ctxId,
}: {
  tabs: ProjectTab[];
  activeId: string;
  snaps: Map<string, ShellSnapshot>;
  groups: Group[];
  assign: Record<string, string>;
  geo: Geo;
  childrenOf: (id: string) => ProjectTab[];
  groupOf: (id: string) => Group | null;
  onSelect: (id: string) => void;
  openCtx: (e: React.MouseEvent, kind: Ctx["kind"], id?: string) => void;
  /** The project whose context menu is open, so its node can say so. */
  ctxId?: string;
}) {
  // While any agent runs, re-derive statuses on a slow clock so a node can
  // turn amber (quiet) and red (stuck) with no other state change.
  const anyAgentBusy = tabs.some((t) => snaps.get(t.id)?.agentBusy);
  const now = useNow(anyAgentBusy, 5000);
  const traces: { key: string; d: string; stroke: string; w: number }[] = [];
  const nodes: React.ReactNode[] = [];
  const ys: number[] = [];
  // Routes (spine → … → node) for agents the orchestrator is currently driving —
  // built after `ys` is known (the route starts at the top of the spine).
  const routeSpecs: { id: string; d: (top: number) => string }[] = [];

  const orchestrated = (id: string) => {
    const s = snaps.get(id);
    return !!(s && s.agentBusy && s.agentOrchestrated);
  };

  type Parent = { x: number; y: number; route: (top: number) => string };
  // Recursively emit a project/worktree node, its incoming trace, and (when the
  // orchestrator is driving it) the full route from the spine top to it. `parent`
  // is null for depth-1 items, which branch straight off the spine.
  const emit = (t: ProjectTab, depth: number, parent: Parent | null) => {
    const y = geo.rows[t.id];
    if (y == null) return;
    ys.push(y);
    const nx = X[depth] ?? X[X.length - 1];
    // Only the group's OWN stub (spine → group node) carries the group color;
    // every trace below it — member repos and worktrees alike — stays neutral
    // so the board doesn't flood in one hue.
    const stroke = t.parentId ? WT_TRACE : TRACE;
    const w = t.parentId ? 2.5 : 3;
    // Incoming trace: horizontal off the spine (depth 1), else an elbow down from
    // the parent node then right to this node.
    const d = parent ? `M ${parent.x} ${parent.y} V ${y} H ${nx}` : `M ${SPINE_X} ${y} H ${nx}`;
    traces.push({ key: `t-${t.id}`, d, stroke, w });

    const route = (top: number) =>
      parent ? `${parent.route(top)} V ${y} H ${nx}` : `M ${SPINE_X} ${top} V ${y} H ${nx}`;
    if (orchestrated(t.id)) routeSpecs.push({ id: t.id, d: route });

    nodes.push(node(t, y, nx, t.parentId ? WT_R : NODE_R, stroke));

    const self: Parent = { x: nx, y, route };
    for (const c of childrenOf(t.id)) emit(c, depth + 1, self);
  };

  const adapt = useAdapt();
  // The colour the nodes are outlined in: the reading surface itself, so a
  // node reads as cut out of it. An SVG presentation attribute cannot hold a
  // CSS variable, which is why this is a value and not `var(--color-card)`.
  const surface = usePalette().card;

  function node(t: ProjectTab, cy: number, cx: number, r: number, ring: string) {
    const st = statusOf(snaps.get(t.id), now);
    const isActive = t.id === activeId;
    const orch = orchestrated(t.id);
    const fill = adapt(COLOR[st], MARK_CONTRAST);
    const g = groupOf(t.id);
    // Orchestrated nodes get an accent ring + strong glow (the tentacle's grip);
    // otherwise active = accent highlight, idle = group/neutral ring.
    const menuOpen = ctxId === t.id;
    const strokeColor = menuOpen ? "#cdb4ff" : orch ? FLOW : isActive ? "#cdb4ff" : ring;
    return (
      <circle
        key={`n-${t.id}`}
        cx={cx}
        cy={cy}
        r={orch || isActive || menuOpen ? r + 1.5 : r}
        fill={fill}
        stroke={strokeColor}
        strokeWidth={orch ? 2.5 : 2}
        className={
          st === "active" ? "octo-cable-pulse" : st === "quiet" ? "octo-cable-quiet" : st === "stuck" ? "octo-cable-stuck" : ""
        }
        style={{ cursor: "pointer", pointerEvents: "auto" }}
        onClick={() => onSelect(t.id)}
        onContextMenu={(e) => openCtx(e, "project", t.id)}
      >
        <title>{`${t.name} — ${LABEL[st]}${orch ? " · orchestrator" : ""}${g ? ` · ${g.name}` : ""}`}</title>
      </circle>
    );
  }

  // Ungrouped projects branch straight off the spine (depth 1).
  tabs.filter((t) => !t.parentId && !groupOf(t.id)).forEach((t) => emit(t, 1, null));

  // Each group: a node connected to the spine by a short stub; its member
  // projects then hang off THAT node (so the group reads as a distinct sub-tree).
  for (const g of groups) {
    const gy = geo.groups[g.id];
    const members = tabs.filter((t) => !t.parentId && assign[t.id] === g.id);
    if (gy == null || !members.length) continue;
    ys.push(gy);
    const gx = X[1];
    traces.push({ key: `gt-${g.id}`, d: `M ${SPINE_X} ${gy} H ${gx}`, stroke: g.color, w: 3 });
    nodes.push(
      <circle
        key={`g-${g.id}`}
        cx={gx}
        cy={gy}
        r={GROUP_R}
        fill={g.color}
        stroke={surface}
        strokeWidth={2}
        style={{ cursor: "pointer", pointerEvents: "auto" }}
        onClick={() => members[0] && onSelect(members[0].id)}
        onContextMenu={(e) => openCtx(e, "group", g.id)}
      >
        <title>{g.name}</title>
      </circle>,
    );
    const groupParent: Parent = { x: gx, y: gy, route: (top) => `M ${SPINE_X} ${top} V ${gy} H ${gx}` };
    members.forEach((m) => emit(m, 2, groupParent));
  }

  // The spine runs from the root node at the top all the way to the bottom of the
  // content box (which is at least the viewport height), so it reaches the
  // screen bottom even with few items.
  const bottom = Math.max(geo.height, ys.length ? Math.max(...ys) + 16 : 0, ROOT_Y + 16);

  return (
    <svg className="pointer-events-none absolute inset-0 h-full w-full" style={{ overflow: "visible" }}>
      <defs>
        {/* Purple→blue gradient for the orchestrator route — the same neon pair
            as the trace progress bar, so "orchestrator energy" reads as one hue
            everywhere. */}
        <linearGradient id="octo-flow-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#A855F7" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
      </defs>
      {/* Root node + the spine descending from it to the bottom. */}
      <line x1={SPINE_X} y1={ROOT_Y} x2={SPINE_X} y2={bottom} stroke={TRACE} strokeWidth={3} strokeLinecap="round" />
      <circle
        cx={SPINE_X}
        cy={ROOT_Y}
        r={ROOT_R}
        fill={FLOW}
        stroke={surface}
        strokeWidth={2}
      >
        <title>OctoShell</title>
      </circle>
      {traces.map((s) => (
        <path key={s.key} d={s.d} fill="none" stroke={s.stroke} strokeWidth={s.w} strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />
      ))}
      {/* Orchestrator "tentacle reaching" — a solid, softly gradient current that
          glows along the full route from the spine top to the driven agent. */}
      {routeSpecs.map((rt) => (
        <path
          key={`route-${rt.id}`}
          className="octo-route"
          d={rt.d(ROOT_Y)}
          fill="none"
          stroke="url(#octo-flow-grad)"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {nodes}
    </svg>
  );
}

/** Right-click menu — content depends on what was clicked. */
function ContextMenu({
  ctx, close, groups, assign, onAssign, onCreateGroup, onSetGroupColor, onRenameGroup,
  onDeleteGroup, onClose, onRemove, onSelect, onBuild, tabs, palette, rename, setRename, onOpenProjectScripts, onManualTesting,
}: Props & {
  ctx: Ctx;
  close: () => void;
  rename: string;
  setRename: (s: string) => void;
}) {
  // The task typed for a project or a group is a draft, saved when the menu
  // closes: it comes back on the next right-click and after a restart.
  const [task, setTask, clearTask] = useDraft(menuTaskKey(ctx.kind, ctx.id));
  /** Projects a typed task couldn't reach (they wouldn't start); the menu
   *  stays open with the task kept, and says so. */
  const [unsent, setUnsent] = useState<string | null>(null);
  const newGroup = (assignTo?: string) => {
    const id = onCreateGroup(`Group ${groups.length + 1}`);
    if (assignTo) onAssign(assignTo, id);
    close();
  };

  // The project this menu is for (if any), and whether its agent is running.
  // A project not built yet (4.3b): the items that act on its folder work as
  // they are, the task box builds it first, and the ones that read its live
  // session (cancel, terminal, Smart PR and commit) show once it is built.
  const projTab = ctx.kind === "project" ? tabs.find((t) => t.id === ctx.id) : undefined;
  const projCtl = projTab?.controller;
  const projCwd = projTab ? (projCtl?.getCwd() ?? projTab.cwd) : undefined;
  const projRunning = !!projCtl?.getSnapshot().agentBusy;
  // A testing worktree's pass, so its QA tabs can be reopened without a rebuild.
  const manualRun = useManualRun(projCwd ?? "");

  // Right-clicking a project asks GitHub, once, whether this branch has a PR.
  // A worktree tab has its own branch and its own cwd, so `gh pr view` there
  // answers for the worktree rather than for the repository it came from.
  const [pr, setPr] = useState<{ number: number; state: string } | "looking" | null>("looking");
  useEffect(() => {
    const cwd = ctx.kind === "project" ? projCwd : undefined;
    if (!cwd) { setPr(null); return; }
    let live = true;
    void (async () => {
      try {
        const out = (await invoke<string>("run_capture", {
          cwd, command: "gh pr view --json number,state 2>$null",
        })).trim();
        const j = out ? JSON.parse(out) : null;
        if (live) setPr(typeof j?.number === "number" ? { number: j.number, state: String(j.state ?? "") } : null);
      } catch {
        if (live) setPr(null); // no gh, no remote, no branch — all mean "nothing to open"
      }
    })();
    return () => { live = false; };
  }, [ctx.kind, ctx.id]);
  /** Dispatch the typed task to these projects' agents (user-initiated → node
   *  pulse only). One not built yet is built first, then gets it; when one
   *  won't start, the menu stays open with the task and names it. */
  // Builds in flight from the last Enter: a second Enter waits for them, so
  // the members that already got the task don't get it twice.
  const dispatchingRef = useRef(false);
  const dispatch = (targets: ProjectTab[], focus?: string) => {
    const p = task.trim();
    if (!p || !targets.length || dispatchingRef.current) return;
    const run = (c: ShellController) => { c.setMode("agent"); c.runAgent(p); };
    const pending = targets.filter((t) => !t.controller);
    for (const t of targets) if (t.controller) run(t.controller);
    if (focus) onSelect(focus);
    if (!pending.length) {
      clearTask();
      close();
      return;
    }
    setUnsent(null);
    dispatchingRef.current = true;
    void Promise.all(pending.map((t) => onBuild(t.id).then((c) => (c ? (run(c), null) : t.name)))).then((names) => {
      const failed = names.filter((n): n is string => !!n);
      // Someone else already has the task: clear it so a second Enter can't
      // send it to them again. When nobody got it, keep it for a retry.
      if (failed.length && failed.length < targets.length) clearTask();
      if (failed.length) setUnsent(`Couldn't start ${failed.join(", ")}, so the task wasn't sent there.`);
      else {
        clearTask();
        close();
      }
    }).finally(() => { dispatchingRef.current = false; });
  };
  const groupMembers = ctx.kind === "group" ? tabs.filter((t) => !t.parentId && assign[t.id] === ctx.id) : [];

  // Right-clicking near the bottom of a long project list used to run the menu
  // off the screen. Measure once the real contents are laid out (the PR item
  // arrives asynchronously, so this re-runs) and lift or flip it back on.
  const box = useRef<HTMLDivElement>(null);
  // Escape closes it from anywhere in it, and focus goes back to the row (or
  // wherever it was). The backdrop takes outside clicks. Opened from the
  // keyboard, focus moves into it and Tab stays there, like a native menu.
  useDismiss(true, box, close, { outside: false, trap: true });
  const [pos, setPos] = useState({ top: ctx.y, left: ctx.x, maxHeight: undefined as number | undefined });
  // Smart PR and Smart Commit check git before they show, and print what they
  // did under their rows, so the menu also grows on its own.
  const [grown, setGrown] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setGrown((g) => g + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const M = 8; // breathing room against the window edge
    const vh = window.innerHeight, vw = window.innerWidth;
    const maxHeight = vh - 2 * M;
    const h = Math.min(el.scrollHeight, maxHeight);
    // Prefer dropping down from the cursor; if that overflows, lift it up.
    const top = Math.max(M, Math.min(ctx.y, vh - M - h));
    const left = Math.max(M, Math.min(ctx.x, vw - M - el.offsetWidth));
    setPos((p) => (p.top === top && p.left === left && p.maxHeight === maxHeight ? p : { top, left, maxHeight }));
  }, [ctx.x, ctx.y, pr, groups.length, groupMembers.length, projRunning, grown]);

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />
      <div
        ref={box}
        className="fixed z-50 overflow-y-auto overflow-x-hidden rounded-lg border border-edge bg-panel py-1 text-xs shadow-xl"
        style={{ top: pos.top, left: pos.left, width: 224, maxHeight: pos.maxHeight }}
      >
        {ctx.kind === "blank" && (
          <button className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge" onClick={() => newGroup()}>
            <Icon name="folder-plus" className="h-3.5 w-3.5 text-muted" />New group
          </button>
        )}

        {ctx.kind === "project" && ctx.id && (
          <>
            <div className="px-3 py-0.5 text-[10px] uppercase tracking-wider text-muted">Agent</div>
            <div className="px-2 py-1">
              <input
                value={task}
                onChange={(e) => setTask(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && projTab) dispatch([projTab], ctx.id);
                }}
                placeholder="Give the agent a task…"
                className="w-full rounded-sm bg-ink px-2 py-1 text-xs text-gray-100 outline-hidden placeholder:text-muted"
                autoFocus
              />
            </div>
            {unsent && <div role="status" className="px-3 pb-1 text-[11px] text-red-300">{unsent}</div>}
            {projRunning && (
              <button
                className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-red-300 hover:bg-edge"
                onClick={() => { projCtl?.cancelAgent(); close(); }}
              >
                <Icon name="square" className="h-3.5 w-3.5" />Cancel agent
              </button>
            )}
            {projTab && projCtl?.canOpenInTerminal() && (
              <button
                className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
                title="Continue this Claude session in the tab's terminal, for /mcp logins and anything else that needs the real CLI. Quit it there and the tab picks the session back up."
                onClick={() => { void projCtl.openInTerminal(); onSelect(projTab.id); close(); }}
              >
                <Icon name="shell" brand className="h-3.5 w-3.5" />Open in terminal
              </button>
            )}
            <div className="my-1 border-t border-edge" />
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
              onClick={() => {
                const cwd = projCwd;
                if (cwd) void navigator.clipboard.writeText(cwd);
                close();
              }}
            >
              <Icon name="copy" className="h-3.5 w-3.5 text-muted" />Copy path
            </button>
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
              onClick={() => {
                const cwd = projCwd;
                if (cwd) void invoke("open_in_file_manager", { path: cwd });
                close();
              }}
            >
              <Icon name="folder-open" className="h-3.5 w-3.5 text-muted" />Open in file manager
            </button>
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
              title="Open this folder in VS Code (needs `code` on PATH)"
              onClick={() => {
                const cwd = projCwd;
                if (cwd) void invoke("open_editor", { path: cwd });
                close();
              }}
            >
              <Icon name="code-xml" className="h-3.5 w-3.5 text-muted" />Open in VS Code
            </button>
            {projTab && projCtl && (
              <>
                <SmartPrButton controller={projCtl} asMenuItem onAgent={() => onSelect(projTab.id)} />
                <SmartCommitItem controller={projCtl} onReady={() => onSelect(projTab.id)} />
              </>
            )}
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
              onClick={() => {
                const cwd = projCwd;
                if (cwd) onOpenProjectScripts(cwd);
                close();
              }}
            >
              <Icon name="scroll-text" className="h-3.5 w-3.5 text-muted" />Project scripts…
            </button>
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
              onClick={() => {
                const cwd = projCwd;
                if (cwd) {
                  // Same managed-service path as QA: pinned dev command (or a guess
                  // service.rs repairs), with the auto-install guard; shows in Services.
                  const command = projectConfigStore.get(cwd).dev || "npm run dev";
                  void serviceStore.start({ name: projTab?.name ?? "service", cwd, command });
                  onSelect(ctx.id!);
                }
                close();
              }}
            >
              <Icon name="globe" className="h-3.5 w-3.5 text-muted" />Open dev server
            </button>
            {pr === "looking" ? (
              <div className="flex items-center gap-2 px-3 py-1.5 text-muted"><Icon name="loader-circle" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />Looking for a PR…</div>
            ) : pr ? (
              <button
                className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
                onClick={() => {
                  const cwd = projCwd;
                  // `gh` opens the browser itself, so this needs no opener plugin.
                  if (cwd) void invoke("run_capture", { cwd, command: "gh pr view --web 2>$null" });
                  close();
                }}
              >
                <Icon name="git-pull-request" className="h-3.5 w-3.5 text-muted" />Open PR #{pr.number}
                {pr.state && pr.state !== "OPEN" && (
                  <span className="text-muted"> ({pr.state.toLowerCase()})</span>
                )}
              </button>
            ) : null}
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge disabled:cursor-default disabled:opacity-40"
              disabled={!orchestratorReady()}
              title={
                orchestratorReady()
                  ? "Ask the orchestrator for QA of this work, built from what its agent was asked and reported"
                  : "The orchestrator isn't running"
              }
              onClick={() => {
                const cwd = projCwd;
                if (cwd && projTab) {
                  requestWorktreeQa({
                    project: projTab.name,
                    branch: projTab.parentId ? projTab.name : undefined,
                    cwd,
                    journal: taskJournal.textFor(cwd),
                  });
                }
                close();
              }}
            >
              <Icon name="qa" brand className="h-3.5 w-3.5" />QA this {projTab?.parentId ? "worktree" : "project"}
            </button>
            <button
              className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
              title="Merge every open PR that isn't a draft into a <branch>-testing branch in its own worktree, run the project's seed script there, and open a QA tab per PR. Nothing is pushed."
              onClick={() => { onManualTesting(ctx.id!); close(); }}
            >
              <Icon name="git-merge" className="h-3.5 w-3.5 text-muted" />Merge ready PRs for testing
            </button>
            {manualRun && manualRun.prs.length > 0 && (
              <button
                className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge"
                title="Reopen this testing branch's QA tabs as you left them, without merging again"
                onClick={() => { void openManualTesting(manualRun); close(); }}
              >
                <Icon name="qa-tabs" brand className="h-3.5 w-3.5" />Open QA tabs ({manualRun.prs.filter((p) => p.testedAt !== null).length}/{manualRun.prs.length} tested)
              </button>
            )}
            <div className="my-1 border-t border-edge" />
            <div className="px-3 py-0.5 text-[10px] uppercase tracking-wider text-muted">Group</div>
            <button className="flex items-center gap-2 w-full px-3 py-1.5 text-left text-gray-200 hover:bg-edge" onClick={() => newGroup(ctx.id)}>
              <Icon name="folder-plus" className="h-3.5 w-3.5 text-muted" />New group (with this)
            </button>
            {groups.map((g) => (
              <button
                key={g.id}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-edge"
                onClick={() => { onAssign(ctx.id!, g.id); close(); }}
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: g.color }} />
                <span className="flex-1 truncate text-gray-200">{g.name}</span>
                {assign[ctx.id!] === g.id && <Icon name="check" className="h-3.5 w-3.5 text-accent" />}
              </button>
            ))}
            {assign[ctx.id!] && (
              <button className="w-full px-3 py-1.5 text-left text-muted hover:bg-edge" onClick={() => { onAssign(ctx.id!, null); close(); }}>
                No group
              </button>
            )}
            <div className="my-1 border-t border-edge" />
            <button className="w-full px-3 py-1.5 text-left text-red-300 hover:bg-edge" onClick={() => { onClose(ctx.id!); close(); }}>
              Close project
            </button>
            <button className="w-full px-3 py-1.5 text-left text-red-300 hover:bg-edge" onClick={() => { onRemove(ctx.id!); close(); }}>
              Remove from OctoShell
            </button>
          </>
        )}

        {ctx.kind === "group" && ctx.id && (
          <>
            {groupMembers.length > 0 && (
              <>
                <div className="px-3 py-0.5 text-[10px] uppercase tracking-wider text-muted">
                  Agent · whole group ({groupMembers.length})
                </div>
                <div className="px-2 py-1">
                  <input
                    value={task}
                    onChange={(e) => setTask(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") dispatch(groupMembers);
                    }}
                    placeholder="Task for every project…"
                    className="w-full rounded-sm bg-ink px-2 py-1 text-xs text-gray-100 outline-hidden placeholder:text-muted"
                    autoFocus
                  />
                </div>
                {unsent && <div role="status" className="px-3 pb-1 text-[11px] text-red-300">{unsent}</div>}
                <div className="my-1 border-t border-edge" />
              </>
            )}
            <div className="px-3 py-0.5 text-[10px] uppercase tracking-wider text-muted">Group</div>
            <div className="px-2 py-1">
              <input
                value={rename}
                onChange={(e) => setRename(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { onRenameGroup(ctx.id!, rename); close(); }
                }}
                placeholder="Group name"
                className="w-full rounded-sm bg-ink px-2 py-1 text-xs text-gray-100 outline-hidden"
              />
            </div>
            <div className="flex flex-wrap gap-1.5 px-3 py-1.5">
              {palette.map((c) => (
                <button
                  key={c}
                  onClick={() => { onSetGroupColor(ctx.id!, c); close(); }}
                  title={c}
                  className="h-4 w-4 rounded-full ring-1 ring-edge transition-transform hover:scale-125"
                  style={{ background: c }}
                />
              ))}
            </div>
            <div className="my-1 border-t border-edge" />
            <button className="w-full px-3 py-1.5 text-left text-red-300 hover:bg-edge" onClick={() => { onDeleteGroup(ctx.id!); close(); }}>
              Delete group
            </button>
          </>
        )}
      </div>
    </>
  );
}
