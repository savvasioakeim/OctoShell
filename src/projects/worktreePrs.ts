// Deciding which worktrees can be auto-removed, from ONE command per repository.
//
// This used to run a fresh PowerShell per open worktree every two minutes, each
// invoking `git` and then `gh`. On Windows that turned out to be visible: `gh`
// starts a second `gh` (its git credential helper), which starts `tzutil`, which
// allocates its own console -- and with Windows Terminal set as the default
// terminal application, a console allocation opens a real terminal window. With
// nineteen projects open that is nineteen chances to flash a window across
// whatever you were doing, every two minutes.
//
// One `git worktree list` plus one `gh pr list` per repository answers the same
// question, so the fan-out disappears.

import { worktreePrPollScript } from "../platform/shellScripts";
import { SPLIT } from "./worktreePrParse";

export { SPLIT, normPath, parseFinishedWorktrees, type FinishedWorktree } from "./worktreePrParse";

/** The one command whose output `parseFinishedWorktrees` reads. Written for both
 *  script shells in the platform layer, so it runs under sh on macOS too. */
export function pollCommand(): string {
  return worktreePrPollScript(SPLIT);
}
