import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeBlocks, projectDigests, buildUpdate, modesFingerprint, handoffMessage, fmtAge } from "../../src/orchestrator/digest.ts";

let n = 0;
const cmd = (command, outputText) => ({ id: `b${n++}`, kind: "command", command, outputText, status: "success", exitCode: 0, startedAt: 1 });
const tool = (toolName, toolInput) => ({ id: `b${n++}`, kind: "agentTool", toolName, toolInput, status: "done", startedAt: 1 });
const say = (role, text, startedAt = 1) => ({ id: `b${n++}`, kind: "agentText", role, text, startedAt });
const say2 = (i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
const dt = (id, name, { cwd = `/p/${id}`, touched = false, agentBusy = false, blocks = [] } = {}) => ({
  id, name, snap: { cwd, touched, agentBusy, busy: false, blocks }, review: { active: false },
});

test("tool calls stay out of a digest and a brief shows by its first line", () => {
  const out = summarizeBlocks([cmd("ls", "a\nb"), tool("Bash", "grep x"), say("user", "# Task\nDo it"), say("assistant", "done")]);
  assert.match(out, /^\$ ls  \[success\]\na\nb/); assert.doesNotMatch(out, /grep x/); assert.match(out, /brief: Task/);
});
test("a report older than the last dispatch is STALE", () => {
  const [d] = projectDigests([dt("1", "fe", { agentBusy: true, touched: true, blocks: [say("assistant", "old", 10), say("user", "new", 20)] })], "1", { now: 30_000 });
  assert.match(d.text, /STALE — agent is RUNNING a newer task/);
});
test("two tabs on one folder give one section that names both", () => {
  const ds = projectDigests([dt("1", "a", { cwd: "/x", touched: true }), dt("2", "b", { cwd: "/X", touched: true })], "1");
  assert.equal(ds.length, 1); assert.match(ds[0].text, /2 tabs are open on this one folder \(a, b\)/);
});
test("only the active tab and touched tabs are digested; each digest is capped at 3500", () => {
  assert.deepEqual(projectDigests([dt("1", "a", { touched: false }), dt("2", "b", { touched: false })], "2").map((d) => d.name), ["b"]);
  assert.ok(projectDigests([dt("1", "a", { touched: true, blocks: [say("assistant", "x".repeat(9000))] })], "1")[0].text.length <= 3500 + 20);
});
test("a usage-limit pause names the resume time the caller formats", () => {
  const tab = dt("1", "a", { touched: true });
  tab.snap.agentHalt = { kind: "limit", until: 5 };
  assert.match(projectDigests([tab], "1", { fmtResume: (u) => `T${u}` })[0].text, /resumes it at T5/);
});
test("an age counts from the clock it is given", () => assert.equal(fmtAge(0, 90_000), "2m ago"));
test("an update names unchanged projects and lists opened and closed ones", () => {
  const s = buildUpdate({ digests: [{ name: "a", text: "A" }, { name: "b", text: "B2" }], names: ["a", "b"], sent: { a: "A", b: "B" }, sentProjects: ["a", "c"], memory: "", accounts: null });
  assert.match(s, /Opened: b\. Closed: c\./); assert.match(s, /Unchanged since last time: a/);
});
test("the modes fingerprint moves with every mode", () => {
  const m = { autonomy: "confirm", liveWatch: false, readonly: false, worktrees: true, review: false, tiers: false, preference: "balanced", guideStamp: "g" };
  for (const k of Object.keys(m)) assert.notEqual(modesFingerprint(m), modesFingerprint({ ...m, [k]: typeof m[k] === "boolean" ? !m[k] : m[k] + "!" }));
});
test("a hand-off carries the last 8 messages, 4 journal lines per worktree and the newest message", () => {
  const msg = handoffMessage(Array.from({ length: 12 }, (_, i) => say2(i)), [{ name: "wt", entries: Array.from({ length: 6 }, (_, i) => ({ kind: "prompt", text: `p${i}` })) }]);
  assert.match(msg.content, /p5/); assert.doesNotMatch(msg.content, /p1\b/); assert.match(msg.content, /## The user's newest message\nm11/);
});
