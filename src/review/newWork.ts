// What a task left behind, and so what there is to check when it ends.
// Import-free, so scripts/tests/newWork.test.mjs can run it.

/** A folder's git state at one moment. */
export interface WorkMark {
  /** The commit checked out. "" outside a repo, or before its first commit. */
  head: string;
  /** Stands for everything that is not committed. */
  loose: string;
}

/** Two lines: the commit, then a hash of the uncommitted changes. */
export function parseMark(out: string): WorkMark {
  const lines = out.split(/\r?\n/).map((l) => l.trim());
  const hash = (l = "") => (/^[0-9a-f]{40,64}$/.test(l) ? l : "");
  // Without a commit only the hash is printed, on the first or the second line.
  return lines.length > 1 ? { head: hash(lines[0]), loose: hash(lines[1]) } : { head: "", loose: hash(lines[0]) };
}

/** Whether a task touched the code. Outside a repo nobody can tell, so: yes. */
export function changed(before: WorkMark | null, after: WorkMark): boolean {
  return !before || !before.head || !after.head || before.head !== after.head || before.loose !== after.loose;
}

/** How the check of a finished task went, for the orchestrator and the project. */
export interface TaskCheck {
  /** `none`: there is no test command. `skipped`: the task changed no code. */
  tests: "off" | "passed" | "failed" | "stopped" | "none" | "skipped";
  command: string;
  /** Why it failed: how it ended and the end of what it printed. */
  why: string;
  /** Whether a review started, and if not, why. */
  review: "off" | "started" | "no commit" | "held";
}

/** What the orchestrator is told about it. "" when there is nothing to add. */
export function checkLines(c: TaskCheck | null): string {
  if (!c) return "";
  const tests = {
    off: "",
    skipped: "",
    none: "\n🧪 tests: none found in this project, so nothing proves the work.",
    passed: `\n🧪 tests: ✅ passed (${c.command}).`,
    stopped: "\n🧪 tests: stopped before they ended, so the work is NOT verified.",
    failed: `\n🧪 tests: ❌ FAILED (${c.command}). The task is NOT done, whatever its report says. ${c.why}`,
  }[c.tests];
  return tests + (c.review === "no commit" ? "\n🔎 review agent: not run for the last task, it made no new commit." : "");
}
