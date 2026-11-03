// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
// The sh script runs against real throwaway repos in the OS temp folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  keptReason, parseWorktreeRemoval, removeWorktreePs, removeWorktreeSh, sweepSteps,
} from "../../src/platform/worktreeRemoval.ts";
import { removeGroup } from "../../src/projects/closedProjects.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" }).toString();

/** A repo with one commit and a worktree on a new branch; `origin` (a bare
 *  repo) holds main unless `remote` is false. */
function setup({ remote = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-rm-")));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "build/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  if (remote) {
    git(dir, "init", "-q", "--bare", "origin.git");
    git(repo, "remote", "add", "origin", path.join(dir, "origin.git"));
    git(repo, "push", "-q", "origin", "main");
  }
  const wt = path.join(dir, "wt's dir");
  git(repo, "worktree", "add", "-q", "-b", "feat/x", wt);
  return { dir, repo, wt, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const run = (repo, wt, opts) =>
  parseWorktreeRemoval(execFileSync("sh", ["-c", removeWorktreeSh(wt, opts)], { cwd: repo }).toString());
const registered = (repo, wt) => git(repo, "worktree", "list", "--porcelain").includes(wt);

test("a clean worktree whose commits are all on a remote is deleted", (t) => {
  const s = setup();
  t.after(s.done);
  fs.mkdirSync(path.join(s.wt, "build"));
  fs.writeFileSync(path.join(s.wt, "build", "out.js"), "ignored files don't count\n");
  assert.deepEqual(run(s.repo, s.wt), { removed: true });
  assert.equal(fs.existsSync(s.wt), false);
  assert.equal(registered(s.repo, s.wt), false);
});

test("uncommitted and untracked files keep it, counted per file", (t) => {
  const s = setup();
  t.after(s.done);
  fs.writeFileSync(path.join(s.wt, "README.md"), "changed\n");
  fs.mkdirSync(path.join(s.wt, "new"));
  fs.writeFileSync(path.join(s.wt, "new", "a.txt"), "a\n");
  fs.writeFileSync(path.join(s.wt, "new", "b.txt"), "b\n");
  assert.deepEqual(run(s.repo, s.wt), { removed: false, dirty: 3, ahead: 0 });
  assert.equal(fs.existsSync(path.join(s.wt, "new", "a.txt")), true);
  assert.equal(registered(s.repo, s.wt), true);
});

test("a commit on no remote keeps it; merged skips that test", (t) => {
  const s = setup();
  t.after(s.done);
  fs.writeFileSync(path.join(s.wt, "f.txt"), "f\n");
  git(s.wt, "add", ".");
  git(s.wt, "commit", "-q", "-m", "local");
  assert.deepEqual(run(s.repo, s.wt), { removed: false, dirty: 0, ahead: 1 });
  assert.equal(fs.existsSync(s.wt), true);
  assert.deepEqual(run(s.repo, s.wt, { merged: true }), { removed: true });
  assert.equal(fs.existsSync(s.wt), false);
});

test("merged still keeps a worktree with uncommitted files", (t) => {
  const s = setup();
  t.after(s.done);
  fs.writeFileSync(path.join(s.wt, "wip.txt"), "wip\n");
  assert.deepEqual(run(s.repo, s.wt, { merged: true }), { removed: false, dirty: 1, ahead: 0 });
  assert.equal(fs.existsSync(s.wt), true);
});

test("a repo with no remote never deletes", (t) => {
  const s = setup({ remote: false });
  t.after(s.done);
  assert.deepEqual(run(s.repo, s.wt), { removed: false, dirty: 0, ahead: 1 });
  assert.equal(fs.existsSync(s.wt), true);
});

test("a folder already gone is pruned and reads as removed", (t) => {
  const s = setup();
  t.after(s.done);
  fs.rmSync(s.wt, { recursive: true, force: true });
  assert.equal(registered(s.repo, s.wt), true);
  assert.deepEqual(run(s.repo, s.wt), { removed: true });
  assert.equal(registered(s.repo, s.wt), false);
});

test("a folder git can't read as a worktree is left alone", (t) => {
  const s = setup();
  t.after(s.done);
  fs.rmSync(path.join(s.wt, ".git"));
  assert.deepEqual(run(s.repo, s.wt), { removed: false, dirty: 0, ahead: 0, problem: "unreadable" });
  assert.equal(fs.existsSync(path.join(s.wt, "README.md")), true);
});

test("a worktree with submodules is kept: their git data lives in the repo's worktree entry", (t) => {
  const s = setup();
  t.after(s.done);
  const sub = path.join(s.dir, "sub");
  fs.mkdirSync(sub);
  git(sub, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(sub, "s.txt"), "s\n");
  git(sub, "add", ".");
  git(sub, "commit", "-q", "-m", "sub");
  git(s.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib");
  git(s.repo, "commit", "-q", "-m", "add submodule");
  git(s.repo, "push", "-q", "origin", "main");
  const wt2 = path.join(s.dir, "wt2");
  git(s.repo, "worktree", "add", "-q", "-b", "feat/sub", wt2);
  git(wt2, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
  assert.deepEqual(run(s.repo, wt2), { removed: false, dirty: 0, ahead: 0, problem: "submodules" });
  assert.equal(fs.existsSync(path.join(wt2, "lib", "s.txt")), true);
  assert.match(keptReason("wt2", run(s.repo, wt2)), /it has submodules/);
});

test("a main checkout is never removed, even clean and pushed", (t) => {
  const s = setup();
  t.after(s.done);
  const main = path.join(s.dir, "clone");
  git(s.dir, "clone", "-q", "-b", "main", path.join(s.dir, "origin.git"), main);
  assert.equal(fs.existsSync(path.join(main, "README.md")), true);
  assert.deepEqual(run(s.repo, main), { removed: false, dirty: 0, ahead: 0, problem: "unreadable" });
  assert.deepEqual(run(s.wt, s.repo), { removed: false, dirty: 0, ahead: 0, problem: "unreadable" });
  assert.equal(fs.existsSync(path.join(main, "README.md")), true);
  assert.equal(fs.existsSync(path.join(s.repo, "README.md")), true);
});

test("check only says safe and deletes nothing; a missing folder is still pruned", (t) => {
  const s = setup();
  t.after(s.done);
  assert.deepEqual(run(s.repo, s.wt, { check: true }), { removed: false, safe: true });
  assert.equal(fs.existsSync(s.wt), true);
  assert.equal(registered(s.repo, s.wt), true);
  fs.writeFileSync(path.join(s.wt, "wip.txt"), "wip\n");
  assert.deepEqual(run(s.repo, s.wt, { check: true }), { removed: false, dirty: 1, ahead: 0 });
  fs.rmSync(s.wt, { recursive: true, force: true });
  assert.deepEqual(run(s.repo, s.wt, { check: true }), { removed: true });
  assert.equal(registered(s.repo, s.wt), false);
});

test("the parser reads each line, and anything else as unreadable", () => {
  assert.deepEqual(parseWorktreeRemoval("noise\nOCTO_RM removed\n"), { removed: true });
  assert.deepEqual(parseWorktreeRemoval("OCTO_RM kept dirty=2 ahead=1\r\n"), { removed: false, dirty: 2, ahead: 1 });
  assert.deepEqual(parseWorktreeRemoval("OCTO_RM kept stuck"), { removed: false, dirty: 0, ahead: 0, problem: "stuck" });
  assert.deepEqual(parseWorktreeRemoval("OCTO_RM kept submodules"), { removed: false, dirty: 0, ahead: 0, problem: "submodules" });
  assert.deepEqual(parseWorktreeRemoval("OCTO_RM safe"), { removed: false, safe: true });
  assert.deepEqual(parseWorktreeRemoval("OCTO_RM kept unreadable"), { removed: false, dirty: 0, ahead: 0, problem: "unreadable" });
  assert.deepEqual(parseWorktreeRemoval(""), { removed: false, dirty: 0, ahead: 0, problem: "unreadable" });
});

test("the PowerShell script has the same steps and the merged flag", () => {
  const ps = removeWorktreePs("C:\\r\\it's");
  assert.match(ps, /\$wt='C:\\r\\it''s';/);
  assert.match(ps, /status --porcelain --untracked-files=all/);
  assert.match(ps, /rev-list --count HEAD --not --remotes/);
  assert.match(ps, /OCTO_RM kept dirty=\$d ahead=\$a/);
  for (const w of ["OCTO_RM removed", "OCTO_RM kept unreadable", "OCTO_RM kept stuck", "OCTO_RM kept submodules"]) assert.ok(ps.includes(w), w);
  assert.match(ps, /Join-Path \$wt '\.git'\) -PathType Leaf/);
  assert.match(ps, /submodule status/);
  assert.doesNotMatch(ps, /OCTO_RM safe/);
  const merged = removeWorktreePs("C:\\r\\x", { merged: true });
  assert.doesNotMatch(merged, /--remotes/);
  assert.match(merged, /\$a='0';/);
  const check = removeWorktreePs("C:\\r\\x", { check: true });
  assert.match(check, /'OCTO_RM safe'\)?$/);
  assert.doesNotMatch(check, /worktree remove|Remove-Item/);
});

test("the note says why, singular and plural right", () => {
  assert.equal(keptReason("feat-x", { removed: false, dirty: 2, ahead: 1 }), "kept feat-x on disk, 2 uncommitted files and 1 commit not on origin");
  assert.equal(keptReason("feat-x", { removed: false, dirty: 1, ahead: 0 }), "kept feat-x on disk, 1 uncommitted file");
  assert.equal(keptReason("feat-x", { removed: false, dirty: 0, ahead: 3 }), "kept feat-x on disk, 3 commits not on origin");
  assert.match(keptReason("feat-x", { removed: false, dirty: 0, ahead: 0, problem: "unreadable" }), /git couldn't check it/);
});

test("Remove on a repo takes its open worktrees first; a worktree goes alone", () => {
  const p = (id, parentId) => ({ id, name: id, cwd: `/r/${id}`, ...(parentId ? { worktree: { repoRoot: "/r", parentId } } : {}) });
  const open = [p("fe"), p("w1", "fe"), p("be"), p("w2", "fe"), p("w3", "be")];
  assert.deepEqual(removeGroup(open, "fe"), ["w1", "w2", "fe"]);
  assert.deepEqual(removeGroup(open, "be"), ["w3", "be"]);
  assert.deepEqual(removeGroup(open, "w1"), ["w1"]);
  assert.deepEqual(removeGroup(open, "nope"), []);
});

/** sweepSteps with fakes: `checks` is what each run answers in turn; the log
 *  records run(check) and stop(removing) calls in order. */
function steps(checks, heldAt = () => false) {
  const log = [];
  let asked = 0;
  const p = sweepSteps({
    run: async (check) => { log.push(check ? "check" : "delete"); return checks.shift(); },
    stop: async (removing) => { log.push(removing ? "stop all" : "stop kept"); },
    held: () => heldAt(asked++),
  });
  return p.then((r) => ({ r, log }));
}

test("sweepSteps: a folder already gone still stops what served from it", async () => {
  const { r, log } = await steps([{ removed: true }]);
  assert.deepEqual(r, { removed: true });
  assert.deepEqual(log, ["check", "stop all"]);
});

test("sweepSteps: kept gets the kept-worktree stop and no delete", async () => {
  const { r, log } = await steps([{ removed: false, dirty: 1, ahead: 0 }]);
  assert.deepEqual(r, { removed: false, dirty: 1, ahead: 0 });
  assert.deepEqual(log, ["check", "stop kept"]);
});

test("sweepSteps: safe stops everything first, then deletes", async () => {
  const { r, log } = await steps([{ removed: false, safe: true }, { removed: true }]);
  assert.deepEqual(r, { removed: true });
  assert.deepEqual(log, ["check", "stop all", "delete"]);
});

test("sweepSteps: held before the stop keeps it and stops nothing", async () => {
  const { r, log } = await steps([{ removed: false, safe: true }], () => true);
  assert.deepEqual(r, { removed: false, held: true });
  assert.deepEqual(log, ["check"]);
});

test("sweepSteps: held once the stop is done keeps it, no delete run", async () => {
  const { r, log } = await steps([{ removed: false, safe: true }], (n) => n >= 1);
  assert.deepEqual(r, { removed: false, held: true });
  assert.deepEqual(log, ["check", "stop all"]);
});

test("sweepSteps: a failing stop doesn't stop the sweep", async () => {
  const r = await sweepSteps({
    run: async (check) => (check ? { removed: false, safe: true } : { removed: true }),
    stop: async () => { throw new Error("boom"); },
    held: () => false,
  });
  assert.deepEqual(r, { removed: true });
});
