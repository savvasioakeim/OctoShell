/** Where Projects and the orchestrator go, as one pure function.
 *
 *  Each panel has two settings of the user's, both saved: open or folded, and
 *  pinned or floating. The app never changes them on its own. What adapts to the
 *  window is how an open panel is shown, and that depends only on the settings,
 *  the window's width, the saved widths and which panel was opened last, so the
 *  same inputs always give the same layout, whatever happened before.
 *
 *  - Folded: its 44 px rail, at every width.
 *  - Floating and open: over the work panel, at every width.
 *  - Pinned and open: docked. Docked panels shrink to their floors first. If two
 *    still don't fit, the one opened or pinned last keeps its dock and the other
 *    shows over the work panel at this width. A wider window docks it again. */

export type PanelId = "projects" | "orchestrator";
export type PanelWidths = Record<PanelId, number>;
export interface PanelSetting {
  open: boolean;
  pinned: boolean;
}
export type PanelState = Record<PanelId, PanelSetting> & {
  /** The panel opened or pinned last, which keeps its dock when only one fits. */
  last: PanelId | null;
};

export type PanelShow = "docked" | "over" | "rail";
export interface PanelPlan {
  show: PanelShow;
  /** The panel's own width: docked and shrunk to fit, or over the work panel. */
  width: number;
  /** What it takes from the row of columns: its width docked, else its rail. */
  flow: number;
}
export type LayoutPlan = Record<PanelId, PanelPlan> & { work: number };

/** A folded panel's rail. These three are real px in the markup, whatever the
 *  interface size, so the sums here match the screen. */
export const RAIL_PX = 44;
/** The gap a ResizeHandle occupies and the workspace's own padding. */
export const HANDLE_PX = 8;
export const EDGE_PX = 8;
/** The outer padding plus the two handles between the three columns. */
export const CHROME_PX = 2 * EDGE_PX + 2 * HANDLE_PX;
/** The work panel's floor: below about 480 px the feed wraps every few words. */
export const WORK_MIN = 480;
/** How far a docked panel shrinks with the window. */
export const PANEL_FLOOR: PanelWidths = { projects: 150, orchestrator: 220 };
/** What a panel over the work panel leaves of it, to read and to click away on. */
export const OVER_LEAVES_WORK = 120;
/** Drag bounds per panel: narrow enough to get out of the way, and wide enough
 *  that a sidebar can become the main panel. */
export const WIDTH_BOUNDS: Record<PanelId, [number, number]> = {
  projects: [160, 720],
  orchestrator: [232, 1200],
};

const IDS: PanelId[] = ["projects", "orchestrator"];
const other = (id: PanelId): PanelId => (id === "projects" ? "orchestrator" : "projects");
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);

export function panelLayout(state: PanelState, winW: number, widths: PanelWidths): LayoutPlan {
  const room = winW - CHROME_PX - WORK_MIN;
  const fits = (id: PanelId) => PANEL_FLOOR[id] + RAIL_PX <= room;
  const pinnedOpen = IDS.filter((id) => state[id].open && state[id].pinned);
  const bothFit = PANEL_FLOOR.projects + PANEL_FLOOR.orchestrator <= room;
  // With no history (a first run, or the old key) Projects keeps its dock, as the
  // orchestrator was always the one to fold first.
  const keeper = state.last && pinnedOpen.includes(state.last) ? state.last : pinnedOpen[0];
  const docked = (id: PanelId) =>
    pinnedOpen.includes(id) && (pinnedOpen.length === 2 && bothFit ? true : id === keeper && fits(id));

  // Each docked panel gives up width in proportion to what it has above its
  // floor, so they reach their floors together.
  let l = docked("projects") ? widths.projects : RAIL_PX;
  let r = docked("orchestrator") ? widths.orchestrator : RAIL_PX;
  const excess = l + r - room;
  if (excess > 0) {
    const slackL = docked("projects") ? Math.max(0, l - PANEL_FLOOR.projects) : 0;
    const slackR = docked("orchestrator") ? Math.max(0, r - PANEL_FLOOR.orchestrator) : 0;
    const slack = slackL + slackR;
    if (slack > 0) {
      const give = Math.min(excess, slack);
      l -= (give * slackL) / slack;
      r -= (give * slackR) / slack;
    }
  }
  l = Math.floor(l);
  r = Math.floor(r);
  const work = winW - CHROME_PX - l - r;
  // Over the work panel, at its saved width, as wide as leaves some of it showing.
  const overWidth = (id: PanelId) =>
    Math.floor(Math.min(widths[id], Math.max(PANEL_FLOOR[id], work - OVER_LEAVES_WORK)));
  const plan = (id: PanelId, flow: number): PanelPlan =>
    docked(id)
      ? { show: "docked", width: flow, flow }
      : { show: state[id].open ? "over" : "rail", width: overWidth(id), flow };
  return { projects: plan("projects", l), orchestrator: plan("orchestrator", r), work };
}

/** Which side of the work panel a panel sits on, from the column order. */
export function sideOf(id: PanelId, columns: readonly string[]): "left" | "right" {
  return columns.indexOf(id) < columns.indexOf("work") ? "left" : "right";
}

/** Whether an overlay takes its own rail's place: it does when nothing sits between
 *  that rail and the work panel, so a panel never shows twice. With another panel
 *  in between (a custom column order) it can't without covering that panel, so the
 *  rail stays and is what folds it. */
