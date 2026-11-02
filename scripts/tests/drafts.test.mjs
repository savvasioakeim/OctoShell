// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as d from "../../src/util/drafts.ts";

/** A store that records every write, standing in for localStorage. */
class FakeBackend {
  constructor(stored = {}) { this.stored = new Map(Object.entries(stored)); this.writes = []; }
  load() { return new Map(this.stored); }
  write(k, json) { this.writes.push([k, json]); json === null ? this.stored.delete(k) : this.stored.set(k, json); }
}

const A = d.DRAFT.agent("t1"), B = d.DRAFT.agent("t2");
let b;
beforeEach(() => { b = new FakeBackend({ [A]: '"hello"' }); d.initDrafts(b); });

test("typing stays in memory", () => {
  d.keepDraft(B, "a"); d.keepDraft(B, "ab");
  assert.equal(b.writes.length, 0); assert.equal(d.readDraft(B), "ab");
});
test("a stored draft reads back", () => assert.equal(d.readDraft(A), "hello"));
test("an unknown draft reads as empty", () => assert.equal(d.readDraft("octoshell.draft.agent.none"), ""));
test("saveDraft writes once, and again only after a change", async () => {
  d.keepDraft(B, "x"); await d.saveDraft(B); await d.saveDraft(B);
  assert.deepEqual(b.writes, [[B, '"x"']]);
  d.keepDraft(B, "xy"); await d.saveDraft(B);
  assert.deepEqual(b.writes, [[B, '"x"'], [B, '"xy"']]);
});
test("flushAll writes only what changed", async () => {
  d.keepDraft(A, "hello"); d.keepDraft(B, "y");
  assert.equal(await d.flushAll(), 1); assert.deepEqual(b.writes, [[B, '"y"']]);
});
test("an emptied draft is removed on flush", async () => {
  d.keepDraft(A, ""); await d.flushAll(); assert.deepEqual(b.writes, [[A, null]]);
});
test("dropDraft removes at once", () => {
  d.dropDraft(A); assert.deepEqual(b.writes, [[A, null]]); assert.equal(d.readDraft(A), "");
});
test("dropDraft of a draft only in memory writes nothing", () => {
  d.keepDraft(B, "x"); d.dropDraft(B); assert.equal(b.writes.length, 0); assert.equal(d.readDraft(B), "");
});
test("session drafts are never written", async () => {
  d.keepDraft("q.1.0", "other", "session");
  assert.equal(await d.saveDraft("q.1.0"), undefined);
  assert.equal(await d.flushAll(), 0); assert.equal(d.readDraft("q.1.0"), "other");
});
test("dropDrafts clears a prefix, stored or only in memory", () => {
  d.keepDraft("q.1.0", "x", "session"); d.dropDrafts("q.1."); d.dropDrafts("octoshell.draft.agent.");
  assert.equal(d.readDraft("q.1.0"), ""); assert.equal(d.readDraft(A), ""); assert.deepEqual(b.writes, [[A, null]]);
});
test("a draft that looks like a secret stays in memory and never reaches disk", async () => {
  d.keepDraft(B, "deploy with\nAPI_KEY=abc npm run dev");
  assert.equal(await d.flushAll(), 0); assert.equal(b.writes.length, 0);
  assert.equal(d.readDraft(B), "deploy with\nAPI_KEY=abc npm run dev");
});
test("a stored draft that turns secret is removed from disk, and kept in memory", async () => {
  d.keepDraft(A, "hello TOKEN=xyz"); await d.saveDraft(A);
  assert.deepEqual(b.writes, [[A, null]]); assert.equal(d.readDraft(A), "hello TOKEN=xyz");
});
test("typing never runs the secret check; closing the field runs it once", async () => {
  let checks = 0;
  d.initDrafts(b, () => { checks++; return null; });
  for (let i = 1; i <= 50; i++) d.keepDraft(B, "x".repeat(i));
  assert.equal(checks, 0);
  await d.saveDraft(B);
  assert.equal(checks, 1); assert.deepEqual(b.writes, [[B, JSON.stringify("x".repeat(50))]]);
});
test("flushAll checks each changed draft at write time", async () => {
  let checks = 0;
  d.initDrafts(b, (t) => { checks++; return t.includes("TOKEN=") ? "env" : null; });
  d.keepDraft(B, "TOKEN=x"); d.keepDraft(B, "plain");
  assert.equal(checks, 0);
  assert.equal(await d.flushAll(), 1); assert.deepEqual(b.writes, [[B, '"plain"']]);
});
test("a failed write stays pending and is retried at the next close", async () => {
  let fail = true;
  const w = b.write.bind(b);
  b.write = (k, json) => (fail ? false : w(k, json));
  d.keepDraft(B, "keep me"); await d.saveDraft(B);
  assert.equal(b.stored.has(B), false);
  fail = false; await d.saveDraft(B);
  assert.equal(b.stored.get(B), '"keep me"');
});
test("a write that throws or rejects is not counted, and flushAll retries it", async () => {
  b.write = () => { throw new Error("quota"); };
  d.keepDraft(B, "one"); assert.equal(await d.flushAll(), 0);
  b.write = () => Promise.reject(new Error("io"));
  assert.equal(await d.flushAll(), 0);
  b.write = FakeBackend.prototype.write.bind(b);
  assert.equal(await d.flushAll(), 1); assert.equal(b.stored.get(B), '"one"');
  assert.equal(await d.flushAll(), 0);
});
test("a failed delete on drop is retried at the next flush", async () => {
  b.write = () => false;
  d.dropDraft(A); assert.equal(d.readDraft(A), "");
  b.write = FakeBackend.prototype.write.bind(b);
  assert.equal(await d.flushAll(), 1); assert.equal(b.stored.has(A), false);
});
test("a before-flush hook stages; an unchanged value is not rewritten", async () => {
  const off = d.onBeforeFlush(() => d.stage(d.DRAFT.place, { activeId: "t1" }));
  assert.equal(await d.flushAll(), 1); assert.equal(await d.flushAll(), 0);
  assert.deepEqual(d.readStored(d.DRAFT.place, null), { activeId: "t1" });
  off();
});
test("readStored falls back when nothing is stored", () => assert.equal(d.readStored(d.DRAFT.place, 7), 7));
test("flushAll waits for async writes", async () => {
  let done = false;
  b.write = () => new Promise((r) => setTimeout(() => { done = true; r(); }, 5));
  d.keepDraft(B, "z"); await d.flushAll(); assert.equal(done, true);
});
test("a tab's drafts are its agent box, review reply and sidebar task", () =>
  assert.deepEqual(d.tabDraftKeys("t9"), [d.DRAFT.agent("t9"), d.DRAFT.review("t9"), d.DRAFT.dispatch("t9")]));
