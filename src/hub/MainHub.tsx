import { useEffect, useRef, type CSSProperties } from "react";
import hubUrl from "../assets/hub.webp";
import type { ShellController } from "../shell/ShellController";
import { useCodingStatus, type WorkspaceStatus } from "./codingStatus";
import { NODES, STAGE, startOctopus, type ArmState } from "./octopus";
import { WORKSPACES, type WorkspaceId } from "./workspaces";

const SHINE: Record<WorkspaceStatus["state"], ArmState["colour"]> = {
  idle: null,
  working: [0.13, 0.83, 0.93],
  waiting: [1, 0.72, 0.15],
  error: [1, 0.27, 0.27],
};

/** The first page: the octopus, with an arm to the card of each workspace. */
export function MainHub({ projects, onOpen }: { projects: ShellController[]; onOpen: (id: WorkspaceId) => void }) {
  const status: Partial<Record<WorkspaceId, WorkspaceStatus>> = { coding: useCodingStatus(projects) };
  const stage = useRef<HTMLDivElement>(null);
  const hovered = useRef<WorkspaceId | null>(null);
  const latest = useRef(status);
  latest.current = status;

  useEffect(() => startOctopus(stage.current!, () => WORKSPACES.map(({ id, ready }) => {
    const now = latest.current[id];
    return { lit: ready, tight: ready && (hovered.current === id || !!now?.busy), colour: SHINE[now?.state ?? "idle"] };
  })), []);

  return (
    <main
      aria-label="Main hub"
      style={{ backgroundImage: `url(${hubUrl})`, "--u": `min(100cqw / ${STAGE.width}, 100cqh / ${STAGE.height})` } as CSSProperties}
      className="hub absolute inset-0 overflow-hidden bg-black bg-cover bg-center"
    >
      <h1 className="sr-only">Choose a workspace</h1>
      {WORKSPACES.map(({ id, name, about, Icon, ready }, i) => {
        const now = status[id];
        return ready && (
          <button
            key={id}
            autoFocus={i === 0}
            aria-label={`Open ${name}`}
            aria-describedby={`workspace-${id}`}
            title={about}
            onClick={() => onOpen(id)}
            onPointerEnter={() => { hovered.current = id; }}
            onPointerLeave={() => { hovered.current = null; }}
            data-side={NODES[i][0] < 0 ? "left" : "right"}
            data-row={NODES[i][1] < 0 ? "upper" : "lower"}
            data-state={now?.state ?? "idle"}
            style={{ "--x": NODES[i][0], "--y": NODES[i][1] } as CSSProperties}
            className="hub-card border border-edge bg-card/95 text-left transition-colors hover:border-accent focus-visible:border-accent"
          >
            <span className="hub-node"><Icon /></span>
            <span className="hub-text">
              <span className="hub-name font-semibold text-gray-100">{name}</span>
              <span id={`workspace-${id}`} className="block text-muted">
                {now?.about}
                {now?.agents && <span className="hub-agents block">{now.agents}</span>}
              </span>
            </span>
          </button>
        );
      })}
      <div ref={stage} aria-hidden className="pointer-events-none absolute inset-0" />
    </main>
  );
}
