import { useEffect, useReducer } from "react";
import { atWork, statusOf } from "../shell/agentStatus";
import type { ShellController } from "../shell/ShellController";

/** What a workspace's card says. `state` is the one thing its colour shows. */
export interface WorkspaceStatus {
  about: string;
  agents: string;
  state: "idle" | "working" | "waiting" | "error";
  /** Some agent works, whatever the colour says. */
  busy: boolean;
}

/** What the agents of the coding workspace are doing. */
export function useCodingStatus(controllers: ShellController[]): WorkspaceStatus {
  const [, look] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    // A controller speaks up many times a second while its agent writes.
    let due: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { due ??= setTimeout(() => { due = undefined; look(); }, 250); };
    const stops = controllers.map((c) => c.subscribe(soon));
    return () => { clearTimeout(due); stops.forEach((stop) => stop()); };
  }, [controllers]);

  const now = controllers.map((c) => c.getSnapshot());
  const waiting = now.filter((s) => s.agentNeedsInput).length;
  const working = now.filter((s) => atWork(s) && !s.agentNeedsInput).length;
  const failed = now.filter((s) => !s.agentNeedsInput && statusOf(s) === "error").length;
  const said = [waiting && `${waiting} waiting for you`, failed && `${failed} with an error`, working && `${working} working`];
  if (!controllers.length) return { about: "No projects yet", agents: "", state: "idle", busy: false };
  return {
    about: `${controllers.length} ${controllers.length === 1 ? "project" : "projects"}`,
    agents: said.filter(Boolean).join(", ") || "no agent at work",
    state: waiting ? "waiting" : failed ? "error" : working ? "working" : "idle",
    busy: working > 0,
  };
}
