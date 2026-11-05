// The "never stuck" promise: what OctoShell does when an agent stops on an account
// limit. Each test runs the real ShellController, settingsStore, usageStore,
// rankAccounts, limits and agent parser (see fixtures/shellHarness.mjs). The CLI's
// output goes in as its own stream lines, and the asserts read what was launched.
// The row names match the table in limit-moves-2026-11-05.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { H, MIN, NOW, advance, nowSec, openTab, reading, reset, settingsStore, settle, taskJournal, world } from "./fixtures/shellHarness.mjs";

const { SessionRegistry } = await import("../../src/orchestrator/sessionRegistry.ts");

const TASK = "do the task";
const free = (hours = 24, used = 10) => reading(null, [used, NOW + hours * H]);
const full5h = (hours = 3) => reading([100, NOW + hours * H], [40, NOW + 96 * H]);
const fullWeek = (hours = 72) => reading([10, NOW + 2 * H], [100, NOW + hours * H]);

/** Both accounts read as having room, so only the words or the rejection can
 *  decide: a wording the code missed would end as an ordinary failed turn. */
const readingsNoHelp = (provider) => [
  { name: "a", provider, usage: free() },
  { name: "b", provider, usage: free() },
];

/** Accounts a (the tab's, full) and b (free). */
const twoAccounts = (provider) => [
  { name: "a", provider, usage: full5h() },
  { name: "b", provider, usage: free() },
];

const isHandoff = (prompt) => /another agent started this task/.test(prompt);

/** One orchestrated task on a tab, already launched. */
async function dispatched(opts = {}) {
  const t = await openTab({ account: "a", ...opts });
  await t.run(TASK, { orchestrated: true });
  return t;
}

/** The tab moved to `name`: a fresh session there with a hand-off brief. */
function assertMovedTo(t, name, sendCount = 2) {
  assert.equal(t.dir(), `/acct/${name}`);
  assert.equal(t.sends().length, sendCount, "one launch for the first turn, one per move");
  const send = t.lastSend();
  assert.ok(isHandoff(send.prompt), "the new session gets the hand-off");
  assert.ok(send.prompt.includes(TASK), "and the task");
  assert.equal(t.busy(), true);
  assert.equal(t.halt(), null);
  assert.equal(t.snap().agentOrchestrated, true, "still the orchestrator's task");
}

function assertWaiting(t, until) {
  assert.equal(t.sends().length, 1, "nothing new launched");
  assert.equal(t.busy(), false);
  assert.equal(t.halt()?.kind, "limit");
  assert.equal(t.halt()?.until, until);
}

// ---- Row 1 to 3: how the limit is worded ------------------------------------------

const CLAUDE_WORDS = [
  ["5-hour", "You've hit your session limit · resets 3pm (Europe/Athens)"],
  ["5-hour", "You've hit your limit · resets 3pm"],
  ["5-hour", "5-hour limit reached ∙ resets 3pm"],
  ["5-hour", "Session limit reached ∙ resets 3pm"],
  ["5-hour", "5-hour limit reached"],
  ["weekly", "You've hit your weekly limit · resets Nov 8, 9am"],
  ["weekly", "Weekly limit reached"],
  ["weekly", "Weekly limit reached ∙ resets Mon 9am"],
  ["weekly", "You've hit your Opus limit · resets Nov 8, 9am"],
  ["either", `Claude usage limit reached|${NOW + 3 * H}`],
];

for (const [window, words] of CLAUDE_WORDS) {
  for (const code of [1, 0]) {
    test(`row 1, Claude ${window} limit, exit ${code}: "${words.slice(0, 34)}" moves the task`, async () => {
      await reset({ accounts: readingsNoHelp() });
      const t = await dispatched();
      t.session("s1");
      t.synthetic(words);
      await t.done(code);
      assertMovedTo(t, "b");
      assert.equal(t.lastSend().resume, null);
      assert.equal(t.lastSend().configDir, "/acct/b");
    });
  }
}

test("row 1, Claude: the API's rate_limit_error in stderr moves the task", async () => {
  await reset({ accounts: readingsNoHelp() });
  const t = await dispatched();
  await t.done(1, 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your limit"}}');
  assertMovedTo(t, "b");
});

test("row 1, Claude: a rejected rate_limit_event on a silent turn moves the task, for the 5-hour and the weekly window", async () => {
  for (const window of ["five_hour", "seven_day", "seven_day_opus"]) {
    await reset({ accounts: readingsNoHelp() });
    const t = await dispatched();
    t.rateEvent("rejected", NOW + 2 * H, window);
    await t.done(0);
    assertMovedTo(t, "b");
  }
});

const CODEX_WORDS = [
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again in 3 days 1 hour.",
  "You've hit your usage limit. Try again in 2 hours 10 minutes.",
  'Internal error: {\n  "type": "usage_limit_reached",\n  "message": "try again later"\n}',
];

for (const words of CODEX_WORDS) {
  test(`row 2, Codex: "${words.slice(0, 34)}" as the session's error moves the task`, async () => {
    await reset({ accounts: readingsNoHelp("codex") });
    const t = await dispatched({ provider: "acp-codex" });
    await t.done(1, words);
    assertMovedTo(t, "b");
    assert.equal(t.lastSend().cmd, "acp_send");
  });
}

test("row 2, Codex: the limit as a short reply on a clean exit is checked against the reading, then moves", async () => {
  await reset({ accounts: twoAccounts("codex") });
  const t = await dispatched({ provider: "acp-codex" });
  t.say("You've hit your usage limit. Try again in 2 hours.");
  await t.done(0);
  assertMovedTo(t, "b");
});

test("row 3, the 5-hour window is the one waited for when it alone is full", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(3) }] });
  const t = await dispatched();
  t.synthetic("You've hit your session limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 3 * H);
});

