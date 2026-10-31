import { test } from "node:test";
import assert from "node:assert/strict";
import { WatchState, MAX_AUTO_STEPS } from "../../src/orchestrator/liveWatch.ts";

const wt = (id, o = {}) => ({ id, name: `n${id}`, inFlight: false, halted: false, report: { text: "ok", at: 20 }, lastDispatchAt: 10, ...o });
const on = { enabled: true, thinking: false };
test("a watched agent that settles with a new report pings once", () => {
  const w = new WatchState(); w.dispatched("1", true);
  assert.equal(w.scan([wt("1")], on), "n1"); assert.equal(w.scan([wt("1")], on), null);
});
test("an edge seen while thinking waits for the turn to end", () => {
  const w = new WatchState(); w.dispatched("1", true);
  assert.equal(w.scan([wt("1")], { enabled: true, thinking: true }), null); assert.equal(w.scan([wt("1")], on), "n1");
});
test("a pause, a stale report or the same report never pings", () => {
  for (const o of [{ halted: true }, { report: { text: "ok", at: 5 } }]) { const w = new WatchState(); w.dispatched("1", true); assert.equal(w.scan([wt("1", o)], on), null); }
  const w = new WatchState(); w.dispatched("1", true); w.scan([wt("1")], on); w.dispatched("1", true); assert.equal(w.scan([wt("1")], on), null);
});
test("one continuation per scan", () => { const w = new WatchState(); w.dispatched("1", true); w.dispatched("2", true); assert.equal(w.scan([wt("1"), wt("2")], on), "n1"); });
test("the 16th continuation stops the watch with the limit message", () => {
  const w = new WatchState(); w.dispatched("1", true);
  for (let i = 0; i < 15; i++) assert.deepEqual(w.beginContinuation(), { ok: true });
  const r = w.beginContinuation(); assert.equal(r.ok, false); assert.match(r.stopMessage, /limit of 15 automatic steps/); assert.equal(w.watched.size, 0);
});
test("a reply with no actions ends the watch only when nothing watched runs or is paused", () => {
  const w = new WatchState(); w.dispatched("1", true); w.consumedContinuation = true; w.afterReply(0, true); assert.equal(w.watched.size, 1);
  w.consumedContinuation = true; w.afterReply(0, false); assert.equal(w.watched.size, 0); assert.equal(w.steps, 0);
});
test("watch on adopts running agents, off clears", () => {
  const w = new WatchState(); w.setEnabled(true, [wt("1", { inFlight: true }), wt("2")]); assert.deepEqual([...w.watched], ["1"]);
  w.setEnabled(false, []); assert.equal(w.watched.size, 0);
});
test("reconcile continues an agent that finished while away", () => {
  const w = new WatchState(); assert.equal(w.reconcile({ ids: ["1", "2"], steps: 3 }, [wt("1", { inFlight: true }), wt("2")]), "n2"); assert.equal(w.steps, 3);
});
test("Stop on an agent drops it and eats its edge", () => { const w = new WatchState(); w.dispatched("1", true); w.userStopped("1"); assert.equal(w.scan([wt("1")], on), null); });

// Edges the move must keep.
test("dispatching with watch off adds nothing", () => { const w = new WatchState(); w.dispatched("1", false); assert.equal(w.watched.size, 0); });
test("a reply that proposes actions keeps the watch but still consumes the continuation", () => {
  const w = new WatchState(); w.dispatched("1", true); w.consumedContinuation = true; w.afterReply(2, false);
  assert.equal(w.watched.size, 1); assert.equal(w.consumedContinuation, false);
});
test("a continuation sets the flag and counts a step; reset and clear zero it", () => {
  const w = new WatchState(); w.dispatched("1", true); w.beginContinuation();
  assert.equal(w.consumedContinuation, true); assert.equal(w.steps, 1); assert.deepEqual(w.toSaved(), { ids: ["1"], steps: 1 });
  w.resetSteps(); assert.equal(w.steps, 0); w.beginContinuation(); w.clear();
  assert.deepEqual(w.toSaved(), { ids: [], steps: 0 }); assert.equal(w.consumedContinuation, false);
});
test("reconcile with nothing saved changes nothing; a still-running agent returns null", () => {
  const w = new WatchState(); assert.equal(w.reconcile({ ids: [], steps: 9 }, [wt("1")]), null); assert.equal(w.steps, 0);
  assert.equal(w.reconcile({ ids: ["1"], steps: 2 }, [wt("1", { inFlight: true })]), null); assert.equal(w.watched.size, 1);
});
test("an unwatched agent never pings and watchingNow counts watched running ones", () => {
  const w = new WatchState(); w.dispatched("1", true); w.dispatched("2", true);
  assert.equal(w.scan([wt("3")], on), null);
  assert.equal(w.watchingNow([wt("1", { inFlight: true }), wt("2"), wt("3", { inFlight: true })]), 1);
});
test("the step cap is 15", () => { assert.equal(MAX_AUTO_STEPS, 15); });
