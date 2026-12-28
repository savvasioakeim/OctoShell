import { useEffect, useReducer } from "react";
import { atWork } from "../shell/agentStatus";
import type { ShellController, ShellSnapshot } from "../shell/ShellController";

type AgentState = "waiting" | "working" | "done" | "error" | "idle";

/** How the agent of a project is doing. What the user runs in the terminal has no part in it. */
function agentState(s: ShellSnapshot): AgentState {
  if (s.agentNeedsInput) return "waiting";
  if (atWork(s)) return "working";
  // The history also has the turns of another day.
  if (!s.agentTurns) return "idle";
  for (let i = s.blocks.length - 1; i >= 0; i--) {
    const how = s.blocks[i].turn?.how;
    if (how) return how === "failed" ? "error" : how === "finished" ? "done" : "idle";
  }
  return "idle";
}

export interface AgentCounts {
  waiting: number;
  working: number;
  done: number;
  error: number;
  /** Changes when any one agent does, also when the numbers stay the same. */
  each: string;
}

/** How many agents of these projects are in each state. */
export function useAgentCounts(controllers: ShellController[]): AgentCounts {
  const [, look] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    // A controller speaks up many times a second while its agent writes.
    let due: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { due ??= setTimeout(() => { due = undefined; look(); }, 250); };
    const stops = controllers.map((c) => c.subscribe(soon));
    return () => { clearTimeout(due); stops.forEach((stop) => stop()); };
  }, [controllers]);

  const states = controllers.map((c) => agentState(c.getSnapshot()));
  const count = (state: AgentState) => states.filter((s) => s === state).length;
  return { waiting: count("waiting"), working: count("working"), done: count("done"), error: count("error"), each: states.join() };
}

/** The counts in words, without those that are zero. */
export function sayCounts(c: AgentCounts): { state: AgentState; text: string }[] {
  const said: { state: AgentState; text: string }[] = [];
  if (c.waiting) said.push({ state: "waiting", text: `${c.waiting} waiting for you` });
  if (c.working) said.push({ state: "working", text: `${c.working} working` });
  else if (!c.waiting) said.push({ state: "idle", text: "no agent at work" });
  if (c.done) said.push({ state: "done", text: `${c.done} done` });
  if (c.error) said.push({ state: "error", text: `${c.error} with an error` });
  return said;
}
