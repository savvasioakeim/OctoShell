// Manual testing: every ready PR into a base branch, merged locally into one
// integration branch, `<base>-testing`, which lives in its own worktree. The QA
// window shows a tab per PR with a checkbox per point to check. Accepting a tab
// ticks all its boxes, and a fully ticked tab marks the PR manually tested. With
// Settings → Workspace "Allow automatic merge after manual testing" on, that
// mark also merges the PR on GitHub, while its head is still the tested commit.
//
// Nothing here pushes: the testing branch stays local. The project's "Seed test
// data" script (Project scripts) runs in the testing worktree after the merges.

import { useSyncExternalStore } from "react";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { capture, captureOut } from "../util/capture";
import { settingsStore } from "../settings/settingsStore";
import { projectConfigStore } from "../projects/projectConfig";
import { serviceStore } from "../services/serviceStore";
import {
  currentBranchScript,
  fetchPrHeadScript,
  isMergedScript,
  mergeAbortScript,
  mergeRefScript,
  prMergeTestedScript,
  readyPrsScript,
  refExistsScript,
  trackedChangesScript,
} from "../platform/shellScripts";
import { openQaWindow, showQaPrMerge } from "./qaHost";
import type { AutoQaPoint, QaItem, QaPrMerge, QaResult } from "./qaTypes";

/** One PR in a testing branch, and how far its manual test got. */
export interface ManualPr {
  number: number;
  title: string;
  url?: string;
  head: string;
  /** The head commit merged into the testing branch. */
  sha: string;
  /** What to check, one checkbox each. */
  points: string[];
  checked: boolean[];
  verdict: "approve" | "decline" | null;
  notes: string;
  /** When the last box was ticked; null while it isn't manually tested. */
  testedAt: number | null;
  merge?: QaPrMerge & { at: number };
  /** What Auto-QA found per point on this head, once it ran. */
  auto?: AutoQaPoint[];
}

/** One `<base>-testing` worktree and the PRs merged into it. */
export interface ManualRun {
  worktree: string;
  repoRoot: string;
  project: string;
  base: string;
  branch: string;
  builtAt: number;
  /** What the last build left out or got wrong, shown above the QA tabs. */
  notices: string[];
  /** The last "Seed test data" run, or null when the project has none. */
  seed: { command: string; code: number | null; output: string } | null;
  prs: ManualPr[];
  /** Auto-QA's last run on this pass (Settings, Review), shown under the
   *  notices. */
  autoQa?: { state: "running" | "done" | "stopped"; note: string; at: number };
}

interface GhPr {
  number: number;
  title: string;
  url?: string;
  headRefName: string;
  headRefOid?: string;
  isDraft?: boolean;
  body?: string;
}

const SUFFIX = "-testing";