test("row 3, the weekly window is the one waited for when it alone is full", async () => {
  await reset({ accounts: [{ name: "a", usage: fullWeek(72) }] });
  const t = await dispatched();
  t.synthetic("You've hit your weekly limit · resets Nov 8, 9am");
  await t.done(1);
  assertWaiting(t, NOW + 72 * H);
});

test("row 3, with both windows full it waits for the later one", async () => {
  await reset({ accounts: [{ name: "a", usage: reading([100, NOW + 3 * H], [100, NOW + 50 * H]) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 50 * H);
});

test("row 3, a reset time in the message is used before the reading", async () => {
  await reset({ accounts: [{ name: "a", usage: free() }] });
  const t = await openTab({ account: "a" });
  await t.run(TASK);
  t.synthetic(`Claude usage limit reached|${NOW + 2 * H}`);
  await t.done(1);
  assertWaiting(t, NOW + 2 * H);
});

// ---- Row 4: a limit in a resumed turn ------------------------------------------------

test("row 4, a limit on a --resume turn moves to a fresh session, and the old session id goes with the old account", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.session("s1");
  t.say("First part done.");
  await t.done(0);
  assert.equal(t.snap().agentSessionId, "s1");
  await t.run("second part", { orchestrated: true });
  assert.equal(t.lastSend().resume, "s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b");
  assert.equal(t.sends().length, 3);
  assert.equal(t.lastSend().resume, null);
  assert.equal(t.snap().agentSessionId, null);
  assert.ok(isHandoff(t.lastSend().prompt));
  assert.ok(t.lastSend().prompt.includes("second part"), "the turn that was cut off is the task handed on");
  assert.ok(t.lastSend().prompt.includes(TASK), "the journal says what came before");
});

test("row 4, a lost --resume session recovers once, and a limit in that retry still moves", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.session("s1");
  t.say("First part done.");
  await t.done(0);
  await t.run("second part", { orchestrated: true });
  await t.done(1, "No conversation found with session ID: s1");
  assert.equal(t.sends().length, 3, "replayed once as a fresh session");
  assert.equal(t.lastSend().resume, null);
  assert.equal(t.dir(), "/acct/a");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b");
  assert.equal(t.sends().length, 4);
  assert.ok(t.lastSend().prompt.includes("second part"));
});

// ---- Row 5: a stop the code has no words for -----------------------------------------

test("row 5, an unknown failure with a full reading moves", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.snap().agentLimitCheck, false);
  assertMovedTo(t, "b");
});

test("row 5, a turn that said nothing with a full reading moves", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  await t.done(0);
  assertMovedTo(t, "b");
});

test("row 5, an unknown failure with a reading that has room is an ordinary failed turn", async () => {
  await reset({ accounts: [{ name: "a", usage: free() }, { name: "b", usage: free() }] });
  const t = await dispatched();
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.halt(), null);
  assert.equal(t.sends().length, 1);
  assert.equal(t.snap().agentLastTurnFailed, true);
  assert.equal(t.snap().agentLimitCheck, false);
});

test("row 5, an unknown failure with a failed read is an ordinary failed turn, and the orchestrator's moveAccount is what is left", async () => {
  await reset({ accounts: [{ name: "a", usage: new Error("429") }, { name: "b", usage: free() }] });
  const t = await dispatched();
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.halt(), null);
  assert.equal(t.snap().agentLastTurnFailed, true);
});

test("row 5, ordinary ends are not read as limits and cost no usage read", async () => {
  await reset({ accounts: twoAccounts() });
  for (const reply of ["Done.", "Found a rate limit bug in the code. ".repeat(20), "The usage limit check in limits.ts is wrong. ".repeat(10)]) {
    const t = await dispatched();
    world.calls = [];
    t.say(reply);
    await t.done(0);
    assert.equal(t.halt(), null, reply.slice(0, 30));
    assert.equal(t.dir(), "/acct/a");
    assert.equal(world.calls.some((x) => x.cmd === "claude_usage" && x.args.configDir === "/acct/a"), false, "no read for an ordinary end");
    t.c.dispose({ save: false });
  }
});