export function overlayCoversRail(id: PanelId, columns: readonly string[]): boolean {
  return Math.abs(columns.indexOf(id) - columns.indexOf("work")) === 1;
}

/** How far from its own window edge an overlay starts. It never covers the other
 *  panel: everything further out than it on that side stays, and it reaches its own
 *  rail's slot when it can. */
export function overlayOffset(id: PanelId, columns: readonly string[], plan: LayoutPlan): number {
  const workAt = columns.indexOf("work");
  const before = sideOf(id, columns) === "left" ? columns.slice(0, workAt) : columns.slice(workAt + 1);
  const outer = overlayCoversRail(id, columns) ? before.filter((c) => c !== id) : before;
  return outer.reduce((n, c) => n + plan[c as PanelId].flow + HANDLE_PX, EDGE_PX);
}

/** The panel Escape closes, if one is showing over the work panel. */
export function topOverlay(state: PanelState, plan: LayoutPlan): PanelId | null {
  const over = IDS.filter((id) => plan[id].show === "over");
  return over.length > 1 && state.last && over.includes(state.last) ? state.last : (over[0] ?? null);
}

const withPanel = (s: PanelState, id: PanelId, patch: Partial<PanelSetting>): PanelState => ({
  ...s,
  [id]: { ...s[id], ...patch },
});

/** Two panels floating open would stack up two overlays, so the newer one wins. */
function oneFloating(s: PanelState, id: PanelId): PanelState {
  const o = other(id);
  return s[id].open && !s[id].pinned && s[o].open && !s[o].pinned ? withPanel(s, o, { open: false }) : s;
}

export function openPanel(s: PanelState, id: PanelId): PanelState {
  return oneFloating({ ...withPanel(s, id, { open: true }), last: id }, id);
}

export function foldPanel(s: PanelState, id: PanelId): PanelState {
  return withPanel(s, id, { open: false });
}

export function togglePanel(s: PanelState, id: PanelId): PanelState {
  return s[id].open ? foldPanel(s, id) : openPanel(s, id);
}

/** Pinned or floating. Pinning an open panel is asking for its dock, so it counts
 *  as opened last; otherwise a narrow window would make the switch look dead. */
export function togglePin(s: PanelState, id: PanelId): PanelState {
  const pinned = !s[id].pinned;
  const next = withPanel(s, id, { pinned });
  return oneFloating(pinned && next[id].open ? { ...next, last: id } : next, id);
}

/** A click on the work panel: whatever shows over it folds. */
export function foldOvers(s: PanelState, plan: LayoutPlan): PanelState {
  return IDS.reduce((acc, id) => (plan[id].show === "over" ? foldPanel(acc, id) : acc), s);
}

/** A drag on a panel's handle moves its edge to where the pointer asks, from the
 *  width on screen. A docked panel stops at the point the work panel reaches its
 *  floor. If a narrow window had shrunk the other panel, that width is what the
 *  user sees and now keeps, so the handle doesn't jump as they drag. A rail has
 *  nothing to drag. */
export function dragWidths(state: PanelState, winW: number, widths: PanelWidths, id: PanelId, dx: number): PanelWidths {
  const plan = panelLayout(state, winW, widths);
  const me = plan[id];
  const [lo, hi] = WIDTH_BOUNDS[id];
  if (me.show === "rail") return widths;
  if (me.show === "over") {
    const cap = Math.max(PANEL_FLOOR[id], plan.work - OVER_LEAVES_WORK);
    return { ...widths, [id]: clamp(me.width + dx, Math.min(lo, me.width), Math.min(hi, cap)) };
  }
  const o = other(id);
  const fit = winW - CHROME_PX - WORK_MIN - plan[o].flow;
  const next = clamp(me.width + dx, Math.min(lo, me.width), Math.min(hi, Math.max(fit, me.width)));
  return { ...widths, [id]: next, ...(plan[o].show === "docked" ? { [o]: plan[o].width } : {}) };
}

const isSetting = (v: unknown): v is PanelSetting =>
  !!v && typeof (v as PanelSetting).open === "boolean" && typeof (v as PanelSetting).pinned === "boolean";

/** The saved settings, or the old `folded` key's state: open = !folded, pinned. */
export function loadPanelState(saved: unknown, legacyFolded: unknown): PanelState {
  const s = (saved ?? {}) as Partial<Record<keyof PanelState, unknown>>;
  const old = (legacyFolded ?? {}) as Partial<Record<PanelId, unknown>>;
  const setting = (id: PanelId): PanelSetting =>
    isSetting(s[id]) ? { open: s[id].open, pinned: s[id].pinned } : { open: old[id] !== true, pinned: true };
  return {
    projects: setting("projects"),
    orchestrator: setting("orchestrator"),
    last: s.last === "projects" || s.last === "orchestrator" ? s.last : null,
  };
}

/** The title bar switch's hover text: what this state does and what a click does. */
export function pinTitle(name: string, setting: PanelSetting, plan: PanelPlan): string {
  if (!setting.pinned) return `${name} is floating, so it opens over the work area. Click to pin it, so it takes its own space.`;
  return setting.open && plan.show === "over"
    ? `${name} is pinned, but this window has no room for it, so it shows over the work area until the window is wider. Click to float it.`
    : `${name} is pinned, so it takes its own space. Click to float it over the work area.`;
}
