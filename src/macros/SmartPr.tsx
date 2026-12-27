import { useEffect, useState, type ComponentType } from "react";
import type { ShellController } from "../shell/ShellController";
import {
  currentBranchScript,
  nothingNewScript,
  prCommentsScript,
  prCreateScript,
  prViewJsonScript,
  pushBranchScript,
  remoteHeadScript,
} from "../platform/shellScripts";
import { capture, captureOut } from "../util/capture";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { MacroRow } from "./ProjectMacros";
import { BranchPrIcon, CheckIcon, CommentsIcon, SearchIcon, UploadIcon } from "../ui/icons";

/**
 * One row that takes a branch through its PR, a step for each click:
 *
 * - **Create**: push the branch, then `gh pr create --fill`.
 * - **Check**: merged or closed ends it, new review comments lead to Resolve.
 * - **Resolve**: the agent fixes what the comments ask and commits. It does not
 *   push, so you can look at it first.
 * - **Update**: push the fixes, then back to Check.
 *
 * Where each branch stands is kept, so it survives a restart. Needs `gh`, signed in.
 */
type Phase = "create" | "check" | "resolve" | "update" | "done";
/** `seen`: how many reviews and comments the agent has already dealt with. */
type Entry = { pr: number; phase: Phase; seen: number };

export interface BranchPr {
  number: number;
  /** OPEN, MERGED or CLOSED. */
  state: string;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or null. */
  reviewDecision: string | null;
  /** Reviews and comments so far. */
  feedback: number;
}

/** The PR of the branch checked out there. Null without one, or without `gh`. */
export async function branchPr(cwd: string): Promise<BranchPr | null> {
  try {
    const j = JSON.parse(await captureOut(cwd, prViewJsonScript()));
    if (typeof j?.number !== "number") return null;
    return {
      number: j.number,
      state: String(j.state ?? ""),
      reviewDecision: j.reviewDecision ?? null,
      feedback: (j.reviews?.length ?? 0) + (j.comments?.length ?? 0),
    };
  } catch {
    return null;
  }
}

/** Run a step, or throw what the tool said went wrong. */
async function must(cwd: string, command: string): Promise<string> {
  const r = await capture(cwd, command);
  if (r.code !== 0) throw (r.stderr.trim() || r.stdout.trim() || "It failed without saying why.").slice(-400);
  return r.stdout;
}

export function SmartPr({ controller, found, onAgent }: {
  controller: ShellController;
  /** The branch's PR, looked up as the menu opened. */
  found: BranchPr | "looking" | null;
  /** The agent was given work. */
  onAgent: () => void;
}) {
  const cwd = controller.getCwd();
  const key = KEY.pr(controller.sessionId);
  const [branch, setBranch] = useState("");
  const [map, setMap] = useState(() => loadJSON<Record<string, Entry>>(key, {}));
  useEffect(() => {
    let live = true;
    void captureOut(cwd, currentBranchScript()).then((b) => { if (live) setBranch(b); }, () => {});
    return () => { live = false; };
  }, [cwd]);

  if (!branch || branch === "HEAD") return null; // no repo, or no branch

  const known = map[branch];
  const phase: Phase = known?.phase ?? (found && found !== "looking" && found.state === "OPEN" ? "check" : "create");
  const pr = known?.pr ?? (found && found !== "looking" ? found.number : 0);
  // Written at once: a step can outlive the menu it was clicked in.
  const set = (entry: Entry | null) => {
    const next = { ...loadJSON<Record<string, Entry>>(key, {}) };
    if (entry) next[branch] = entry;
    else delete next[branch];
    saveJSON(key, next);
    setMap(next);
  };

  const create = async () => {
    if (/^(main|master)$/.test(branch)) return `This is ${branch}. Make a branch for the change first.`;
    // Everything that would refuse the PR is asked before the push: GitHub makes
    // the first branch it ever gets the main one, and a push can't be taken back.
    const head = await must(cwd, remoteHeadScript());
    const main = /^ref: refs\/heads\/(\S+)/m.exec(head)?.[1];
    const commit = /^([0-9a-f]{40,64})\s/m.exec(head)?.[1];
    if (!commit) return "GitHub has no main branch for this repo yet, and would make this one it. Push your main branch first.";
    if (branch === main) return `GitHub has ${branch} as this repo's main branch, so there is nothing to merge it into. You can change that in the repo's settings on GitHub.`;
    if ((await capture(cwd, nothingNewScript(commit))).code === 0)
      return `Nothing here that ${main ?? "the main branch"} doesn't have. Commit something first.`;
    await must(cwd, pushBranchScript(branch, true));
    let now = await branchPr(cwd);
    if (now?.state !== "OPEN") {
      await must(cwd, prCreateScript());
      now = await branchPr(cwd);
    }
    if (!now) return "gh made no PR.";
    // Comments already on it count as new.
    set({ phase: "check", pr: now.number, seen: 0 });
    return `PR #${now.number} is open.`;
  };

  const check = async () => {
    const now = await branchPr(cwd);
    if (!now) {
      set(null);
      return "No PR for this branch.";
    }
    const seen = known?.seen ?? 0;
    if (now.state !== "OPEN") {
      set({ phase: "done", pr: now.number, seen });
      return now.state === "MERGED" ? "Merged." : "Closed without a merge.";
    }
    // Not only requested changes: you can't request them on your own PR.
    const fresh = now.feedback > seen;
    set({ phase: fresh ? "resolve" : "check", pr: now.number, seen });
    if (fresh) return "There are new comments.";
    return now.reviewDecision === "APPROVED" ? "Approved, ready to merge." : "No new comments.";
  };

  const resolve = async () => {
    const comments = await must(cwd, prCommentsScript(pr));
    const now = await branchPr(cwd);
    set({ phase: "update", pr, seen: now?.feedback ?? known?.seen ?? 0 });
    controller.setMode("agent");
    controller.runAgent(
      `Changes were requested on PR #${pr}. Read the review comments below, make the code fixes they ask for ` +
        `and commit them. Do NOT push: that happens by hand, after a look at them.\n\n${comments}`,
    );
    onAgent();
    return "";
  };

  const update = async () => {
    if (controller.getSnapshot().agentBusy) return "The agent is still at work.";
    await must(cwd, pushBranchScript(branch, false));
    set({ phase: "check", pr, seen: known?.seen ?? 0 });
    return "Pushed.";
  };

  const STEP: Record<Phase, { Icon: ComponentType; label: string; run: () => Promise<string>; title: string }> = {
    create: { Icon: BranchPrIcon, label: "Create PR", run: create, title: "Pushes this branch and opens a PR with gh" },
    check: { Icon: SearchIcon, label: `Check PR #${pr}`, run: check, title: "Asks GitHub for new comments, an approval or a merge" },
    resolve: { Icon: CommentsIcon, label: `Resolve comments on #${pr}`, run: resolve, title: "Gives the review comments to the agent, to fix and commit. It does not push." },
    update: { Icon: UploadIcon, label: `Push to PR #${pr}`, run: update, title: "Pushes the agent's fixes. Look at them first." },
    done: { Icon: CheckIcon, label: `Done with #${pr}`, run: async () => { set(null); return ""; }, title: "Forgets this PR, so the branch can get another" },
  };
  const { Icon, label, run, title } = STEP[phase];
  const looking = !known && found === "looking";
  return (
    <MacroRow
      Icon={looking ? BranchPrIcon : Icon}
      label={looking ? "PR…" : label}
      title={looking ? "Looking for this branch's PR" : title}
      run={run}
      disabled={looking}
      strong={phase === "resolve" || phase === "update"}
    />
  );
}
