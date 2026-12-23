// The orchestrator at its own limit, and its moveAccount field. The real
// OrchestratorSession runs with the app's real haltKind, limitResetFor,
// nextOrchestratorAccount, orchestratorRoomAt, moveOrchestrator and applyChoice,
// taken from engineDeps.ts, over real settings and usage stores. Only the model
// client and the tab host are fake. Row names match limit-moves-2026-11-05.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { H, MIN, NOW, advance, nowSec, openTab, reading, reset, settingsStore, settle, world } from "./fixtures/shellHarness.mjs";
import { asst, fakeDeps, fakeHost } from "./fixtures/engineFakes.mjs";

const { OrchestratorSession } = await import("../../src/orchestrator/OrchestratorSession.ts");
const { sessionRegistry } = await import("../../src/orchestrator/engineDeps.ts");
const { parseActions } = await import("../../src/ai/actions.ts");

const LIMIT = "Error: You've hit your limit · resets 3pm";
const free = (hours = 24, used = 10) => reading(null, [used, NOW + hours * H]);
const full = (hours = 3) => reading([100, NOW + hours * H], [40, NOW + 96 * H]);

/** A chat whose decisions are the app's own, on account `on` (the Settings default). */
async function chat({ accounts, autonomy = "auto", self = true, enabled = true, on = "one", provider = "claude", tabs = [] }) {
  const { usage } = await reset({ accounts, dispatch: { enabled, moveSelfOnLimit: self } });
  const byName = (n) => settingsStore.getSnapshot().profiles.find((p) => p.name === n);
  settingsStore.setOrchestratorDefaults({ provider, model: null, profileId: on ? byName(on).id : null });
  const real = sessionRegistry.deps;
  const fake = fakeDeps({ autonomy });
  const client = fake.makeClient("s");
  const host = fakeHost({ list: tabs });
  const deps = {
    ...fake,
    settings: () => settingsStore.getSnapshot(),
    now: () => Date.now(),
    timers: real.timers,
    haltKind: real.haltKind,
    limitResetFor: real.limitResetFor,
    nextOrchestratorAccount: real.nextOrchestratorAccount,
    orchestratorRoomAt: real.orchestratorRoomAt,
    moveOrchestrator: real.moveOrchestrator,
    applyChoice: real.applyChoice,
    fmtResume: real.fmtResume,
    overSpend: () => false,
    client,
  };
  const s = new OrchestratorSession({ id: "s", title: "New chat", updatedAt: 1, messages: [], actionState: {} }, host, deps);
  const send = async () => {
    s.send("plan the work", false);
    await settle();
  };
  const fail = async (i, err = LIMIT) => {
    client.fail(i, err);
    await settle();
  };
  const accountOf = (i) => client.calls[i].opts.configDir;
  return { s, client, host, deps, usage, byName, send, fail, accountOf };
}

const two = () => [{ name: "one", usage: full() }, { name: "two", usage: free() }];

// ---- Row 11: moveSelfOnLimit and auto mode --------------------------------------------------

test("row 11, setting on and auto mode: it moves to the best account and resends in a fresh conversation", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: full() }, { name: "long", usage: free(120, 20) }, { name: "soon", usage: free(24, 70) }] });
  await c.send();
  assert.equal(c.accountOf(0), "/acct/one");
  await c.fail(0);
  assert.equal(c.client.calls.length, 2);
  assert.equal(c.accountOf(1), "/acct/soon", "ranked by the real score");
  assert.equal(c.client.calls[1].opts.resume ?? null, null);
  assert.equal(c.s.getSnapshot().parked, null);
  assert.equal(settingsStore.getSnapshot().orchestrator.profileId, c.byName("soon").id, "Settings follows when the chat has no account of its own");
  assert.equal(c.deps.notified.at(-1).title, 'The orchestrator moved to "soon"');
});

