import { useEffect, useReducer } from "react";
import { atWork } from "../shell/agentStatus";
import type { ShellController, ShellSnapshot } from "../shell/ShellController";

export type AgentState = "waiting" | "working" | "done" | "error" | "idle";

/** How many turns of a project's agent had ended when the user last had it on screen. */
const seen = new WeakMap<ShellController, number>();
const onSeen = new Set<() => void>();

/** The project on screen, null for none: how its agent ended is no news while it is there. */
export function useSeen(controller: ShellController | null) {
  useEffect(() => {
    if (!controller) return;
    const look = () => {
      const { agentTurns } = controller.getSnapshot();
      if ((seen.get(controller) ?? 0) === agentTurns) return;
      seen.set(controller, agentTurns);
      onSeen.forEach((tell) => tell());
    };
    look();
    return controller.subscribe(look);
  }, [controller]);
}

/** How the agent of a project is doing. What the user runs in the terminal has no part in it. */
function agentState(s: ShellSnapshot, seenTurns = 0): AgentState {
  if (s.agentNeedsInput) return "waiting";
  if (atWork(s)) return "working";
  // Nothing ended since the user looked, or since the app started: the history has older turns.
  if (s.agentTurns === seenTurns) return "idle";
  for (let i = s.blocks.length - 1; i >= 0; i--) {
    const how = s.blocks[i].turn?.how;
    if (how) return how === "failed" ? "error" : how === "finished" ? "done" : "idle";
  }
  return "idle";
}

export interface AgentCounts {
  waiting: number;
  working: number;
  /** Ended, and the user has not been there since. The same for `error`. */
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
    onSeen.add(soon);
    return () => { clearTimeout(due); onSeen.delete(soon); stops.forEach((stop) => stop()); };
  }, [controllers]);

  const states = controllers.map((c) => agentState(c.getSnapshot(), seen.get(c)));
  const count = (state: AgentState) => states.filter((s) => s === state).length;
  return { waiting: count("waiting"), working: count("working"), done: count("done"), error: count("error"), each: states.join() };
}

/** The one thing a colour shows of them: first what needs the user. */
export function stateOf(c?: AgentCounts): AgentState {
  return c?.waiting ? "waiting" : c?.error ? "error" : c?.working ? "working" : c?.done ? "done" : "idle";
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
