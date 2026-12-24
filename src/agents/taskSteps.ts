/** Which messages make an agent plan its steps, for the bar above the feed.
 *  A plan is not free: writing it and ticking it off are steps of the agent's
 *  own, and each one reads the whole conversation again. */
export type TaskSteps = "always" | "bigger" | "off";

const WHEN: Record<Exclude<TaskSteps, "off">, string> = {
  always:
    'This applies to EVERY task you are given (typed directly or dispatched by the orchestrator), including ones already phrased as "do these steps".',
  bigger:
    "This applies to a task that takes several distinct steps, typed directly or dispatched by the orchestrator. For a question, or a small job of one to three obvious actions, skip all of it and just do the work. If a small job turns out bigger, start the steps then.",
};
const SHAPE = (n: number, what: string) =>
  `${n}. Phrase ${what} as a short outcome (e.g. "Create todo.txt", "Write the tests"), not internal chatter.`;
const notProse = (mode: TaskSteps) =>
  mode === "always"
    ? "Do this even if the task looks simple or sequential — do NOT just describe the steps in prose."
    : "Do NOT just describe the steps in prose.";

/**
 * What an agent is told about its steps, on every message: told once, it drifts
 * back to prose, which the bar can't read. Empty when there is nothing to say.
 *
 * `claude` has OctoShell's own tool: the CLI's task list is not offered in the
 * sessions we launch. `acp` agents plan with a tool of theirs,
 * which their adapter passes on. The Gemini CLI has neither.
 */
export function stepRules(mode: TaskSteps, agent: "claude" | "acp" | "other"): string {
  if (mode === "off" || agent === "other") return "";
  const rules =
    agent === "claude"
      ? [
          `1. Before doing anything else, call the set_task_steps tool (from the octo_services MCP server) with an ordered list of 3–7 concrete, user-meaningful steps, and current = 1. ${notProse(mode)}`,
          "2. Each time you finish a step, call set_task_steps again with the SAME steps array and current set to the step you have just moved on to.",
          "3. When everything is done, call it once more with current set to steps.length + 1.",
          SHAPE(4, "each step"),
          "This is the ONLY thing that drives the user's live progress bar, so it must stay accurate from the first action to the last.",
          "If set_task_steps is genuinely not available to you, fall back to the CLI's own task list (TaskCreate/TaskUpdate) if you have it.",
        ]
      : [
          `1. Before doing anything else, use your planning / todo tool to lay out the task as a short ordered list of concrete, user-meaningful steps (aim for 3–7). ${notProse(mode)}`,
          "2. Keep that plan updated as you work: exactly ONE step in-progress at a time, and mark each step completed the moment it's done, before starting the next.",
          SHAPE(3, "each step's subject"),
          "This plan is the ONLY thing that drives the user's live progress bar, so it must stay accurate from the first action to the last.",
        ];
  const title = mode === "always" ? "<<OCTOSHELL TASK STEPS — MANDATORY>>" : "<<OCTOSHELL TASK STEPS>>";
  return [title, WHEN[mode], ...rules, "<</OCTOSHELL TASK STEPS>>"].join("\n");
}
