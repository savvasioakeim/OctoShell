import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_GUARD, machineBusy, readGuard, sleepOrder, slotsFull } from "../../src/agents/machineGuard.ts";

const calm = { pressure: "normal", load1: 2, cores: 8, memAvailablePct: 40 };

test("a calm machine has room", () => assert.equal(machineBusy(DEFAULT_GUARD, calm), null));
test("memory pressure holds new turns back, and says so", () =>
  assert.equal(machineBusy(DEFAULT_GUARD, { ...calm, pressure: "warn" }), "memory is under pressure"));
test("high load holds new turns back", () =>
  assert.equal(machineBusy(DEFAULT_GUARD, { ...calm, load1: 20 }), "load is 20.0 on 8 cores"));
test("little free memory holds new turns back", () =>
  assert.equal(machineBusy(DEFAULT_GUARD, { ...calm, memAvailablePct: 6 }), "only 6% of memory is free"));
test("off never holds anything back", () =>
  assert.equal(machineBusy({ ...DEFAULT_GUARD, guard: "off" }, { ...calm, pressure: "critical", load1: 99 }), null));
test("custom thresholds are the user's own; responsive ignores them", () => {
  const custom = { ...DEFAULT_GUARD, guard: "custom", pressure: "critical", loadPerCore: 4, minFreePct: 2 };
  assert.equal(machineBusy(custom, { ...calm, pressure: "warn", load1: 20, memAvailablePct: 5 }), null);
  assert.equal(machineBusy({ ...custom, guard: "responsive" }, { ...calm, load1: 20 }), "load is 20.0 on 8 cores");
});

test("the cap and the start burst", () => {
  assert.equal(slotsFull(DEFAULT_GUARD, 30, 1), null, "no cap by default");
  assert.equal(slotsFull(DEFAULT_GUARD, 3, 2), "2 agents are starting");
  assert.equal(slotsFull({ ...DEFAULT_GUARD, cap: 2 }, 2, 0), "2 of 2 agents are working");
  assert.equal(slotsFull({ ...DEFAULT_GUARD, cap: 0, burst: 0 }, 50, 50), null, "unlimited");
});

test("sleep: cold sessions first, oldest first; warm ones only when critical", () => {
  const now = 10_000_000;
  const idle = [
    { id: "warm", lastRequestAt: now - 60_000, cacheTtl: "1h" },
    { id: "cold-new", lastRequestAt: now - 3_700_000, cacheTtl: "1h" },
    { id: "cold-old", lastRequestAt: now - 9_000_000, cacheTtl: "1h" },
    { id: "short", lastRequestAt: now - 400_000, cacheTtl: "5m" },
  ];
  assert.deepEqual(sleepOrder(DEFAULT_GUARD, "warn", idle, now), ["cold-old", "cold-new", "short"]);
  assert.deepEqual(sleepOrder(DEFAULT_GUARD, "critical", idle, now), ["cold-old", "cold-new", "short", "warm"]);
  assert.deepEqual(sleepOrder({ ...DEFAULT_GUARD, sleep: "cold" }, "critical", idle, now), ["cold-old", "cold-new", "short"]);
  assert.deepEqual(sleepOrder({ ...DEFAULT_GUARD, sleep: "never" }, "critical", idle, now), []);
  assert.deepEqual(sleepOrder(DEFAULT_GUARD, "normal", idle, now), []);
});

test("stored settings are read with defaults and bounds", () => {
  assert.deepEqual(readGuard(undefined), DEFAULT_GUARD);
  const r = readGuard({ guard: "nonsense", cap: -3, burst: 2.6, loadPerCore: 100, sleep: "cold" });
  assert.equal(r.guard, "responsive");
  assert.equal(r.cap, 0);
  assert.equal(r.burst, 3);
  assert.equal(r.loadPerCore, 16);
  assert.equal(r.sleep, "cold");
});
