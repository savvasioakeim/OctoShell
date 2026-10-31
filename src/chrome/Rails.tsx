import { useEffect, useReducer, useRef } from "react";
import type { ShellController } from "../shell/ShellController";
import { STATUS_COLOR, STATUS_LABEL, isRunning, needsYou, statusOf, type AgentStatus } from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import { MARK_CONTRAST, TEXT_CONTRAST } from "../util/theme";

/** A sidebar folded into a 44px rail: what it holds at a glance, and one click
 *  to open it in full. Folding happens when the window is too narrow for three
 *  columns, or by hand; the column itself stays mounted, so nothing in it is
 *  lost while it's folded. */

interface RailTab {
  id: string;
  name: string;
  parentId?: string;
  controller: ShellController;
}

/** Each tab's status, re-rendering only when one of them changes. Controllers
 *  emit on every streamed token, and a rail needs none of that. No timer: a
 *  status that only changes with time ("quiet") updates on the next emit. */
function useStatuses(tabs: RailTab[]): Map<string, AgentStatus> {
  const [, force] = useReducer((x) => x + 1, 0);
  const sig = useRef("");
  const read = () => new Map(tabs.map((t) => [t.id, statusOf(t.controller.getSnapshot())] as const));
  const ids = tabs.map((t) => t.id).join(",");
  useEffect(() => {
    const check = () => {
      const s = [...read()].map(([id, st]) => `${id}:${st}`).join(";");
      if (s !== sig.current) {
        sig.current = s;
        force();
      }
    };
    check();
    const offs = tabs.map((t) => t.controller.subscribe(check));
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  return read();
}

const RAIL = "flex w-11 shrink-0 flex-col items-center gap-1.5 rounded-xl border border-edge bg-panel py-2";
const ICON_BTN =
  "grid h-7 w-7 place-items-center rounded-lg text-muted transition-colors hover:bg-edge/60 hover:text-gray-200";

function PanelIcon({ side }: { side: "left" | "right" }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d={side === "left" ? "M9 4v16" : "M15 4v16"} />
    </svg>
  );
}

export function ProjectsRail({
  tabs,
  activeId,
  side,
  onSelect,
  onOpen,
}: {
  tabs: RailTab[];
  activeId: string;
  side: "left" | "right";
  onSelect: (id: string) => void;
  onOpen: () => void;
}) {
  const adapt = useAdapt();
  const roots = tabs.filter((t) => !t.parentId);
  const statuses = useStatuses(tabs);
  return (
    <nav className={RAIL} aria-label="Projects, folded">
      <button onClick={onOpen} title="Open Projects" aria-label="Open Projects" className={ICON_BTN}>
        <PanelIcon side={side} />
      </button>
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
    </nav>
  );
}

export function OrchestratorRail({
  tabs,
  side,
  onOpen,
}: {
  tabs: RailTab[];
  side: "left" | "right";
  onOpen: () => void;
}) {
  const adapt = useAdapt();
  const statuses = [...useStatuses(tabs).values()];
  const waiting = statuses.filter(needsYou).length;
  const working = statuses.filter(isRunning).length;
  return (
    <nav className={RAIL} aria-label="Orchestrator, folded">
      <button onClick={onOpen} title="Open the Orchestrator" aria-label="Open the Orchestrator" className={ICON_BTN}>
        <PanelIcon side={side} />
      </button>
      <button onClick={onOpen} title="Open the Orchestrator" className="grid h-7 w-7 place-items-center rounded-lg text-accent hover:bg-edge/60">
        ✦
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

/** What a sidebar's fold button does: fold the open column into its rail, or,
 *  when it's open over the work panel from its rail, keep it open again. */
export interface FoldControl {
  folded: boolean;
  onClick: () => void;
}

/** `framed` matches a bordered button row (the Settings row) instead of a header. */
export function FoldButton({ fold, framed = false }: { fold?: FoldControl; framed?: boolean }) {
  if (!fold) return null;
  const label = fold.folded ? "Keep this column open" : "Fold into a rail";
  const cls = framed
    ? "grid aspect-square shrink-0 place-items-center self-stretch rounded-md border border-edge text-muted transition-colors hover:border-accent/50 hover:text-gray-100"
    : `${ICON_BTN} h-6 w-6 shrink-0`;
  return (
    <button onClick={fold.onClick} title={label} aria-label={label} className={cls}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4" aria-hidden>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        {fold.folded ? <path d="M9 4v16M13 10l3 2-3 2" /> : <path d="M9 4v16M16 10l-3 2 3 2" />}
      </svg>
    </button>
  );
}
