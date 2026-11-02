// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NO_FILTER,
  ago,
  aliasesByOwner,
  dirName,
  filterMemories,
  foldCopies,
  groupByProject,
  memoryBlurb,
  memoryTitle,
  projectOptions,
  shortPath,
  stripFrontmatter,
  typeLabel,
} from "../../src/settings/memoryFiles.ts";

let n = 0;
function file(over) {
  n++;
  return {
    root: 0,
    slug: "-u-repo",
    projectPath: "/u/repo",
    projectExact: true,
    path: `/c/projects/-u-repo/memory/f${n}.md`,
    fileName: `f${n}.md`,
    isIndex: false,
    name: `name-${n}`,
    description: null,
    type: null,
    indexTitle: null,
    indexHook: null,
    inIndex: false,
    indexOrder: null,
    size: 10,
    modified: 0,
    key: `k${n}`,
    ...over,
  };
}

function scanOf(files, extra = {}) {
  return {
    home: "/u",
    accounts: [
      { configDir: "/u/.claude", name: "Default", error: null, autoMemoryOff: false, roots: [0] },
      { configDir: "/u/.claude-a", name: "work", error: null, autoMemoryOff: false, roots: [1] },
    ],
    roots: [
      { dir: "/c/projects", custom: false, accounts: [0], memoryDirs: 2 },
      { dir: "/w/projects", custom: false, accounts: [1], memoryDirs: 1 },
    ],
    files,
    aliases: [],
    ...extra,
  };
}

test("rows read like Claude sees them: index title, then name, then file name", () => {
  assert.equal(memoryTitle(file({ indexTitle: "Disk discipline", name: "feedback-disk" })), "Disk discipline");
  assert.equal(memoryTitle(file({ name: "feedback-disk" })), "feedback-disk");
  assert.equal(memoryTitle(file({ name: null, fileName: "notes.md" })), "notes");
  assert.equal(memoryBlurb(file({ description: "the why", indexHook: "hook" })), "the why");
  assert.equal(memoryBlurb(file({ indexHook: "hook" })), "hook");
  assert.equal(typeLabel("feedback"), "Feedback");
  assert.equal(typeLabel(null), "No type");
});

test("identical files fold under the shortest project path, and index files drop out", () => {
  const a = file({ key: "same", projectPath: "/u/repo/.wt/feature", slug: "-u-repo--wt-feature" });
  const b = file({ key: "same", projectPath: "/u/repo" });
  const idx = file({ isIndex: true, fileName: "MEMORY.md" });
  const items = foldCopies([a, b, idx, file({})]);
  assert.equal(items.length, 2);
  const folded = items.find((i) => i.file.key === "same");
  assert.equal(folded.file, b);
  assert.deepEqual(folded.copies, [a]);
});

test("filters: account, project (any copy), type, and every search word", () => {
  const work = file({ root: 1, slug: "-w-app", projectPath: "/w/app", description: "Deploy from the dev branch", type: "project" });
  const fb = file({ indexTitle: "Ask before merging", type: "feedback" });
  const copyA = file({ key: "c", type: "user", description: "Prefers short replies" });
  const copyB = file({ key: "c", type: "user", slug: "-u-other", projectPath: "/u/other/deeper" });
  const untyped = file({ name: "loose" });
  const scan = scanOf([work, fb, copyA, copyB, untyped]);
  const items = foldCopies(scan.files);
  const pick = (f) => filterMemories(scan, items, { ...NO_FILTER, ...f }).map((i) => i.file);

  assert.equal(pick({}).length, 4);
  assert.deepEqual(pick({ account: "/u/.claude-a" }), [work]);
  assert.deepEqual(pick({ type: "feedback" }), [fb]);
  assert.deepEqual(pick({ type: "none" }), [untyped]);
  // The project filter finds a memory through its copy in that project.
  assert.deepEqual(pick({ project: "0:-u-other" }), [copyA]);
  // Words can come in any order and from title or description; all must match.
  assert.deepEqual(pick({ query: "branch DEV" }), [work]);
  assert.deepEqual(pick({ query: "merging" }), [fb]);
  assert.deepEqual(pick({ query: "merging dev" }), []);
});

test("groups follow MEMORY.md's order, then unlisted ones newest first", () => {
  const idx = file({ isIndex: true, fileName: "MEMORY.md" });
  const second = file({ indexOrder: 1, inIndex: true });
  const first = file({ indexOrder: 0, inIndex: true });
  const old = file({ modified: 1 });
  const fresh = file({ modified: 5 });
  const other = file({ slug: "-u-a", projectPath: "/u/a" });
  const scan = scanOf([idx, second, first, old, fresh, other]);
  const groups = groupByProject(scan, foldCopies(scan.files));
  assert.deepEqual(groups.map((g) => g.path), ["/u/a", "/u/repo"]);
  const repo = groups[1];
  assert.equal(repo.index, idx);
  assert.deepEqual(repo.items.map((i) => i.file), [first, second, fresh, old]);
  assert.equal(groups[0].index, null);
});

test("project options count copies too, and aliases hang off their owner", () => {
  const items = foldCopies([file({ key: "x" }), file({ key: "x", slug: "-u-b", projectPath: "/u/b" }), file({})]);
  assert.deepEqual(projectOptions(items), [
    { id: "0:-u-b", path: "/u/b", count: 1 },
    { id: "0:-u-repo", path: "/u/repo", count: 2 },
  ]);
  const scan = scanOf([], {
    aliases: [
      { root: 0, slug: "-u-repo--wt-a", projectPath: "/u/repo/.wt/a", projectExact: false, ownerSlug: "-u-repo" },
      { root: 0, slug: "-u-repo--wt-b", projectPath: "/u/repo/.wt/b", projectExact: false, ownerSlug: "-u-repo" },
    ],
  });
  assert.equal(aliasesByOwner(scan).get("0:-u-repo").length, 2);
});

test("paths and ages read short", () => {
  assert.equal(shortPath("/Users/d/.claude-shared/projects", "/Users/d"), "~/.claude-shared/projects");
  assert.equal(shortPath("/Users/dana/x", "/Users/d"), "/Users/dana/x");
  assert.equal(shortPath("C:\\Users\\d\\x", "C:\\Users\\d"), "~\\x");
  assert.equal(dirName("/a/b/memory/x.md"), "/a/b/memory");
  const now = 1_000_000_000_000;
  assert.equal(ago(now - 10_000, now), "just now");
  assert.equal(ago(now - 5 * 60_000, now), "5 min ago");
  assert.equal(ago(now - 3 * 86_400_000, now), "3 d ago");
  assert.equal(ago(now - 40 * 86_400_000, now), "6 wk ago");
  assert.equal(ago(null, now), "");
});

test("the body shows without its frontmatter", () => {
  assert.equal(stripFrontmatter("---\nname: x\nmetadata:\n  type: user\n---\n\nThe body.\n"), "The body.\n");
  assert.equal(stripFrontmatter("\uFEFF---\r\nname: x\r\n---\r\nBody"), "Body");
  assert.equal(stripFrontmatter("No frontmatter\n---\n"), "No frontmatter\n---\n");
});
