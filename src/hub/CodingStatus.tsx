import { useEffect, useReducer } from "react";
import { atWork } from "../shell/agentStatus";
import type { ShellController } from "../shell/ShellController";

/** What the agents of the coding workspace are doing, for its card. */
export function CodingStatus({ controllers }: { controllers: ShellController[] }) {
  const [, look] = useReducer((n: number) => n + 1, 0);
  const now = controllers.map((c) => c.getSnapshot());
  const waiting = now.filter((s) => s.agentNeedsInput).length;
  const working = now.filter((s) => atWork(s) && !s.agentNeedsInput).length;
  const said = [working && `${working} working`, waiting && `${waiting} waiting for you`].filter(Boolean).join(", ");

  useEffect(() => {
    // A controller speaks up many times a second while its agent writes.
    let due: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { due ??= setTimeout(() => { due = undefined; look(); }, 250); };
    const stops = controllers.map((c) => c.subscribe(soon));
    return () => { clearTimeout(due); stops.forEach((stop) => stop()); };
  }, [controllers]);

  if (!controllers.length) return <>No projects yet</>;
  return <>{controllers.length} {controllers.length === 1 ? "project" : "projects"}, {said || "no agent at work"}</>;
}
