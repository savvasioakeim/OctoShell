import { useEffect, useReducer, useRef } from "react";
import type { ShellController } from "../shell/ShellController";
import { STATUS_COLOR, STATUS_LABEL, isRunning, needsYou, statusOf, type AgentStatus } from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import { MARK_CONTRAST, TEXT_CONTRAST } from "../util/theme";
import { Icon } from "../ui/icons";

/** A sidebar folded into a 44px rail: what it holds at a glance, and one click
 *  to open it in full. While the panel shows over the work area it takes the
 *  rail's slot and the rail goes invisible (`covered`), keeping its place in the
 *  row so the work panel doesn't move. The column itself stays mounted, so nothing in
 *  it is lost while it's folded. */

interface RailTab {
  id: string;
  name: string;
  parentId?: string;
  /** Unset while the tab isn't built yet (Task 4.3b): it reads as idle. */
  controller?: ShellController;
}

/** Each tab's status, re-rendering only when one of them changes. Controllers
 *  emit on every streamed token, and a rail needs none of that. No timer: a
 *  status that only changes with time ("quiet") updates on the next emit. */
function useStatuses(tabs: RailTab[]): Map<string, AgentStatus> {
  const [, force] = useReducer((x) => x + 1, 0);
  const sig = useRef("");
  // Only built tabs are listened to; one not built yet has no status (idle).
  const built = tabs.filter((t): t is RailTab & { controller: ShellController } => !!t.controller);
  const read = () => new Map(built.map((t) => [t.id, statusOf(t.controller.getSnapshot())] as const));
  const ids = built.map((t) => t.id).join(",");
  useEffect(() => {
    const check = () => {
      const s = [...read()].map(([id, st]) => `${id}:${st}`).join(";");
      if (s !== sig.current) {
        sig.current = s;
        force();
      }
    };
    check();
    const offs = built.map((t) => t.controller.subscribe(check));
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  return read();
}

// ui-lint-ignore: panelLayout.ts counts these px, so they stay put at every interface size
const RAIL = "flex w-[44px] shrink-0 flex-col items-center gap-1.5 rounded-xl border border-edge bg-panel py-2";
const ICON_BTN =
  "grid h-7 w-7 place-items-center rounded-lg text-muted transition-colors hover:bg-edge/60 hover:text-gray-200";
const ICON_BTN_ON = "grid h-7 w-7 place-items-center rounded-lg bg-accent/15 text-accent transition-colors hover:bg-accent/25";

/** Open or fold, the arrow says which: the plain panel glyph is the title bar's
 *  pinned or floating switch. */
function PanelIcon({ side, expanded }: { side: "left" | "right"; expanded: boolean }) {
  return <Icon name={`panel-${side}-${expanded ? "close" : "open"}` as const} />;
}

export function ProjectsRail({
  tabs,
  activeId,
  side,
  expanded,
  covered,
  onSelect,
  onOpen,
}: {
  tabs: RailTab[];
  activeId: string;
  side: "left" | "right";
  /** The panel is showing over the work area, so the button folds it. */
  expanded: boolean;
  covered: boolean;
  onSelect: (id: string) => void;
  onOpen: () => void;
}) {
  const adapt = useAdapt();
  const roots = tabs.filter((t) => !t.parentId);
  const statuses = useStatuses(tabs);
  return (
    <nav className={`${RAIL} ${covered ? "invisible" : ""}`} aria-label="Projects, folded">
      <div className="flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-y-auto py-0.5">
        {roots.map((t) => {
          const st = statuses.get(t.id) ?? "idle";
          const on = t.id === activeId || tabs.some((c) => c.parentId === t.id && c.id === activeId);
          return (
            <button
              key={t.id}
              onClick={() => onSelect(t.id)}
              title={`${t.name}: ${STATUS_LABEL[st]}`}
              aria-current={on ? "page" : undefined}
              className={`relative grid h-7 w-7 shrink-0 place-items-center rounded-lg border text-[11px] font-semibold text-gray-100 transition-colors ${
                on ? "border-accent/60 bg-accent/25" : "border-edge bg-card hover:bg-edge/60"
              }`}
            >
              {t.name.slice(0, 2)}
              <span
                className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-panel"
                style={{ background: adapt(STATUS_COLOR[st], MARK_CONTRAST) }}
              />
            </button>
          );
        })}
      </div>
      {/* At the bottom, the size and height of the open column's fold button. */}
      <button onClick={onOpen} title={expanded ? "Fold Projects" : "Open Projects"} aria-label={expanded ? "Fold Projects" : "Open Projects"} aria-expanded={expanded} className={(expanded ? ICON_BTN_ON : ICON_BTN).replace("h-7 w-7", "h-8 w-8")}>
        <PanelIcon side={side} expanded={expanded} />
      </button>
    </nav>
  );
}

export function OrchestratorRail({
  tabs,
  side,
  expanded,
  covered,
  onOpen,
}: {
  tabs: RailTab[];
  side: "left" | "right";
  /** The panel is showing over the work area, so the buttons fold it. */
  expanded: boolean;
  covered: boolean;
  onOpen: () => void;
}) {
  const adapt = useAdapt();
  const statuses = [...useStatuses(tabs).values()];
  const waiting = statuses.filter(needsYou).length;
  const working = statuses.filter(isRunning).length;
  const label = expanded ? "Fold the orchestrator" : "Open the Orchestrator";
  return (
    <nav className={`${RAIL} ${covered ? "invisible" : ""}`} aria-label="Orchestrator, folded">
      <button onClick={onOpen} title={label} aria-label={label} aria-expanded={expanded} className={expanded ? ICON_BTN_ON : ICON_BTN}>
        <PanelIcon side={side} expanded={expanded} />
      </button>
      <button onClick={onOpen} title={label} className="grid h-7 w-7 place-items-center rounded-lg hover:bg-edge/60">
        <Icon name="orchestrator" brand />
      </button>
      {working > 0 && (
        <button
          onClick={onOpen}
          title={`${working} agent${working > 1 ? "s" : ""} working`}
          className="min-w-5 rounded-full px-1 text-[11px] tabular-nums"
          style={{ color: adapt(STATUS_COLOR.active, TEXT_CONTRAST), background: "color-mix(in srgb, var(--color-sky-500) 18%, transparent)" }}
        >
          {working}
        </button>
      )}
      {waiting > 0 && (
        <button
          onClick={onOpen}
          title={`${waiting} agent${waiting > 1 ? "s" : ""} waiting on you`}
          className="min-w-5 rounded-full px-1 text-[11px] tabular-nums"
          style={{ color: adapt(STATUS_COLOR.waiting, TEXT_CONTRAST), background: "color-mix(in srgb, var(--color-amber-500) 20%, transparent)" }}
        >
          {waiting}
        </button>
      )}
    </nav>
  );
}

/** A panel's own button, always there while the panel shows, docked or over the
 *  work area: it folds the panel into its rail. */
export interface FoldControl {
  /** Which edge the column sits on, so the icon points the right way. */
  side?: "left" | "right";
  onClick: () => void;
}

/** `framed` matches a bordered button row (the Settings row) instead of a header. */
export function FoldButton({ fold, framed = false }: { fold?: FoldControl; framed?: boolean }) {
  if (!fold) return null;
  const label = "Fold into a rail";
  const cls = framed
    ? "grid h-8 w-8 shrink-0 place-items-center rounded-md border border-edge text-muted transition-colors hover:border-accent/50 hover:text-gray-100"
    : `${ICON_BTN} h-6 w-6 shrink-0`;
  return (
    <button onClick={fold.onClick} title={label} aria-label={label} className={cls}>
      <Icon name={`panel-${fold.side ?? "left"}-close` as const} />
    </button>
  );
}