for (const [name, opts] of [
  ["setting off, auto mode", { self: false }],
  ["setting on, confirm mode", { autonomy: "confirm" }],
  ["setting off, confirm mode", { self: false, autonomy: "confirm" }],
  ["setting on, auto mode, Smart dispatch off", { enabled: false }],
]) {
  test(`row 11, ${name}: it parks until its own reset and stays on its account`, async () => {
    const c = await chat({ accounts: two(), ...opts });
    await c.send();
    await c.fail(0);
    assert.equal(c.client.calls.length, 1);
    const parked = c.s.getSnapshot().parked;
    assert.equal(parked.kind, "limit");
    assert.equal(parked.until, NOW + 3 * H);
    assert.equal(settingsStore.getSnapshot().orchestrator.profileId, c.byName("one").id);
    c.usage.set("/acct/one", free());
    await advance(3 * H + MIN + 1);
    assert.equal(c.client.calls.length, 2, "resends once at the reset");
    assert.equal(c.accountOf(1), "/acct/one");
  });
}

test('row 11, it skips an account not marked "Auto may use" and accounts on the other vendor', async () => {
  const c = await chat({
    accounts: [
      { name: "one", usage: full() },
      { name: "off", autoAllowed: false, usage: free(1, 0) },
      { name: "cx", provider: "codex", usage: free(1, 0) },
      { name: "two", usage: free(100, 80) },
    ],
  });
  await c.send();
  await c.fail(0);
  assert.equal(c.accountOf(1), "/acct/two");
});

test("row 11, a Codex orchestrator moves to a Codex account", async () => {
  const c = await chat({
    provider: "acp-codex",
    on: "cxa",
    accounts: [
      { name: "cxa", provider: "codex", usage: full() },
      { name: "cl", usage: free(1, 0) },
      { name: "cxb", provider: "codex", usage: free() },
    ],
  });
  await c.send();
  await c.fail(0, "Error: You've hit your usage limit. Try again in 2 hours.");
  assert.equal(settingsStore.getSnapshot().orchestrator.profileId, c.byName("cxb").id);
  assert.equal(c.client.calls.length, 2);
});

test("row 11, from the default login it moves to a profile", async () => {
  const c = await chat({ on: null, accounts: [{ name: "two", usage: free() }] });
  world.commands.claude_usage = (a) => (a.configDir ? free() : full());
  await c.send();
  await c.fail(0);
  assert.equal(c.client.calls.length, 2);
  assert.equal(c.accountOf(1), "/acct/two");
});

test("row 11, a limit in a resumed orchestrator turn starts over on the new account, without the old session id", async () => {
  const c = await chat({ accounts: two() });
  await c.send();
  c.client.reply(0, { reply: "First answer.", sessionId: "c1" });
  await settle();
  assert.equal(c.s.toRow().cliSessionId, "c1");
  c.s.send("next", false);
  await settle();
  assert.equal(c.client.calls[1].opts.resume, "c1");
  await c.fail(1);
  assert.equal(c.accountOf(2), "/acct/two");
  assert.equal(c.client.calls[2].opts.resume ?? null, null);
  assert.equal(c.s.toRow().cliSessionId ?? null, null);
});

// ---- Row 12: nowhere to go, wording, repeats, stop, stale --------------------------------------

test("row 12, every account full: it waits for the first reset on any of them, then resends", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: full(5) }, { name: "two", usage: full(2) }, { name: "three", usage: full(9) }] });
  await c.send();
  await c.fail(0);
  assert.equal(c.client.calls.length, 1);
  assert.equal(c.s.getSnapshot().parked.until, NOW + 2 * H);
  await advance(2 * H + 59);
  assert.equal(c.client.calls.length, 1);
  await advance(2);
  assert.equal(c.client.calls.length, 2);
});

test("row 12, no reset time anywhere: one retry timer after 30 minutes, so it can't stay parked for good", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: new Error("429") }] });
  await c.send();
  await c.fail(0);
  assert.equal(c.s.getSnapshot().parked.until, NOW + 30 * MIN);
  await advance(31 * MIN + 1);
  assert.equal(c.client.calls.length, 2);
  await c.fail(1);
  assert.equal(c.s.getSnapshot().parked.until, nowSec() + 30 * MIN, "and again");
});

