import { useState } from "react";
import { isMac } from "../platform/platform";

/** One short hint for the progress frame while the agent has no plan, so the
 *  frame never sits there empty. Each says something the UI doesn't show on its
 *  own. A new one comes each time the frame empties again, never on a timer:
 *  text that changes while you read is worse than no hint. */
const shortcut = (k: string) => (isMac() ? `⌘${k}` : `Ctrl+${k}`);

// Built when shown, not at import: the platform is only known once the app has
// asked the backend, and reading it earlier said "Ctrl" on a Mac.
const hints = () => [
  `${shortcut("J")} switches this tab between Shell and Agent.`,
  `While the agent works, Enter queues a message and ${shortcut("Enter")} has it read now.`,
  "Paste or drop a screenshot on the input to attach it.",
  "Right-click a project, or press Shift+F10 on it, for worktrees, PRs and more.",
  "Escape closes the top menu or dialog, and focus goes back where it was.",
  "Tab completes a path in the input. On an empty input it moves focus on.",
  `${shortcut("1")} to ${shortcut("9")} switch between projects.`,
  `${shortcut("T")} opens a project, ${shortcut("W")} closes this one.`,
];

// Where the next frame starts, shared by every tab so two tabs don't show the
// same hint side by side. Random at launch, so a restart doesn't replay the list.
let next = Math.floor(Math.random() * 1000);

export function FrameHint() {
  const [hint] = useState(() => {
    const all = hints();
    return all[next++ % all.length];
  });
  return (
    <div className="truncate text-center text-[11px] text-muted" title={hint}>
      {hint}
    </div>
  );
}