test("sentFromBox: the box's text, alone or with attachments", () => {
  assert.equal(d.sentFromBox("fix it", "fix it"), true);
  assert.equal(d.sentFromBox("fix it", 'fix it "/tmp/a b.png"'), true);
  assert.equal(d.sentFromBox("a", "add tests"), false);
  assert.equal(d.sentFromBox("fix it", "/compact"), false);
  assert.equal(d.sentFromBox("", "anything"), false);
});
test("the sidebar menu's task is per project or per group", () => {
  assert.equal(d.menuTaskKey("project", "p1"), d.DRAFT.dispatch("p1"));
  assert.equal(d.menuTaskKey("group", "g1"), d.DRAFT.group("g1"));
  assert.equal(d.menuTaskKey("blank", undefined).startsWith("octoshell.draft."), false);
});
test("a question's Other text and the moderator note never reach disk, and clear by prefix", async () => {
  d.keepDraft(d.DRAFT.question("r1", 0), "use sqlite", "session");
  d.keepDraft(d.DRAFT.question("r2", 0), "other question", "session");
  d.keepDraft(d.DRAFT.note(2), "focus on cost", "session");
  assert.equal(await d.flushAll(), 0); assert.equal(b.writes.length, 0);
  d.dropDrafts(d.DRAFT.questionPrefix("r1")); d.dropDrafts(d.DRAFT.notePrefix);
  assert.equal(d.readDraft(d.DRAFT.question("r1", 0)), "");
  assert.equal(d.readDraft(d.DRAFT.question("r2", 0)), "other question");
  assert.equal(d.readDraft(d.DRAFT.note(2)), "");
});
test("session keys sit outside the stored prefix, so a load never picks them up", () => {
  for (const k of [d.DRAFT.question("r", 0), d.DRAFT.note(1)]) assert.equal(k.startsWith("octoshell.draft."), false);
});
test("removing a tab drops its stored review reply and sidebar task", () => {
  const R = d.DRAFT.review("t9"), D = d.DRAFT.dispatch("t9");
  const fb = new FakeBackend({ [R]: '"looks off"', [D]: '"add tests"' }); d.initDrafts(fb);
  d.tabDraftKeys("t9").forEach((k) => d.dropDraft(k));
  assert.deepEqual(fb.writes, [[R, null], [D, null]]); assert.equal(d.readDraft(R), "");
});