test("row 5, a turn rejected once that went on to a long answer is not a limit", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.rateEvent("rejected", NOW + H);
  t.say("All done, the tests pass. ".repeat(20));
  await t.done(0);
  assert.equal(t.halt(), null);
  assert.equal(t.sends().length, 1);
});

test("row 5, a rejection with no reset time on it falls back to the reading", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.line({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
  await t.done(0);
  assertMovedTo(t, "b");
});

test("row 5, a message sent while the reading is awaited owns the tab, and the check is dropped", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  let answer;
  world.commands.claude_usage = () => new Promise((r) => (answer = r));
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.snap().agentLimitCheck, true);
  await t.run("actually do this instead");
  answer(full5h());
  await settle();
  assert.equal(t.halt(), null);
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.sends().length, 2);
});

// ---- Row 6: no other account ---------------------------------------------------------

test("row 6, no other account: waits for its own reset, then continues the same conversation", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(3) }] });
  const t = await dispatched();
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 3 * H);
  assert.match(t.notes().at(-1), /resumes this task at/);

  await advance(3 * H + 59);
  assert.equal(t.sends().length, 1, "not before a minute past the reset");
  world.commands.claude_usage = () => reading(null, [5, NOW + 170 * H]);
  await advance(2);
  assert.equal(t.sends().length, 2);
  assert.equal(t.lastSend().resume, "s1");
  assert.match(t.lastSend().prompt, /cut off by a usage limit/);
  assert.equal(t.snap().agentOrchestrated, true);
  assert.equal(t.halt(), null);
});

test("row 6, no other account and no reset time known: tries again after 30 minutes, on one timer", async () => {
  await reset({ accounts: [{ name: "a", usage: new Error("429") }] });
  const t = await dispatched();
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 30 * MIN);
  assert.match(t.notes().at(-1), /no reset time to go on/);
  await advance(31 * MIN + 1);
  assert.equal(t.sends().length, 2);
  assert.equal(t.lastSend().resume, "s1");
});

test("row 6, profiles on another vendor are not somewhere to go", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(3) }, { name: "x", provider: "codex", usage: free() }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 3 * H);
});

test("row 6, the default login with no profiles waits too", async () => {
  await reset({ accounts: [] });
  world.commands.claude_usage = () => full5h(3);
  const t = await openTab();
  await t.run(TASK, { orchestrated: true });
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 3 * H);
});

// ---- Row 7: every account at its limit ------------------------------------------------

test("row 7, every account full: waits for the first reset anywhere, then moves to that account", async () => {
  const usage = { a: full5h(5), b: full5h(2), c: fullWeek(40) };
  await reset({ accounts: [{ name: "a", usage: () => usage.a }, { name: "b", usage: () => usage.b }, { name: "c", usage: () => usage.c }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 2 * H);
  usage.b = reading([0, NOW + 7 * H], [40, NOW + 96 * H]);
  await advance(2 * H + MIN + 1);
  assertMovedTo(t, "b");
});

test("row 7, every account full and its own window resets first: continues the same conversation", async () => {
  const usage = { a: full5h(1), b: full5h(4) };
  await reset({ accounts: [{ name: "a", usage: () => usage.a }, { name: "b", usage: () => usage.b }] });
  const t = await dispatched();
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + H);
  usage.a = reading([0, NOW + 6 * H], [40, NOW + 96 * H]);
  await advance(H + MIN + 1);
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.sends().length, 2);
  assert.equal(t.lastSend().resume, "s1");
  assert.match(t.lastSend().prompt, /cut off by a usage limit/);
});