test("row 12, a limit twice: the second account is full too, it goes on and never back, then waits", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: free(24, 90) }, { name: "two", usage: free(24, 50) }, { name: "three", usage: free(24, 10) }] });
  await c.send();
  await c.fail(0);
  assert.equal(c.accountOf(1), "/acct/three");
  await c.fail(1);
  assert.equal(c.accountOf(2), "/acct/two");
  await c.fail(2);
  assert.equal(c.client.calls.length, 3, "all tried: it waits");
  assert.equal(c.s.getSnapshot().parked.kind, "limit");
  assert.equal(c.s.getSnapshot().parked.until, NOW + 30 * MIN);
  await advance(31 * MIN + 1);
  assert.equal(c.client.calls.length, 4, "the wait makes them candidates again");
  await c.fail(3);
  assert.equal(c.client.calls.length, 5, "so it can move again");
});

test("row 12, stopping during the reading: nothing parks, moves or resends", async () => {
  const c = await chat({ accounts: two() });
  await c.send();
  let answer;
  world.commands.claude_usage = () => new Promise((r) => (answer = r));
  c.client.fail(0, LIMIT);
  await settle();
  c.s.stopTurn();
  answer(full());
  await settle();
  assert.equal(c.s.getSnapshot().parked, null);
  assert.equal(c.client.calls.length, 1);
  assert.equal(settingsStore.getSnapshot().orchestrator.profileId, c.byName("one").id);
  await advance(48 * H);
  assert.equal(c.client.calls.length, 1);
});

test("row 12, Stop everything while parked cancels the resend", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: full(1) }] });
  await c.send();
  await c.fail(0);
  assert.ok(c.s.getSnapshot().parked);
  c.s.stopAll();
  await settle();
  assert.equal(c.s.getSnapshot().parked, null);
  await advance(48 * H);
  assert.equal(c.client.calls.length, 1);
});

test("row 12, a limit the words don't name is an ordinary failed turn, with no reading and no move", async () => {
  const c = await chat({ accounts: two() });
  await c.send();
  world.calls = [];
  await c.fail(0, "Error: stream closed unexpectedly");
  assert.equal(c.client.calls.length, 1);
  assert.equal(c.s.getSnapshot().parked, null);
  assert.equal(c.s.getSnapshot().lastTurnFailed, true);
  assert.equal(world.calls.some((x) => x.cmd === "claude_usage"), false);
});

test("row 12, a login error parks with no timer and never moves", async () => {
  const c = await chat({ accounts: two() });
  await c.send();
  await c.fail(0, "Error: Not logged in · Please run /login");
  assert.equal(c.s.getSnapshot().parked.kind, "login");
  assert.equal(c.s.getSnapshot().parked.until, null);
  assert.equal(c.client.calls.length, 1);
});

test("row 16, moving: a stale reading on the account means room there", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: full() }, { name: "stale", usage: reading(null, [100, NOW - H]) }] });
  await c.send();
  await c.fail(0);
  assert.equal(c.accountOf(1), "/acct/stale");
});

test("row 16, moving and nowhere to go: a past reset is never the wake-up time", async () => {
  const c = await chat({ accounts: [{ name: "one", usage: reading(null, [100, NOW - H]) }] });
  await c.send();
  await c.fail(0);
  assert.equal(c.s.getSnapshot().parked.until, NOW + 30 * MIN);
});

test("row 16, not moving: a past reset is never the wake-up time either, so it can't resend once a minute", async () => {
  const c = await chat({ self: false, accounts: [{ name: "one", usage: reading(null, [100, NOW - H]) }] });
  await c.send();
  await c.fail(0);
  assert.equal(c.s.getSnapshot().parked.until, null, "no reset time known");
  await advance(10 * MIN);
  assert.equal(c.client.calls.length, 1);
});

// ---- Row 17: the moveAccount field on a dispatch ----------------------------------------------

const dispatchBlock = (x) => `Next.\n\`\`\`octo-actions\n${JSON.stringify([{ action: "dispatch", project: "fe", prompt: "carry on with the brief", ...x }])}\n\`\`\``;

/** A chat with one real tab that has a conversation on account one. */
async function withTab(accounts) {
  const c = await chat({ accounts });
  const t = await openTab({ account: "one" });
  await t.run("first task", { orchestrated: true });
  t.session("s1");
  t.say("Working on it, part one is done.");
  await t.done(0);
  c.host.list.push({ id: t.id, name: "fe", controller: t.c });
  return { t, c };
}

