import { useEffect, useRef, type CSSProperties } from "react";
import hubUrl from "../assets/hub.webp";
import type { ShellController } from "../shell/ShellController";
import { sayCounts, stateOf, useAgentCounts, type AgentCounts, type AgentState } from "./agentCounts";
import { NODES, STAGE, startOctopus, type ArmState } from "./octopus";
import { useRecording } from "../recording/recordingStore";
import { WORKSPACES, type WorkspaceId } from "./workspaces";

const SHINE: Record<AgentState | "recording", ArmState["colour"]> = {
  idle: null,
  done: null,
  working: [0.13, 0.83, 0.93],
  waiting: [1, 0.72, 0.15],
  error: [1, 0.27, 0.27],
  recording: [1, 0.27, 0.27],
};

/** The first page: the octopus, with an arm to the card of each workspace. */
export function MainHub({ projects, onOpen }: { projects: ShellController[]; onOpen: (id: WorkspaceId) => void }) {
  const counts: Partial<Record<WorkspaceId, AgentCounts>> = { coding: useAgentCounts(projects) };
  const stage = useRef<HTMLDivElement>(null);
  const hovered = useRef<WorkspaceId | null>(null);
  const { live, clips } = useRecording();
  const latest = useRef({ counts, live });
  latest.current = { counts, live };

  useEffect(() => startOctopus(stage.current!, () => WORKSPACES.map(({ id }) => {
    const now = latest.current.counts[id];
    const films = id === "recording" && !!latest.current.live;
    return { tight: hovered.current === id || films || !!now?.working, colour: SHINE[films ? "recording" : stateOf(now)] };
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
          "data-state": !ready ? "soon" : id === "recording" && live ? "recording" : stateOf(now),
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
                  : id === "recording" ? <span data-state={live ? "recording" : "idle"}>{live ? "Recording now" : clips.length ? `${clips.length} video${clips.length > 1 ? "s" : ""}` : "No videos yet"}</span>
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