test("row 7, every account full with no reset time anywhere: one retry timer, and the accounts it ran out on count again after it", async () => {
  const usage = { a: new Error("429"), b: new Error("429") };
  const read = (n) => () => {
    if (usage[n] instanceof Error) throw usage[n];
    return usage[n];
  };
  await reset({ accounts: [{ name: "a", usage: read("a") }, { name: "b", usage: read("b") }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b", "an unread account is never excluded, so it is tried");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.sends().length, 2, "both tried: it waits");
  assert.equal(t.halt()?.until, nowSec() + 30 * MIN);
  usage.a = free();
  usage.b = free();
  await advance(31 * MIN + 1);
  assert.equal(t.sends().length, 3, "goes again after the wait");
  assert.equal(t.halt(), null);
});

test("row 7, woken with the readings still full: it tries once, stops again, and waits on one new timer", async () => {
  await reset({ accounts: [{ name: "a", usage: () => reading([100, nowSec() + 2 * H], null) }, { name: "b", usage: () => reading([100, nowSec() + 2 * H], null) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.sends().length, 1);
  await advance(2 * H + MIN + 1);
  assert.equal(t.sends().length, 2, "one attempt on waking");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.sends().length, 2);
  assert.equal(t.halt()?.kind, "limit");
  assert.ok(t.halt().until > nowSec());
});

// ---- Row 8: Smart dispatch off, or "move on limit" off ----------------------------------

for (const [name, dispatch] of [["Smart dispatch off", { enabled: false }], ["move on limit off", { moveOnLimit: false }]]) {
  test(`row 8, ${name}: an orchestrated task waits for its own reset and never changes account`, async () => {
    await reset({ accounts: twoAccounts(), dispatch });
    const t = await dispatched();
    t.session("s1");
    t.synthetic("You've hit your limit · resets 3pm");
    await t.done(1);
    assertWaiting(t, NOW + 3 * H);
    world.commands.claude_usage = () => free();
    await advance(3 * H + MIN + 1);
    assert.equal(t.dir(), "/acct/a");
    assert.equal(t.sends().length, 2);
    assert.equal(t.lastSend().resume, "s1");
  });

  test(`row 8, ${name}: a stop with no limit words isn't checked against the reading`, async () => {
    await reset({ accounts: twoAccounts(), dispatch });
    const t = await dispatched();
    world.calls = [];
    await t.done(1, "stream closed unexpectedly");
    assert.equal(t.halt(), null);
    assert.equal(world.calls.some((x) => x.cmd === "claude_usage"), false);
    assert.equal(t.snap().agentLastTurnFailed, true);
  });
}

// ---- Row 9: not marked "Auto may use", and caps -------------------------------------------

test('row 9, an account not marked "Auto may use" is skipped for the next one', async () => {
  await reset({ accounts: [{ name: "a", usage: full5h() }, { name: "off", autoAllowed: false, usage: free(1, 0) }, { name: "c", usage: free(100, 50) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertMovedTo(t, "c");
});

test('row 9, with only "Auto may use" accounts off it waits, and their resets don\'t wake it', async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(5) }, { name: "off", autoAllowed: false, usage: full5h(1) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 5 * H);
});

test("row 9, an account past its own cap or the global cap isn't moved to", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h() }, { name: "capped", maxUsedPercent: 50, usage: free(1, 60) }, { name: "c", usage: free(100, 70) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertMovedTo(t, "c");

  await reset({ accounts: [{ name: "a", usage: full5h(5) }, { name: "b", usage: free(50, 90) }], dispatch: { maxUsedPercent: 80 } });
  const u = await dispatched();
  u.synthetic("You've hit your limit · resets 3pm");
  await u.done(1);
  assert.equal(u.dir(), "/acct/a");
  assert.equal(u.halt()?.kind, "limit");
});

test("row 9, the best account by the score goes first, and a full one never", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h() }, { name: "long", usage: free(120, 20) }, { name: "soon", usage: free(24, 70) }, { name: "full", usage: reading(null, [100, NOW + H]) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertMovedTo(t, "soon");
});

// ---- Row 10: a tab the user opened ------------------------------------------------------

test("row 10, a tab the user drives waits for the reset, doesn't change account, and resumes", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await openTab({ account: "a" });
  await t.run(TASK);
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 3 * H);
  world.commands.claude_usage = () => free();
  await advance(3 * H + MIN + 1);
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.sends().length, 2);
  assert.equal(t.lastSend().resume, "s1");
  assert.equal(t.snap().agentOrchestrated, false, "it stays the user's turn");
});

test("row 10, a user tab with no reset time pauses with no timer and says what to do", async () => {
  await reset({ accounts: [{ name: "a", usage: new Error("429") }, { name: "b", usage: free() }] });
  const t = await openTab({ account: "a" });
  await t.run(TASK);
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, null);
  assert.match(t.notes().at(-1), /reset time unknown/);
  await advance(48 * H);
  assert.equal(t.sends().length, 1);
  assert.equal(t.halt()?.kind, "limit");
});

test("row 10, a user tab: switching the account resumes at once with the task, sending a message ends the pause", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await openTab({ account: "a" });
  await t.run(TASK);
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  t.c.setAgentConfigDir("/acct/b");
  await settle();
  assert.equal(t.sends().length, 2);
  assert.equal(t.lastSend().configDir, "/acct/b");
  assert.equal(t.lastSend().resume, null);
  assert.ok(t.lastSend().prompt.includes(TASK));
  assert.equal(t.halt(), null);
  await advance(4 * H);
  assert.equal(t.sends().length, 2, "the old reset's timer is gone");

  const u = await openTab({ account: "a" });
  await u.run(TASK);
  u.session("s2");
  u.synthetic("You've hit your limit · resets 3pm");
  await u.done(1);
  await u.run("something else");
  assert.equal(u.halt(), null);
  assert.equal(u.lastSend().resume, "s2");
  u.say("Fine.");
  await u.done(0);
  await advance(4 * H);
  assert.equal(u.sends().length, 2, "the pause's timer is gone");
});

