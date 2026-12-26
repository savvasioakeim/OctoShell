// The checks of a task the orchestrator sent, once its agent has ended: the
// project's own tests, then the review agent when there is a new commit.
import { invoke } from "@tauri-apps/api/core";
import { commitsSinceScript, workMarkScript } from "../platform/shellScripts";
import { mainCheckout, normKey, projectConfigStore } from "../projects/projectConfig";
import { buildProbe, parseProbe, testCommandFor } from "../projects/stacks";
import { captureOut } from "../util/capture";
import { parseMark, type WorkMark } from "./newWork";

const LIMIT_SECONDS = 10 * 60;

/** Per folder, the commit its last review read up to. The tabs of a folder share
 *  it, so a commit is reviewed once. */
const reviewed = new Map<string, string>();

/** The state of a folder now, or null when it can't be read. */
export async function markWork(cwd: string): Promise<WorkMark | null> {
  try {
    return parseMark(await captureOut(cwd, workMarkScript()));
  } catch {
    return null;
  }
}

/** The state a task starts from. Reviews of a folder count from its first one. */
export async function startOfWork(cwd: string): Promise<WorkMark | null> {
  const mark = await markWork(cwd);
  if (mark?.head && !reviewed.has(normKey(cwd))) reviewed.set(normKey(cwd), mark.head);
  return mark;
}

export interface NewCommits {
  /** What to read: the range, or just the last commit when it isn't known. */
  range: string | null;
  /** The review never ran, so they are still to be reviewed. */
  release: () => void;
}

/** Take the commits nobody has reviewed yet. Null when there are none. */
export async function takeNewCommits(cwd: string, head: string): Promise<NewCommits | null> {
  const key = normKey(cwd);
  const from = reviewed.get(key);
  if (!head || from === head) return null;
  const count = from ? await captureOut(cwd, commitsSinceScript(from, head)).catch(() => "") : "";
  // Another tab of the folder may have taken them meanwhile.
  if (reviewed.get(key) !== from) return null;
  reviewed.set(key, head);
  if (count === "0") return null; // another branch, with nothing of its own
  return {
    range: from && count ? `${from}..${head}` : null,
    release: () => {
      if (reviewed.get(key) !== head) return;
      if (from) reviewed.set(key, from);
      else reviewed.delete(key);
    },
  };
}

/** The test command of a project: the one in its settings, else the one its files
 *  tell. A worktree without its own has its repo's. */
export async function testsOf(cwd: string): Promise<string | null> {
  const own = projectConfigStore.get(cwd).test;
  if (own) return own;
  const repo = await mainCheckout(cwd).catch(() => null);
  const shared = repo && projectConfigStore.get(repo).test;
  return shared || (testCommandFor(parseProbe(await captureOut(cwd, buildProbe())))?.command ?? null);
}

interface CheckEnd {
  output: string;
  code: number | null;
  timedOut: boolean;
}

let last: Promise<unknown> = Promise.resolve();

/** Run a project's tests. One project at a time: agents often end together, and
 *  several suites at once would slow the computer down and fail on time limits.
 *  Null when it is no longer wanted by the time its turn comes. */
export function runTests(id: string, cwd: string, command: string, wanted: () => boolean): Promise<CheckEnd | null> {
  const mine = last.then(() => (wanted() ? invoke<CheckEnd>("run_check", { id, cwd, command, seconds: LIMIT_SECONDS }) : null));
  last = mine.catch(() => {});
  return mine;
}

export const stopTests = (id: string) => void invoke("stop_check", { id }).catch(() => {});

/** Why the tests count as failed, short enough to send along. */
export function whyFailed(end: CheckEnd, text: string): string {
  const how = end.timedOut ? `They did not end within ${LIMIT_SECONDS / 60} minutes.` : `They ended with code ${end.code ?? "unknown"}.`;
  return `${how} The end of what they printed:\n${text.trim().slice(-1200)}`;
}