function normKey(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** The base a branch tests against and its testing branch. Run from the
 *  testing worktree itself, the base is the branch it was made for. */
export function testingBranchFor(branch: string): { base: string; testing: string } {
  const base = branch.endsWith(SUFFIX) && branch.length > SUFFIX.length ? branch.slice(0, -SUFFIX.length) : branch;
  return { base, testing: `${base}${SUFFIX}` };
}

const TASK = /^\s*[-*+]\s+\[[ xX]\]\s+(.+?)\s*$/;
const HEADING = /^\s*(?:#{1,6}\s+(.+?)\s*#*\s*$|\*\*(.+?)\*\*:?\s*$)/;
const TEST_HEADING = /\b(?:test(?:s|ing)?|qa|verif(?:y|ication)|(?:what|how) to check)\b/i;

/** The points to check for a PR: the task-list items (`- [ ] …`) of its body.
 *  When some sit under a heading about testing ("Test plan", "QA", "How to
 *  verify"), only those count, so a PR template's own checklist stays out. With
 *  none at all there is one point, so the tab still has a box to tick. */
export function pointsFrom(body: string): string[] {
  let heading = "";
  const all: { text: string; heading: string }[] = [];
  for (const line of (body ?? "").split(/\r?\n/)) {
    const h = line.match(HEADING);
    if (h) {
      heading = (h[1] ?? h[2] ?? "").trim();
      continue;
    }
    const t = line.match(TASK);
    if (t) all.push({ text: t[1], heading });
  }
  const testing = all.filter((p) => TEST_HEADING.test(p.heading));
  const points = (testing.length ? testing : all).map((p) => p.text);
  return points.length ? points : ["Works as the PR describes"];
}

const firstLine = (c: { stdout: string; stderr: string }) =>
  (c.stderr.trim() || c.stdout.trim()).split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";

/** The full hash `ref` names, or "" when there's no such commit here. */
async function commitOf(cwd: string, ref: string): Promise<string> {
  if (!/^[\w./-]+$/.test(ref)) return "";
  const r = await capture(cwd, refExistsScript(ref));
  const sha = r.stdout.trim();
  return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : "";
}

class ManualTestStore {
  // A merge still "merging" when the app last closed never reported back, so it
  // reads as failed, which lets the next tick try again.
  private runs: Record<string, ManualRun> = Object.fromEntries(
    Object.entries(loadJSON<Record<string, ManualRun>>(KEY.manualTests, {})).map(([k, run]) => [
      k,
      {
        ...run,
        prs: run.prs.map((p) =>
          p.merge?.state === "merging" ? { ...p, merge: { state: "failed", error: "OctoShell closed before gh answered", at: p.merge.at } } : p,
        ),
      },
    ]),
  );
  private listeners = new Set<() => void>();

  getSnapshot = (): Record<string, ManualRun> => this.runs;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get(worktree: string): ManualRun | undefined {
    return this.runs[normKey(worktree)];
  }

  all(): ManualRun[] {
    return Object.values(this.runs);
  }

  put(run: ManualRun): void {
    this.runs = { ...this.runs, [normKey(run.worktree)]: run };
    saveJSON(KEY.manualTests, this.runs);
    this.listeners.forEach((l) => l());
  }

  /** Change one PR, only while it's still at `sha`. A tab or a merge from
   *  before a rebuild that moved the PR to another head must not touch the new
   *  head, which nobody has tested. */
  editPr(worktree: string, number: number, sha: string, edit: (pr: ManualPr) => ManualPr): ManualPr | undefined {
    const run = this.get(worktree);
    const at = run?.prs.findIndex((p) => p.number === number && p.sha === sha) ?? -1;
    if (!run || at < 0) return undefined;
    const prs = [...run.prs];
    prs[at] = edit(prs[at]);
    this.put({ ...run, prs });
    return prs[at];
  }
}

export const manualTests = new ManualTestStore();

/** React hook: the testing pass of this worktree, if it has one. */
export function useManualRun(worktree: string): ManualRun | undefined {
  const runs = useSyncExternalStore(manualTests.subscribe, manualTests.getSnapshot);
  return worktree ? runs[normKey(worktree)] : undefined;
}

/** Bring the testing worktree up to date: merge the base in, then every open,
 *  non-draft PR into the base, then run the project's seed script. A PR that
 *  doesn't merge cleanly is left out and named in the notices. Checks already
 *  ticked for a PR carry over while its head is the same commit. */
export async function buildTestingBranch(opts: {
  worktree: string;
  repoRoot: string;
  project: string;
  base: string;
}): Promise<ManualRun | { error: string }> {
  const { worktree, repoRoot, project, base } = opts;
  const branch = `${base}${SUFFIX}`;
  // A reused worktree is taken as it is, so someone may have switched it to
  // another branch. Merging there would build the wrong branch.
  const onBranch = await captureOut(worktree, currentBranchScript());
  if (onBranch !== branch) {
    return { error: `The testing worktree has ${onBranch || "no branch"} checked out, not ${branch}. Switch it back to ${branch}, then try again.` };
  }
  const dirty = await capture(worktree, trackedChangesScript());
  if (dirty.stdout.trim()) {
    return { error: `${branch} has changes nobody committed. Commit or discard them in its worktree, then try again.` };
  }

  // The base first, so each PR is tested on top of today's base.
  const upstream = (await capture(worktree, refExistsScript(`origin/${base}`))).code === 0 ? `origin/${base}` : base;
  const up = await capture(worktree, mergeRefScript(upstream, `Merge ${upstream} into ${branch}`));
  if (up.code !== 0) {
    await capture(worktree, mergeAbortScript());
    return { error: `${upstream} doesn't merge cleanly into ${branch}: ${firstLine(up)}` };
  }

  const listed = await capture(worktree, readyPrsScript(base));
  let found: GhPr[];
  try {
    if (listed.code !== 0) throw new Error(firstLine(listed) || `gh exited with ${listed.code}`);
    found = JSON.parse(listed.stdout || "[]");
  } catch (e) {
    return { error: `gh couldn't list the PRs into ${base}: ${e instanceof Error ? e.message : String(e)}` };
  }

  const prev = manualTests.get(worktree);
  const notices: string[] = [];
  const prs: ManualPr[] = [];
  for (const pr of [...found].sort((a, b) => a.number - b.number)) {
    if (pr.isDraft) {
      notices.push(`#${pr.number} is a draft, so it isn't in this build.`);
      continue;
    }
    // The commit GitHub reports is the one to test. A PR from a fork has no
    // branch on origin, so its head comes from GitHub's pull/<n>/head ref.
    const want = (pr.headRefOid ?? "").trim() || `origin/${pr.headRefName.replace(/[^\w./-]/g, "")}`;
    let sha = await commitOf(worktree, want);
    if (!sha) {
      await capture(worktree, fetchPrHeadScript(pr.number));
      sha = await commitOf(worktree, want);
    }
    if (!sha) {
      notices.push(`Couldn't fetch the head of #${pr.number}, so it isn't in this build.`);
      continue;
    }
    if ((await capture(worktree, isMergedScript(sha))).code !== 0) {
      const head = pr.headRefName.replace(/[^\w./-]/g, "");
      const m = await capture(worktree, mergeRefScript(sha, `Merge #${pr.number} (${head}) for manual testing`));
      if (m.code !== 0) {
        await capture(worktree, mergeAbortScript());
        const conflict = m.stdout.split(/\r?\n/).find((l) => l.startsWith("CONFLICT"))?.trim();
        notices.push(`#${pr.number} doesn't merge cleanly with the rest, so it isn't in this build: ${conflict ?? firstLine(m)}`);
        continue;
      }
    }
    const points = pointsFrom(pr.body ?? "");
    const same = prev?.prs.find((p) => p.number === pr.number);
    const old = same?.sha === sha ? same : undefined;
    prs.push(
      old && old.points.join("\n") === points.join("\n")
        ? { ...old, title: pr.title, url: pr.url }
        : {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            head: pr.headRefName,
            sha,
            points,
            checked: points.map(() => false),
            verdict: null,
            notes: same?.notes ?? "",
            testedAt: null,
          },
    );
  }

  // Test data last, against the code that was just merged.
  const command = (projectConfigStore.get(worktree).seed || projectConfigStore.get(repoRoot).seed || "").trim();
  let seed: ManualRun["seed"] = null;
  if (command) {
    const s = await capture(worktree, command);
    const output = `${s.stdout}${s.stderr}`.trim();
    seed = { command, code: s.code, output: output.length > 2000 ? output.slice(-2000) : output };
    if (s.code !== 0) notices.push(`Seeding test data failed (exit ${s.code ?? "killed"}): ${firstLine(s)}`);
  }

  const run: ManualRun = { worktree, repoRoot, project, base, branch, builtAt: Date.now(), notices, seed, prs };
  manualTests.put(run);
  return run;
}

// The tested commit is part of the id, so a tab from before a rebuild that
// moved its PR to a new head never stands for the new head.
export const itemPrefix = (run: ManualRun) => `manual:${normKey(run.worktree)}#`;
export const itemId = (run: ManualRun, p: ManualPr) => `${itemPrefix(run)}${p.number}@${p.sha}`;

/** The lines above a pass's QA tabs: what the build left out, then Auto-QA's. */
export const noticesOf = (run: ManualRun) => [...run.notices, ...(run.autoQa ? [run.autoQa.note] : [])];

/** Open the QA window with a tab per PR of this testing branch. */
export function openManualTesting(run: ManualRun): Promise<void> {
  const byId = new Map(run.prs.map((p) => [itemId(run, p), p]));
  const dev = () => (projectConfigStore.get(run.worktree).dev || projectConfigStore.get(run.repoRoot).dev || "").trim();
  const items: QaItem[] = run.prs.map((p) => ({
    id: itemId(run, p),
    title: `#${p.number} ${p.title}`,
    project: run.project,
    branch: p.head,
    startCommand: dev() || undefined,
    whatToCheck: "",
    steps: p.points,
    pr: { number: p.number, url: p.url, sha: p.sha, ...(p.merge ? { merge: p.merge } : {}), ...(p.auto ? { auto: p.auto } : {}) },
  }));
  const results: QaResult[] = run.prs.map((p) => ({
    id: itemId(run, p),
    verdict: p.verdict,
    notes: p.notes,
    checked: p.checked,
  }));
  const servers = new Set<string>();
  const apply = (r: QaResult) => {
    const pr = byId.get(r.id);
    if (pr) recordResult(run.worktree, r.id, pr.number, pr.sha, r);
  };
  return openQaWindow(
    items,
    {
      // Every PR runs from the testing worktree, where they're merged together.
      onStartServer: async () => {
        const command = dev();
        if (!command) {
          throw new Error(`No dev server command for ${run.project}. Set one in Project scripts, then retry.`);
        }
        const { id, url, reused, refused } = await serviceStore.start({ name: run.branch, cwd: run.worktree, command, startedBy: "QA" });
        // A refused row is tracked too: "Stop it and start this" in Services
        // can bring it up later, and closing QA must stop it then.
        if (!reused) servers.add(id);
        if (refused) throw new Error(refused);
        return { url };
      },
      onResult: apply,
      onClosed: (all) => {
        all.forEach(apply);
        for (const id of servers) void serviceStore.stop(id);
      },
    },
    results,
    // A rebuild replaces this pass's tabs and notices in an open window.
    { notices: noticesOf(run), replaces: (id) => id.startsWith(itemPrefix(run)) },
  );
}

/** Save a tab's ticks and verdict. The tick that completes it marks the PR
 *  manually tested, and merges it on GitHub when the setting allows. It takes
 *  a person's "approve" (Accept, or their tick on the last box): boxes that
 *  Auto-QA ticked never complete a tab on their own. */
function recordResult(worktree: string, id: string, number: number, sha: string, r: QaResult): void {
  let became = false;
  const pr = manualTests.editPr(worktree, number, sha, (p) => {
    const checked = r.checked ? p.points.map((_, i) => !!r.checked?.[i]) : p.checked;
    const tested = p.points.length > 0 && checked.every(Boolean) && r.verdict === "approve";
    became = tested && p.testedAt === null;
    // A PR merged on GitHub stays tested: the merge can't be taken back.
    const testedAt = tested ? (p.testedAt ?? Date.now()) : p.merge?.state === "merged" ? p.testedAt : null;
    return { ...p, checked, verdict: r.verdict, notes: r.notes ?? p.notes, testedAt };
  });
  if (pr && became && pr.merge?.state !== "merged" && pr.merge?.state !== "merging" && settingsStore.getSnapshot().workspace.manualTestAutoMerge) {
    void mergeTested(worktree, id, pr);
  }
}

async function mergeTested(worktree: string, id: string, pr: ManualPr): Promise<void> {
  const set = (merge: QaPrMerge) => {
    manualTests.editPr(worktree, pr.number, pr.sha, (p) => ({ ...p, merge: { ...merge, at: Date.now() } }));
    showQaPrMerge({ id, merge });
  };
  set({ state: "merging" });
  try {
    const res = await capture(worktree, prMergeTestedScript(pr.number, pr.sha));
    set(res.code === 0 ? { state: "merged" } : { state: "failed", error: firstLine(res) || `gh exited with ${res.code}` });
  } catch (e) {
    set({ state: "failed", error: String(e) });
  }
}