test("row 10, a user tab: a stop with no limit words is an ordinary failure, no reading", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await openTab({ account: "a" });
  await t.run(TASK);
  world.calls = [];
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.halt(), null);
  assert.equal(world.calls.some((x) => x.cmd === "claude_usage"), false);
});

test("row 10, a message typed into an orchestrated turn doesn't lose the move", async () => {
  await reset({ accounts: twoAccounts() });
  world.commands.agent_steer = () => {
    throw new Error("no live session");
  };
  const t = await dispatched();
  await t.run("and also this");
  assert.equal(t.c.pendingUserPrompt, "and also this");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.sends().length, 2, "the typed message runs first, on the same account");
  assert.equal(t.dir(), "/acct/a");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b");
  assert.equal(t.sends().length, 3);
  assert.equal(t.snap().agentOrchestrated, true);
  assert.ok(isHandoff(t.lastSend().prompt));
});

// ---- Row 13: a limit arriving twice --------------------------------------------------------

test("row 13, two limit lines in one turn make one move", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h() }, { name: "b", usage: free() }, { name: "c", usage: free(100) }] });
  const t = await dispatched();
  t.rateEvent("rejected", NOW + 3 * H);
  t.synthetic("You've hit your limit · resets 3pm");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertMovedTo(t, "b");
});

test("row 13, the account it moved to is full too: it goes on to the next, and never back", async () => {
  await reset({ accounts: [{ name: "a", usage: free(24, 90) }, { name: "b", usage: free(24, 50) }, { name: "c", usage: free(24, 10) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/c");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b");
  assert.equal(t.sends().length, 3);
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.sends().length, 3, "tried all three: it waits instead of going round");
  assert.equal(t.halt()?.kind, "limit");
  // The hand-off carries the task, not a brief about a brief.
  assert.equal(t.c.lastAgentPrompt, TASK);
});

test("row 13, a finished turn forgets the accounts it ran out on", async () => {
  await reset({ accounts: [{ name: "a", usage: free(24, 90) }, { name: "b", usage: free(24, 10) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b");
  t.say("Finished.");
  await t.done(0);
  await t.run("next task", { orchestrated: true });
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/a", "the first account counts again");
});

test("row 13, a Codex session that dies after its turn ended reports a second end, and that doesn't lose the move in progress", async () => {
  await reset({ accounts: twoAccounts("codex") });
  const t = await dispatched({ provider: "acp-codex" });
  let answer;
  const pending = new Promise((r) => (answer = r));
  const old = world.commands.codex_usage;
  world.commands.codex_usage = async (a) => {
    await pending;
    return old(a);
  };
  t.say("You've hit your usage limit. Try again in 2 hours.");
  await t.done(0); // the turn ended; the check is reading the account
  await t.done(1, "adapter exited"); // the session's own end
  answer();
  await settle();
  assertMovedTo(t, "b");
});

test("row 13, a stray end on an idle tab paused on a limit doesn't replace the pause or its timer", async () => {
  await reset({ accounts: [{ name: "a", provider: "codex", usage: full5h(1) }] });
  const t = await dispatched({ provider: "acp-codex" });
  await t.done(1, "You've hit your usage limit. Try again in 1 hour.");
  const pause = t.halt();
  assert.equal(pause.until, NOW + H);
  await t.done(0);
  assert.deepEqual(t.halt(), pause);
  assert.equal(t.notes().length, 1, "no second pause note");
  await advance(H + MIN + 1);
  assert.equal(t.sends().length, 2);
  assert.equal(t.snap().agentOrchestrated, true, "it wakes as the orchestrator's task");
});

// ---- Row 14: the user stops it during a move ------------------------------------------------

/** A tab that stopped on a limit, with the move held on the usage read. */
async function moveInFlight() {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  let answer;
  const pending = new Promise((r) => (answer = r));
  const old = world.commands.claude_usage;
  world.commands.claude_usage = async (a) => {
    await pending;
    return old(a);
  };
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.halt()?.kind, "limit");
  assert.equal(t.sends().length, 1);
  return { t, release: async () => (answer(), settle()) };
}

test("row 14, Stop everything during the read: no move, no timer, nothing runs later", async () => {
  const { t, release } = await moveInFlight();
  t.c.clearHalt();
  await release();
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.halt(), null);
  await advance(48 * H);
  assert.equal(t.sends().length, 1);
});

test("row 14, closing the tab during the read: nothing launches", async () => {
  const { t, release } = await moveInFlight();
  t.c.dispose({ save: false });
  await release();
  await advance(48 * H);
  assert.equal(t.sends().length, 1);
});

test("row 14, a message sent during the read takes over, on the same account", async () => {
  const { t, release } = await moveInFlight();
  await t.run("do this instead");
  await release();
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.sends().length, 2);
  assert.ok(t.lastSend().prompt.endsWith("do this instead"));
  assert.equal(t.busy(), true);
});

test("row 14, the user's own account pick during the read wins, once", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h() }, { name: "b", usage: free() }, { name: "c", usage: free(200) }] });
  const t = await dispatched();
  let answer;
  const pending = new Promise((r) => (answer = r));
  const old = world.commands.claude_usage;
  world.commands.claude_usage = async (a) => {
    await pending;
    return old(a);
  };
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  t.c.setAgentConfigDir("/acct/c");
  await settle();
  answer();
  await settle();
  assert.equal(t.dir(), "/acct/c");
  assert.equal(t.sends().length, 2);
});

