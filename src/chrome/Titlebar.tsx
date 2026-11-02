import { useEffect, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import logoUrl from "../assets/logo.png";
import { isMac } from "../platform/platform";
import {
  BACK_KEYS,
  FIND_KEYS,
  FORWARD_KEYS,
  ORCHESTRATOR_KEYS,
  PROJECTS_KEYS,
  keyText,
  specFor,
  type KeySpec,
} from "../settings/shortcuts";
import { Icon, type IconName } from "../ui/icons";

const appWindow = getCurrentWindow();

/** A sidebar as the title bar's toggle sees it. */
export interface BarPanel {
  /** Open as a column, or open over the work panel from its rail. */
  shown: boolean;
  /** Open over the work panel from its rail (round 8's peek). */
  peeking: boolean;
  /** Which side of the work panel it sits on, for its icon. */
  side: "left" | "right";
}

export type BarPart = "projects" | "strategy" | "orchestrator";

export interface TitlebarProps {
  /** The project being shown, or null before any is open. */
  project: { name: string; branch: string } | null;
  /** Names of the projects Back and Forward go to, or null. */
  back: string | null;
  forward: string | null;
  onNav: (dir: -1 | 1) => void;
  panels: { projects: BarPanel; orchestrator: BarPanel; strategy: boolean };
  onToggle: (part: BarPart) => void;
  paletteOpen: boolean;
  onFind: () => void;
  /** The command palette, rendered by App while it's open. */
  palette: ReactNode;
}

// Sized to the fixed 28 px bar the macOS traffic lights are pinned to, with
// the focus ring drawn flush so it stays inside the bar.
// ui-lint-ignore: px to match the bar, not the rem scale
const CTRL = "h-[22px] rounded-md transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-offset-0";
const ICON_BTN = `grid aspect-square shrink-0 place-items-center ${CTRL}`;

/** A key spec as this keyboard prints it, for tooltips. */
const keysFor = (keys: KeySpec) => {
  const p = isMac() ? "mac" : "other";
  const spec = specFor(keys, p);
  return spec ? keyText(spec, p) : "";
};

/**
 * Our own window title bar (the native one is removed via `decorations: false`).
 *
 * The draggable area uses `data-tauri-drag-region`, which Tauri handles natively
 * — including double-click-to-maximize and Windows snap. The three controls call
 * the window API directly; the close button gets the conventional red hover.
 *
 * macOS keeps its native traffic lights instead (`titleBarStyle: "Overlay"` in
 * tauri.macos.conf.json draws them over this bar, at the left), so the bar only
 * leaves room for them and skips the Windows-style controls. The bar is 28px,
 * and `trafficLightPosition` pins the lights to its centre line: macOS 26 drew
 * them lower than the logo and title. In fullscreen macOS hides them and the bar
 * drops the space it kept for them.
 *
 * Round 11 put it to work, left to right: the logo, Back and Forward through
 * the projects you looked at, the project box that opens the command palette
 * (centred in the drag area), and toggles for Projects, Strategy and the
 * orchestrator. Controls are never drag regions; everything around them is.
 */
export function Titlebar({
  project,
  back,
  forward,
  onNav,
  panels,
  onToggle,
  paletteOpen,
  onFind,
  palette,
}: TitlebarProps) {
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const refresh = () => {
      void appWindow.isMaximized().then(setMaximized);
      void appWindow.isFullscreen().then(setFullscreen);
    };
    refresh();
    void appWindow.onResized(refresh).then((u) => { unlisten = u; });
    return () => unlisten?.();
  }, []);

  const btn =
    "flex h-full w-[46px] items-center justify-center text-muted hover:bg-edge hover:text-gray-100 transition-colors";

  const mac = isMac();
  // Room for the native traffic lights (they end at x≈68), plus the same gap
  // that sits between the lights, except in fullscreen where macOS hides them
  // and the title would float mid-bar.
  // ui-lint-ignore: measured from the native lights, not the spacing scale
  const leftPad = mac && !fullscreen ? "pl-[78px] pr-3" : "px-3";

  const navButton = (dir: -1 | 1) => {
    const to = dir < 0 ? back : forward;
    const word = dir < 0 ? "Back" : "Forward";
    return (
      <button
        type="button"
        aria-disabled={!to}
        aria-label={to ? `${word} to ${to}` : word}
        title={`${to ? `${word} to ${to}` : `${word}: nowhere to go yet`} (${keysFor(dir < 0 ? BACK_KEYS : FORWARD_KEYS)})`}
        onClick={() => to && onNav(dir)}
        className={`${ICON_BTN} ${to ? "text-muted hover:bg-edge/60 hover:text-gray-100" : "cursor-not-allowed text-muted opacity-50"}`}
      >
        <Icon name={dir < 0 ? "arrow-left" : "arrow-right"} className="h-3.5 w-3.5" />
      </button>
    );
  };

  // The name stays put while aria-pressed says whether it's shown; the tooltip
  // names what a click does.
  const toggle = (part: BarPart, name: string, action: string, icon: IconName, lit: boolean, peeking: boolean, keys?: string) => (
    <button
      type="button"
      aria-pressed={lit}
      aria-label={name}
      title={keys ? `${action} (${keysFor(keys)})` : action}
      // Open over the work panel, its own outside-click would close it on
      // pointerdown and this click would open it again.
      onPointerDown={(e) => peeking && e.stopPropagation()}
      onClick={() => onToggle(part)}
      className={`${ICON_BTN} ${lit ? "bg-accent/15 text-accent hover:bg-accent/25" : "text-muted hover:bg-edge/60 hover:text-gray-100"}`}
    >
      <Icon name={icon} className="h-4 w-4" />
    </button>
  );
  const panelIcon = (side: "left" | "right"): IconName => (side === "left" ? "panel-left" : "panel-right");
  const { projects, orchestrator, strategy } = panels;
  const full = project ? (project.branch ? `${project.name}, ${project.branch}` : project.name) : "";

  return (
    <div
      data-tauri-drag-region
      // Three columns with equal sides, so the project box sits in the middle of
      // the window, not of whatever space the left and right groups leave.
      className={`grid shrink-0 select-none grid-cols-[minmax(max-content,1fr)_minmax(10rem,40vw)_minmax(max-content,1fr)] items-center border-b border-edge bg-chrome ${mac ? "h-[28px]" : "h-8"}`}
    >
      <div data-tauri-drag-region className="flex h-full items-center">
      <div data-tauri-drag-region className={`flex shrink-0 items-center gap-2 text-xs ${leftPad}`}>
        <img data-tauri-drag-region src={logoUrl} alt="" aria-hidden className="h-4 w-4" />
        <span data-tauri-drag-region className="font-semibold tracking-wide text-gray-300">OctoShell</span>
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        {navButton(-1)}
        {navButton(1)}
      </div>
      </div>

      {/* The project box, centred in the space left over, which stays a drag
          region around it. It shrinks with the window: the branch goes first,
          then the key hint. */}
      <div data-tauri-drag-region className="flex h-full min-w-0 items-center justify-center px-3">
        <div className="relative flex w-full min-w-0">
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={paletteOpen}
            aria-label={project ? `Find a project or command. Now on ${full}` : "Find a project or command"}
            title={project ? `${full} (${keysFor(FIND_KEYS)})` : `Find a project or command (${keysFor(FIND_KEYS)})`}
            // Open, the palette's outside-click would close it on pointerdown and
            // this click would open it again.
            onPointerDown={(e) => paletteOpen && e.stopPropagation()}
            onClick={onFind}
            className={`@container flex w-full min-w-0 items-center gap-2 border bg-well px-2 text-xs text-muted hover:border-accent/50 hover:text-gray-200 ${CTRL} ${
              paletteOpen ? "border-accent/60" : "border-edge"
            }`}
          >
            <Icon name="search" className="h-3.5 w-3.5" />
            {project ? (
              <>
                <span className="min-w-0 truncate font-medium text-gray-200">{project.name}</span>
                {project.branch && (
                  <span className="hidden min-w-0 shrink-[4] truncate @[20rem]:block">{project.branch}</span>
                )}
              </>
            ) : (
              <span className="min-w-0 truncate">Find a project or command</span>
            )}
            <kbd className="ml-auto hidden h-4 shrink-0 place-items-center rounded-sm border border-edge bg-card px-1 font-mono text-[10px] leading-none text-gray-200 @[12rem]:inline-grid">
              {keysFor(FIND_KEYS)}
            </kbd>
          </button>
          {palette}
        </div>
      </div>

      <div data-tauri-drag-region className="flex h-full items-center justify-end">
      <div className={`flex shrink-0 items-center gap-0.5 ${mac ? "pr-2" : "pr-1"}`}>
        {toggle("projects", "Projects", projects.shown ? "Fold Projects" : "Show Projects", panelIcon(projects.side), projects.shown, projects.peeking, PROJECTS_KEYS)}
        {toggle("strategy", "Strategy", strategy ? "Close Strategy" : "Open Strategy", "strategy", strategy, false)}
        {toggle(
          "orchestrator",
          "Orchestrator",
          orchestrator.shown ? "Fold the orchestrator" : "Show the orchestrator",
          panelIcon(orchestrator.side),
          orchestrator.shown,
          orchestrator.peeking,
          ORCHESTRATOR_KEYS,
        )}
      </div>

      {!mac && (
      <div className="flex h-full">
        <button className={btn} title="Minimize" onClick={() => void appWindow.minimize()}>
          <svg width="11" height="11" viewBox="0 0 11 11"><rect x="1" y="5" width="9" height="1" fill="currentColor" /></svg>
        </button>
        <button
          className={btn}
          title={maximized ? "Restore" : "Maximize"}
          onClick={() => void appWindow.toggleMaximize()}
        >
          {maximized ? (
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor">
              <rect x="2.5" y="0.5" width="7" height="7" />
              <rect x="0.5" y="2.5" width="7" height="7" style={{ fill: "var(--color-chrome)" }} />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor"><rect x="0.5" y="0.5" width="9" height="9" /></svg>
          )}
        </button>
        <button
          className="flex h-full w-[46px] items-center justify-center text-muted transition-colors hover:bg-red-600 hover:text-white"
          title="Close"
          onClick={() => void appWindow.close()}
        >
          <svg width="11" height="11" viewBox="0 0 11 11" stroke="currentColor"><path d="M1 1 L10 10 M10 1 L1 10" /></svg>
        </button>
      </div>
      )}
      </div>
    </div>
  );
}
