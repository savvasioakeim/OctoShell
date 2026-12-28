import { useEffect, useRef, type CSSProperties } from "react";
import hubUrl from "../assets/hub.webp";
import type { ShellController } from "../shell/ShellController";
import { sayCounts, useAgentCounts, type AgentCounts } from "./agentCounts";
import { NODES, STAGE, startOctopus, type ArmState } from "./octopus";
import { WORKSPACES, type WorkspaceId } from "./workspaces";

/** The one thing the colour of a card and its arm shows: first what needs the user. */
const stateOf = (c?: AgentCounts) => (c?.waiting ? "waiting" : c?.error ? "error" : c?.working ? "working" : "idle");
const SHINE: Record<ReturnType<typeof stateOf>, ArmState["colour"]> = {
  idle: null,
  working: [0.13, 0.83, 0.93],
  waiting: [1, 0.72, 0.15],
  error: [1, 0.27, 0.27],
};

/** The first page: the octopus, with an arm to the card of each workspace. */
export function MainHub({ projects, onOpen }: { projects: ShellController[]; onOpen: (id: WorkspaceId) => void }) {
  const counts: Partial<Record<WorkspaceId, AgentCounts>> = { coding: useAgentCounts(projects) };
  const stage = useRef<HTMLDivElement>(null);
  const hovered = useRef<WorkspaceId | null>(null);
  const latest = useRef(counts);
  latest.current = counts;

  useEffect(() => startOctopus(stage.current!, () => WORKSPACES.map(({ id }) => {
    const now = latest.current[id];
    return { tight: hovered.current === id || !!now?.working, colour: SHINE[stateOf(now)] };
  })), []);

  return (
    <main
      aria-label="Main hub"
      style={{ backgroundImage: `url(${hubUrl})`, "--u": `min(100cqw / ${STAGE.width}, 100cqh / ${STAGE.height})` } as CSSProperties}
      className="hub absolute inset-0 overflow-hidden bg-black bg-cover bg-center"
    >
      <h1 className="sr-only">Choose a workspace</h1>
      {WORKSPACES.map(({ id, name, about, Icon, ready }, i) => {
        const now = counts[id];
        const [x, y] = NODES[i];
        const place = {
          "data-side": x < 0 ? "left" : "right",
          "data-row": y < 0 ? "upper" : "lower",
          "data-state": ready ? stateOf(now) : "soon",
          style: { "--x": x, "--y": y } as CSSProperties,
          onPointerEnter: () => { hovered.current = id; },
          onPointerLeave: () => { hovered.current = null; },
        };
        const inside = (
          <>
            <span className="hub-node"><Icon /></span>
            <span className="hub-text">
              <span className="hub-name font-semibold text-gray-100">{name}</span>
              <span id={`workspace-${id}`} className="hub-agents text-muted">
                {!ready ? "Coming soon"
                  : !projects.length ? "No projects yet"
                  : now && sayCounts(now).map((s) => <span key={s.state} data-state={s.state}>{s.text}</span>)}
              </span>
            </span>
          </>
        );
        const look = "hub-card border border-edge bg-card/95 text-left";
        if (!ready) return <div key={id} {...place} className={look}>{inside}</div>;
        return (
          <button
            key={id}
            {...place}
            autoFocus={i === 0}
            aria-label={`Open ${name}`}
            aria-describedby={`workspace-${id}`}
            title={about}
            onClick={() => onOpen(id)}
            className={`${look} transition-colors hover:border-accent focus-visible:border-accent`}
          >
            {inside}
          </button>
        );
      })}
      <div ref={stage} aria-hidden className="pointer-events-none absolute inset-0" />
    </main>
  );
}