test("row 14, Stop on the moved turn ends it, and nothing moves it again", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.dir(), "/acct/b");
  t.c.stop();
  await settle();
  await t.done(1, "cancelled");
  assert.equal(t.busy(), false);
  assert.equal(t.halt(), null);
  assert.equal(t.sends().length, 2);
  assert.equal(t.dir(), "/acct/b");
  assert.equal(t.c.getSnapshot().agentLastTurnFailed, false);
  await advance(48 * H);
  assert.equal(t.sends().length, 2);
});

test("row 14, Stop on a turn that already printed its limit: stopped means nothing starts again", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  t.c.stop();
  await settle();
  await t.done(1, "cancelled");
  assert.equal(t.sends().length, 1, "no move");
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.halt(), null, "no pause that resumes itself");
  await advance(48 * H);
  assert.equal(t.sends().length, 1);
});

for (const [name, stop] of [
  ["Ctrl+C", (t) => t.c.interrupt()],
  ["Stop everything", (t) => SessionRegistry.prototype.stopAll.call({ engines: new Map(), host: { tabs: () => [{ controller: t.c }] } })],
  ["the orchestrator's cancel", (t) => t.c.cancelAgent()],
]) {
  test(`row 14, ${name} on a running turn with a full account: the end of the turn it caused isn't read as a limit`, async () => {
    await reset({ accounts: twoAccounts() });
    const t = await dispatched();
    t.c.setMode("agent");
    stop(t);
    await settle();
    assert.equal(t.cancels().length, 1);
    await t.done(1, "cancelled");
    assert.equal(t.sends().length, 1, "no move");
    assert.equal(t.dir(), "/acct/a");
    assert.equal(t.halt(), null);
    assert.equal(t.snap().agentLimitCheck, false);
    await advance(48 * H);
    assert.equal(t.sends().length, 1);
    await t.run("the next turn is its own");
    t.synthetic("You've hit your limit · resets 3pm");
    await t.done(1);
    assert.equal(t.halt()?.kind, "limit", "a real limit later still pauses");
  });
}

test("row 14, a cancel on an idle tab, which ends nothing, doesn't hide the next turn's limit", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await openTab({ account: "a" });
  t.c.cancelAgent();
  await settle();
  await t.run(TASK, { orchestrated: true });
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertMovedTo(t, "b");
});

test("row 14, Stop everything during the unknown-stop check: no pause and no move", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  let answer;
  world.commands.claude_usage = () => new Promise((r) => (answer = r));
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.snap().agentLimitCheck, true);
  t.c.clearHalt();
  answer(full5h());
  await settle();
  assert.equal(t.halt(), null);
  assert.equal(t.sends().length, 1);
  assert.equal(t.dir(), "/acct/a");
});

test("row 14, Stop while a wait is on the clock: Stop everything cancels the timer", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(1) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.ok(t.halt()?.until);
  t.c.clearHalt();
  await advance(48 * H);
  assert.equal(t.sends().length, 1);
});

test("row 14, a moved turn still waiting for a slot can be stopped: nothing launches", async () => {
  await reset({ accounts: twoAccounts() });
  const before = settingsStore.getSnapshot().system.agents;
  settingsStore.setSystem({ agents: { ...before, guard: "off", cap: 1, burst: 0 } });
  try {
    const other = await openTab({ account: "b" });
    await other.run("someone else's turn");
    const t = await openTab({ account: "a" });
    await t.run(TASK, { orchestrated: true });
    assert.equal(t.c.agentQueued, true);
    other.say("Done, a long enough reply to be an ordinary end of turn. ".repeat(8));
    await other.done(0);
    assert.equal(t.c.agentQueued, false);
    assert.equal(t.sends().length, 1);
    await other.run("takes the slot back");
    t.synthetic("You've hit your limit · resets 3pm");
    await t.done(1);
    assert.equal(t.dir(), "/acct/b");
    assert.equal(t.c.agentQueued, true, "the moved turn waits for the slot");
    t.c.stop();
    await settle();
    assert.equal(t.busy(), false);
    other.say("Done, a long enough reply to be an ordinary end of turn. ".repeat(8));
    await other.done(0);
    assert.equal(t.sends().length, 1, "never launched");
    assert.equal(t.halt(), null);
  } finally {
    settingsStore.setSystem({ agents: before });
  }
});

// ---- Row 15: Codex restarts, Claude resumes with a hand-off --------------------------------