test("row 17, the field parses only as exactly true", () => {
  const parse = (v) => parseActions(dispatchBlock({ account: "two", moveAccount: v })).actions[0].moveAccount;
  assert.equal(parse(true), true);
  assert.equal(parse("true"), undefined);
  assert.equal(parse(1), undefined);
});

test("row 17, moveAccount and an account: the idle agent moves to a fresh session there and gets the dispatch's brief", async () => {
  const { t, c } = await withTab(two());
  c.s.update(() => [asst(dispatchBlock({ account: "two", moveAccount: true }))]);
  await settle();
  assert.equal(t.dir(), "/acct/two");
  const send = t.lastSend();
  assert.equal(send.configDir, "/acct/two");
  assert.equal(send.resume, null);
  assert.ok(send.prompt.endsWith("carry on with the brief"));
  assert.equal(t.snap().agentOrchestrated, true);
});

test("row 17, an account without moveAccount leaves a working conversation alone", async () => {
  const { t, c } = await withTab(two());
  c.s.update(() => [asst(dispatchBlock({ account: "two" }))]);
  await settle();
  assert.equal(t.dir(), "/acct/one");
  assert.equal(t.lastSend().resume, "s1");
});

test("row 17, moveAccount without an account leaves it alone too", async () => {
  const { t, c } = await withTab(two());
  c.s.update(() => [asst(dispatchBlock({ moveAccount: true }))]);
  await settle();
  assert.equal(t.dir(), "/acct/one");
  assert.equal(t.lastSend().resume, "s1");
});

test("row 17, naming a full or unknown account takes the best one instead", async () => {
  for (const name of ["three", "nobody"]) {
    const { t, c } = await withTab([{ name: "one", usage: full() }, { name: "two", usage: free() }, { name: "three", usage: full(1) }]);
    c.s.update(() => [asst(dispatchBlock({ account: name, moveAccount: true }))]);
    await settle();
    assert.equal(t.dir(), "/acct/two", name);
  }
});

test("row 17, with nothing usable it keeps the account and sends the brief there", async () => {
  const { t, c } = await withTab([{ name: "one", usage: full() }, { name: "two", usage: full() }]);
  c.s.update(() => [asst(dispatchBlock({ account: "two", moveAccount: true }))]);
  await settle();
  assert.equal(t.dir(), "/acct/one");
  assert.equal(t.lastSend().resume, "s1");
});

test("row 17, Smart dispatch off ignores the field", async () => {
  const { t, c } = await withTab(two());
  settingsStore.setDispatchTiers({ enabled: false });
  c.s.update(() => [asst(dispatchBlock({ account: "two", moveAccount: true }))]);
  await settle();
  assert.equal(t.dir(), "/acct/one");
});

test("row 17, a turn started during the read keeps its account", async () => {
  const { t } = await withTab(two());
  const applyChoice = sessionRegistry.deps.applyChoice;
  const answers = [];
  world.commands.claude_usage = () => new Promise((r) => answers.push(r));
  const going = applyChoice({ kind: "dispatch", project: "fe", prompt: "brief", account: "two", moveAccount: true }, t.c);
  await settle();
  assert.equal(answers.length, 2, "it reads both accounts first");
  await t.run("the user got there first");
  for (const answer of answers) answer(free());
  await going;
  await settle();
  assert.equal(t.dir(), "/acct/one");
  assert.ok(t.lastSend().prompt.endsWith("the user got there first"));
});

test("row 17, a busy agent or a paused one isn't moved by the field: the pause has its own way", async () => {
  const { t } = await withTab(two());
  const applyChoice = sessionRegistry.deps.applyChoice;
  await t.run("working", { orchestrated: true });
  await applyChoice({ kind: "dispatch", project: "fe", prompt: "brief", account: "two", moveAccount: true }, t.c);
  assert.equal(t.dir(), "/acct/one", "busy");
  settingsStore.setDispatchTiers({ moveOnLimit: false });
  t.synthetic("You've hit your limit · resets 3pm");
  await t.done(1);
  assert.equal(t.halt()?.kind, "limit");
  await applyChoice({ kind: "dispatch", project: "fe", prompt: "brief", account: "two", moveAccount: true }, t.c);
  assert.equal(t.dir(), "/acct/one", "paused");
});
