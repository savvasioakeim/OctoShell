// Trying several pull requests together: which ones, on which branch, and what to
// check. Kept free of imports so its tests need nothing installed.

export interface Pr {
  number: number;
  title: string;
  url: string;
  /** Its branch, and the last commit GitHub has of it. */
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  /** From someone's fork, so its code may be a stranger's. */
  isCrossRepository: boolean;
  body: string;
}

export const PR_FIELDS = "number,title,url,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository,body";

/** The worktree they are merged in, one for each base branch. */
export const togetherBranch = (base: string) => `together-${base.replace(/[^A-Za-z0-9._-]/g, "-")}`;

/** The branch a set of pull requests leads to. One that is stacked on another open
 *  one counts as leading where that one does. Null when they lead to different ones. */
export function commonBase(picked: Pr[], open: Pr[]): string | null {
  const root = (pr: Pr): string => {
    const seen = new Set<string>();
    let base = pr.baseRefName;
    for (let under; !seen.has(base) && (under = open.find((p) => !p.isCrossRepository && p.headRefName === base)); ) {
      seen.add(base);
      base = under.baseRefName;
    }
    return base;
  };
  const bases = new Set(picked.map(root));
  return bases.size === 1 ? [...bases][0] : null;
}

/** The pull requests the orchestrator named, by number or by branch. It may not pick
 *  one from a fork: trying it runs its code. */
export function findPrs(names: string[], open: Pr[]): { prs: Pr[]; problem: string } {
  const prs = new Set<Pr>();
  for (const name of names) {
    const n = name.replace(/^#/, "");
    const pr = open.find((p) => String(p.number) === n) ?? open.find((p) => !p.isCrossRepository && p.headRefName === name);
    if (!pr) return { prs: [], problem: `there is no open pull request "${name}"` };
    if (pr.isCrossRepository) return { prs: [], problem: `#${pr.number} comes from a fork, so only you can pick it: right-click the project, Test PRs together` };
    prs.add(pr);
  }
  return prs.size > 1 ? { prs: [...prs], problem: "" } : { prs: [], problem: "it takes two or more open pull requests" };
}

const TASK = /^\s*[-*+]\s+\[[ xX]\]\s+(.+?)\s*$/;
const HEADING = /^\s*(?:#{1,6}\s+(.+?)\s*#*|\*\*(.+?)\*\*:?)\s*$/;
const ABOUT_TESTS = /\b(?:test(?:s|ing)?|qa|verif(?:y|ication)|(?:what|how) to check)\b/i;

/** What to check in a pull request: the checkboxes of its description. When some are
 *  under a heading about testing, only those, so a template's own list stays out. */
export function pointsOf(body: string): string[] {
  let about = false;
  const all: { text: string; about: boolean }[] = [];
  for (const line of body.split(/\r?\n/)) {
    const heading = line.match(HEADING);
    if (heading) about = ABOUT_TESTS.test(heading[1] ?? heading[2]);
    const task = line.match(TASK);
    if (task) all.push({ text: task[1], about });
  }
  const testing = all.filter((p) => p.about);
  return (testing.length ? testing : all).map((p) => p.text);
}

export interface Outcome {
  branch: string;
  base: string;
  merged: Pr[];
  leftOut: { pr: Pr; files: string[]; with: number[]; why: string }[];
  installs: string[];
  tests: "passed" | "failed" | "none" | "stopped";
  command: string;
  /** Why the tests failed. */
  why: string;
}

const ref = (p: Pr) => `#${p.number}`;

/** How the tests went, in a sentence. */
export function testsLine(o: Outcome): string {
  if (o.tests === "none") return "This project has no tests that OctoShell can find.";
  if (o.tests === "stopped") return "The tests were stopped.";
  return `The tests ${o.tests === "passed" ? "passed" : "failed"} (${o.command}).`;
}

/** Why one was left out. */
export const leftOutLine = (l: Outcome["leftOut"][number], base: string) =>
  l.files.length ? `conflicts with ${l.with.map((n) => `#${n}`).join(", ") || base} in ${l.files.slice(0, 5).join(", ")}${l.files.length > 5 ? ` and ${l.files.length - 5} more` : ""}` : l.why;

export const installsLine = (o: Outcome) =>
  o.installs.length ? `They change ${o.installs.join(", ")}. If a package is missing, install in the worktree ${o.branch} first.` : "";

/** Something to fix before they can go in together. */
export const wantsFix = (o: Outcome) => o.tests === "failed" || o.leftOut.some((l) => l.files.length > 0);

/** The same, read from the note in the chat. */
export const noteWantsFix = (note: string) => note.startsWith("🧪 ") && /^- (The tests failed|Left out: .+: conflicts with )/m.test(note);

/** What the orchestrator is asked to do about it. */
export const FIX = `Have this fixed. For each conflict or failure send ONE task, with "branch", to the later of the pull requests involved. Its agent has to: pull its branch, fetch and merge into it the branch of the other one (origin/<branch>, or the base branch when that is what it conflicts with), resolve the conflict or fix what breaks when both are there while keeping what each was for, run the tests, commit, and push its own branch and no other. Tell the user that this pull request is then to be merged after the other. If the two want opposite things and only the user can choose, or one comes from a fork, ask the user instead of sending. When the agents have finished, test the same pull requests together again. Answer in the user's language.`;

/** What the orchestrator's chat is told. */
export function report(project: string, o: Outcome): string {
  return [
    `🧪 _(automated system note, not an orchestrator reply)_ Tested pull requests of **${project}** together, in the worktree ${o.branch}. Nothing was merged on GitHub.`,
    [
      `- Together: ${o.merged.map((p) => `${ref(p)} (${p.headRefName})`).join(", ") || "none"}`,
      ...o.leftOut.map((l) => `- Left out: ${ref(l.pr)} (${l.pr.headRefName}): ${leftOutLine(l, o.base)}`),
      `- ${testsLine(o)}`,
      ...(installsLine(o) ? [`- ${installsLine(o)}`] : []),
    ].join("\n"),
    ...(o.why ? [`\`\`\`\n${o.why.replace(/```/g, "'''")}\n\`\`\``] : []),
  ].join("\n\n");
}
