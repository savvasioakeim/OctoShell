import test from "node:test";
import assert from "node:assert/strict";
import { afterCommand, carryOver, compacted, fullContext, goesOn, isLost, signInAdvice, started, updateContext } from "../../src/ai/conversation.ts";

const msg = (content, role = "user") => ({ role, content });
const project = (id, news = "") => ({ id, key: `## ${id} ${news}`, text: `## ${id} ${news}` });
const context = (o = {}) => ({ rules: "RULES", names: "a, b", active: "a", projects: [project("a"), project("b")], ...o });
const got = (o = {}) => ({ reply: "ok", sessionId: "s1", contextTokens: 9000, cacheSecs: 3600, ...o });
const begin = (o = {}, c = context()) => started(null, got(o), { as: "x", context: c, system: fullContext(c, ""), memories: ["m1"], since: 0, count: 2 });
const chat = [msg("hi"), msg("ok", "assistant"), msg("next")];
const now = { as: "x", rules: "RULES", messages: chat, now: 1000 };

test("a conversation goes on while its cache lasts", () => {
  const c = begin();
  assert.equal(goesOn(c, now), true);
  assert.equal(goesOn(undefined, now), false);
  assert.equal(goesOn(c, { ...now, now: 58 * 60_000 }), true);
  assert.equal(goesOn(c, { ...now, now: 59 * 60_000 }), false);
  assert.equal(goesOn(begin({ cacheSecs: 300 }), { ...now, now: 5 * 60_000 }), false);
});

test("another account, other rules or another chat start over", () => {
  const c = begin();
  assert.equal(goesOn(c, { ...now, as: "y" }), false);
  assert.equal(goesOn(c, { ...now, rules: "OTHER" }), false);
  assert.equal(goesOn(c, { ...now, messages: [msg("hi"), msg("other", "assistant"), msg("next")] }), false);
  assert.equal(goesOn(c, { ...now, messages: [msg("next")] }), false);
});

test("nothing to go on with after a full, or a stateless, reply", () => {
  assert.equal(begin({ contextTokens: 130_000 }), null);
  assert.equal(begin({ sessionId: null }), null);
  assert.equal(begin({ cacheSecs: undefined }), null);
});

test("only what changed is sent again", () => {
  const c = begin();
  const same = updateContext(c, context(), "");
  assert.ok(same.includes("No project has changed.") && !same.includes("RULES") && !same.includes("Available projects"));
  const next = context({ projects: [project("a"), project("b", "done"), project("c")], names: "a, b, c" });
  const update = updateContext(c, next, "MEMORY");
  assert.ok(!update.includes("## a") && update.includes("## b done") && update.includes("## c") && update.includes("MEMORY"));
  assert.ok(update.includes("Available projects: a, b, c."));
  assert.ok(updateContext(c, context({ active: "b" }), "").includes("looking at: b"));
  const after = started(c, got(), { as: "x", context: next, system: update, memories: ["m2"], since: 0, count: 4 });
  assert.ok(updateContext(after, next, "").includes("No project has changed."));
  assert.deepEqual([...after.memories], ["m1", "m2"]);
});

test("a project's age alone is no news", () => {
  const aged = (age) => context({ projects: [{ id: "a", key: "## a <age>", text: `## a ${age}` }] });
  assert.ok(updateContext(begin({}, aged("1m")), aged("5m"), "").includes("No project has changed."));
});

test("a project the cap cut off is sent the next time", () => {
  const big = { id: "a", key: "x".repeat(89_900), text: "x".repeat(89_900) };
  const c = begin({}, context({ projects: [big, project("b", "y".repeat(500))] }));
  assert.deepEqual([...c.sent.keys()], ["a"]);
});

test("a long chat keeps its first message and its last ones", () => {
  const long = [msg("goal"), ...Array.from({ length: 30 }, (_, i) => msg(`${i} ${"x".repeat(4000)}`)), msg("newest")];
  const kept = carryOver(long);
  assert.ok(kept.length < long.length && kept[0].content === "goal" && kept.at(-1).content === "newest");
  assert.ok(kept.reduce((n, m) => n + m.content.length, 0) <= 60_100);
  assert.ok(fullContext(context(), "", long.length - kept.length).includes("earlier messages are left out"));
  assert.equal(carryOver(chat), chat);
  assert.deepEqual(carryOver([msg("goal"), msg("y".repeat(70_000))]).length, 2);
  assert.deepEqual(carryOver([msg("goal"), msg("a"), msg("y".repeat(70_000))]).map((m) => m.content.length), [4, 70_000]);
});

test("a lost conversation is told from other errors", () => {
  assert.ok(isLost("claude CLI exited with 1: No conversation found with session ID: x"));
  assert.ok(!isLost("You've hit your session limit"));
});

test("after /compact it is told everything again, in the same conversation", () => {
  const c = compacted(begin(), "s2", 1000);
  assert.ok(c.retell && c.id === "s2" && !c.sent.size && c.count === 2);
  assert.ok(goesOn(c, now));
  assert.equal(started(c, got(), { as: "x", context: context(), system: "", memories: [], since: 0, count: 4 }).retell, undefined);
});

test("a command of your own goes on, unless the chat had more to tell", () => {
  const c = begin();
  const after = afterCommand(c, got({ reply: "done" }), [...chat.slice(0, 2), { ...msg("/usage"), aside: true }, msg("/docs")], 0);
  assert.deepEqual([after.count, after.last], [5, "done"]);
  assert.equal(afterCommand(c, got(), [...chat.slice(0, 2), msg("QA passed", "assistant"), msg("/docs")], 0), null);
  assert.equal(afterCommand(compacted(c, "s1", 0), got(), [...chat.slice(0, 2), msg("/docs")], 0), null);
});

test("only an answer without an account says how to sign in", () => {
  const out = "claude CLI exited with exit code: 1: Not logged in · Please run /login";
  assert.match(signInAdvice(out, "claude"), /Send `\/login` here/);
  assert.doesNotMatch(signInAdvice("authentication required", "acp-codex"), /\/login/);
  assert.equal(signInAdvice("You've hit your session limit", "claude"), "");
});