test("row 15, a moved Codex agent: the old adapter goes first, and the new one starts on the new account with the hand-off", async () => {
  await reset({ accounts: twoAccounts("codex") });
  const t = await dispatched({ provider: "acp-codex" });
  await t.done(1, "You've hit your usage limit. Try again in 2 hours.");
  assert.equal(t.sends().length, 2);
  const names = world.calls.filter((x) => x.args?.id === t.id).map((x) => x.cmd).filter((c) => c === "acp_cancel" || c === "acp_send");
  assert.deepEqual(names.slice(-2), ["acp_cancel", "acp_send"]);
  assert.match(t.sends()[0].command, /\/acct\/a/);
  assert.match(t.lastSend().command, /\/acct\/b/);
  assert.doesNotMatch(t.lastSend().command, /\/acct\/a/);
  assert.ok(isHandoff(t.lastSend().prompt));
  assert.ok(t.lastSend().prompt.includes(TASK));
  assert.equal(t.snap().agentOrchestrated, true);
});

test("row 15, a moved Codex agent: the old session's end, arriving before the new one launched, doesn't end the new turn", async () => {
  await reset({ accounts: twoAccounts("codex") });
  const t = await dispatched({ provider: "acp-codex" });
  let release;
  const gate = new Promise((r) => (release = r));
  world.commands.codex_compact_settings = async () => {
    await gate;
    return null;
  };
  // The turn ends on a limit reply with its session alive. Moving cancels that
  // session (acp_cancel), and acp.rs reports its end with no session id on it.
  t.say("You've hit your usage limit. Try again in 2 hours.");
  await t.done(0);
  assert.equal(t.dir(), "/acct/b");
  assert.equal(t.busy(), true, "the moved turn has started");
  assert.equal(t.sends().length, 1, "and not launched yet");
  await t.done(0);
  assert.equal(t.busy(), true, "still working: that end was the old session's");
  release();
  await settle();
  assert.equal(t.sends().length, 2);
  assert.ok(isHandoff(t.lastSend().prompt));
  assert.equal(t.busy(), true);
  // From here an end is the new session's own.
  t.say("Finished the task, all of it, with the tests passing. ".repeat(8));
  await t.done(0);
  assert.equal(t.busy(), false);
  assert.equal(t.halt(), null);
});

test("row 15, changing a busy Codex tab's account still ends its turn when the old session reports it", async () => {
  await reset({ accounts: twoAccounts("codex") });
  const t = await dispatched({ provider: "acp-codex" });
  t.c.setAgentConfigDir("/acct/b");
  await settle();
  assert.equal(t.busy(), true);
  t.say("Stopped early, here is a long enough note about where it got to. ".repeat(6));
  await t.done(0);
  assert.equal(t.busy(), false, "not stuck working");
});

test("row 15, an idle Codex tab that changed account: the next turn's own failure to start still ends it", async () => {
  await reset({ accounts: twoAccounts("codex") });
  world.commands.acp_send = () => {
    throw new Error("spawn failed");
  };
  const t = await openTab({ provider: "acp-codex", account: "a" });
  t.c.setAgentConfigDir("/acct/b");
  await settle();
  await t.run(TASK);
  assert.equal(t.busy(), false, "not stuck working");
  assert.equal(t.snap().agentLastTurnFailed, true);
});

test("row 15, a moved Claude agent: a fresh session on the new account, the journal in the hand-off, model and effort kept", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await openTab({ account: "a" });
  await t.run(TASK, { orchestrated: true, model: "sonnet", effort: "high" });
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  const send = t.lastSend();
  assert.equal(send.cmd, "agent_send");
  assert.equal(send.configDir, "/acct/b");
  assert.equal(send.resume, null);
  assert.equal(send.model, "sonnet");
  assert.equal(send.effort, "high");
  assert.ok(isHandoff(send.prompt));
  assert.match(send.prompt, /Its task journal \(oldest first\):/);
  assert.match(send.prompt, /PROMPT from orchestrator/);
  assert.match(send.prompt, /GLOBAL RULES|WORK RULES/, "a new session gets its start-of-session rules");
});

test("row 15, Claude waiting out a reset: same conversation, told to continue, no hand-off", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(1) }] });
  const t = await dispatched();
  t.session("s1");
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  await advance(H + MIN + 1);
  assert.equal(t.lastSend().resume, "s1");
  assert.match(t.lastSend().prompt, /Continue the same task/);
  assert.equal(isHandoff(t.lastSend().prompt), false);
});

test("row 15, Codex waiting out a reset: its session died with the error, so the new one gets the hand-off, not a bare restart", async () => {
  await reset({ accounts: [{ name: "a", provider: "codex", usage: reading([100, NOW + H], [40, NOW + 96 * H]) }] });
  const t = await dispatched({ provider: "acp-codex" });
  await t.done(1, "You've hit your usage limit. Try again in 1 hour.");
  assert.equal(t.halt()?.kind, "limit");
  await advance(H + MIN + 1);
  assert.equal(t.sends().length, 2);
  assert.match(t.lastSend().command, /\/acct\/a/);
  assert.ok(t.lastSend().prompt.includes(TASK));
  assert.ok(isHandoff(t.lastSend().prompt), "a fresh Codex session must not start the task over blind");
});

