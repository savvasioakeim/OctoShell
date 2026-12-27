// Merges pull requests into a worktree of their own, runs the project's tests there
// and prepares the QA. Started by you from a project's menu, or by the orchestrator.
import { invoke } from "@tauri-apps/api/core";
import { openPrsScript } from "../platform/shellScripts";
import { normKey, projectConfigStore } from "../projects/projectConfig";
import type { ShellController } from "../shell/ShellController";
import { capture } from "../util/capture";
import { qaChecks } from "./qaChecks";
import type { QaItem } from "./qaTypes";
import { PR_FIELDS, commonBase, pointsOf, togetherBranch, type Outcome, type Pr } from "./together";

/** The project's open pull requests, newest first. */
export async function openPrs(cwd: string): Promise<Pr[]> {
  const got = await capture(cwd, openPrsScript(PR_FIELDS));
  if (got.code !== 0) throw new Error(got.stderr.trim().split(/\r?\n/)[0] || "gh, GitHub's command line tool, did not answer");
  return JSON.parse(got.stdout || "[]");
}

interface Made {
  merged: number[];
  leftOut: { number: number; files: string[]; with: number[]; why: string }[];
  installs: string[];
}

const going = new Set<string>();

export async function runTogether(opts: {
  cwd: string;
  picked: Pr[];
  open: Pr[];
  /** Opens the worktree of a branch as a project, making it when there is none. */
  worktree: (branch: string) => Promise<{ controller: ShellController } | { error: string } | null | undefined>;
  onStep?: (text: string) => void;
}): Promise<Outcome> {
  const { picked, open, onStep } = opts;
  const base = commonBase(picked, open);
  if (!base) throw new Error("They lead to different branches. Pick ones that lead to the same.");
  const branch = togetherBranch(base);
  const key = `${normKey(opts.cwd)} ${branch}`;
  if (going.has(key)) throw new Error("Pull requests of this project are being tested already.");
  going.add(key);
  try {
    onStep?.(`Opening the worktree ${branch}…`);
    const tree = await opts.worktree(branch);
    if (!tree || "error" in tree) throw new Error(tree?.error ?? `the worktree ${branch} could not be made`);
    const { controller } = tree;
    const now = controller.getSnapshot();
    if (now.agentBusy || now.agentChecking) throw new Error(`The project ${branch} is at work. Try again when it has finished.`);
    qaChecks.stopIn(controller.getCwd());
    onStep?.("Merging them there…");
    // In the order they were opened, so one comes after those it is stacked on.
    const prs = [...picked].sort((a, b) => a.number - b.number);
    const made = await invoke<Made>("merge_together", { path: controller.getCwd(), branch, base, picks: prs.map((p) => ({ number: p.number, sha: p.headRefOid })) });
    const by = (n: number) => prs.find((p) => p.number === n)!;
    const outcome: Outcome = {
      branch, base,
      merged: made.merged.map(by),
      leftOut: made.leftOut.map((l) => ({ ...l, pr: by(l.number) })),
      installs: made.installs,
      tests: "none", command: "", why: "",
    };
    if (!outcome.merged.length) return outcome;
    onStep?.("Running the project's tests…");
    return { ...outcome, ...(await controller.runProjectTests()) };
  } finally {
    going.delete(key);
  }
}

/** One item to look at for each pull request that is in. */
export function qaOf(project: string, cwd: string, o: Outcome): QaItem[] {
  // They share a worktree, so one from a fork is in the code of all of them.
  const fork = o.merged.some((p) => p.isCrossRepository);
  return o.merged.map((p) => {
    const steps = pointsOf(p.body);
    return {
      id: crypto.randomUUID(),
      title: `#${p.number} ${p.title}`,
      project,
      branch: p.headRefName,
      runIn: o.branch,
      ...(fork && { fork: true as const }),
      startCommand: projectConfigStore.get(cwd).dev || "npm run dev",
      whatToCheck: steps.length ? "" : p.body.trim().slice(0, 600) || "It works as its title says, together with the others.",
      ...(steps.length && { steps }),
    };
  });
}