test("row 15, a Codex tab's move never lands on a Claude account, nor a Claude tab's on Codex", async () => {
  await reset({ accounts: [{ name: "a", provider: "codex", usage: full5h() }, { name: "c", provider: "claude", usage: free() }] });
  const t = await dispatched({ provider: "acp-codex" });
  await t.done(1, "You've hit your usage limit. Try again in 3 hours.");
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.halt()?.kind, "limit");
});

test("row 15, a login stop isn't a limit: it pauses and doesn't move", async () => {
  await reset({ accounts: twoAccounts() });
  const t = await dispatched();
  t.synthetic("Not logged in · Please run /login");
  await t.done(1);
  assert.equal(t.halt()?.kind, "login");
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.sends().length, 1);
  await advance(48 * H);
  assert.equal(t.sends().length, 1);
});

// ---- Row 16: a stale reset time --------------------------------------------------------------

test("row 16, a reading whose window reset already counts as empty, so that account is the one moved to", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h() }, { name: "stale", usage: reading(null, [100, NOW - H]) }, { name: "c", usage: free(170, 90) }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertMovedTo(t, "stale");
});

test("row 16, a window that reset is no reason to wait: an unknown stop on a stale reading is an ordinary failure", async () => {
  await reset({ accounts: [{ name: "a", usage: reading(null, [100, NOW - 60]) }, { name: "b", usage: free() }] });
  const t = await dispatched();
  await t.done(1, "stream closed unexpectedly");
  assert.equal(t.halt(), null);
  assert.equal(t.dir(), "/acct/a");
  assert.equal(t.snap().agentLastTurnFailed, true);
});

test("row 16, a past reset in the message or the rejection is never a wake-up time", async () => {
  await reset({ accounts: [{ name: "a", usage: full5h(3) }] });
  const t = await dispatched();
  t.rateEvent("rejected", NOW - H);
  t.synthetic(`Claude usage limit reached|${NOW - 2 * H}`);
  await t.done(1);
  assertWaiting(t, NOW + 3 * H);
});

test("row 16, past resets everywhere and a task to move: the 30 minute retry, never a timer in the past", async () => {
  await reset({ accounts: [{ name: "a", usage: reading(null, [100, NOW - H]) }] });
  const t = await dispatched();
  t.rateEvent("rejected", NOW - H);
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, NOW + 30 * MIN);
  await advance(30 * MIN);
  assert.equal(t.sends().length, 1, "doesn't fire early");
});

test("row 16, past resets on a user tab: paused with nothing on the clock, and it says so", async () => {
  await reset({ accounts: [{ name: "a", usage: reading(null, [100, NOW - H]) }] });
  const t = await openTab({ account: "a" });
  await t.run(TASK);
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assertWaiting(t, null);
  assert.match(t.notes().at(-1), /reset time unknown/);
});

test("row 16, a reading from before the wait is read again on waking", async () => {
  const usage = { a: full5h(1), b: full5h(5) };
  await reset({ accounts: [{ name: "a", usage: () => usage.a }, { name: "b", usage: () => usage.b }] });
  const t = await dispatched();
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  // Meanwhile b was topped up and a wasn't, and only a fresh read knows.
  usage.a = reading([100, NOW + 9 * H], null);
  usage.b = free(170, 0);
  await advance(H + MIN + 1);
  assertMovedTo(t, "b");
});

// ---- Row 18: a CLI with no accounts of its own ---------------------------------------------------

test("row 18, Gemini on a limit: pauses and never moves, whatever accounts exist", async () => {
  await reset({ accounts: [{ name: "b", usage: free() }] });
  const t = await openTab({ provider: "gemini" });
  await t.run(TASK, { orchestrated: true });
  await t.done(1, "You've hit your limit for today.");
  assert.equal(t.halt()?.kind, "limit");
  assert.equal(t.sends().length, 1);
  assert.equal(t.dir(), null);
});

// The journal is shared by folder across tests that hand off in the same one.
test("row 15, the hand-off's journal keeps the last 3000 characters", async () => {
  await reset({ accounts: twoAccounts() });
  const long = "x".repeat(5000);
  const t = await openTab({ account: "a", cwd: "/repo-long" });
  taskJournal.addPrompt("/repo-long", long, "user");
  await t.run(TASK, { orchestrated: true });
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  const part = t.lastSend().prompt.split("Its task journal (oldest first):\n")[1];
  assert.ok(part.length <= 3001 + 100, `journal part was ${part.length}`);
  assert.ok(part.includes(TASK), "the newest entries are the ones kept");
});
