import { test } from "node:test";
import assert from "node:assert/strict";
import { WHOLE, held, partly, shows, toward, way } from "../../src/recording/camera.ts";

const button = { x: 0.9, y: 0.9, width: 0.05, height: 0.03 };

test("it goes closer to a small thing and never past the edge", () => {
  const v = toward(WHOLE, button);
  assert.equal(v.z, 1.6);
  assert.ok(shows(v, button));
  for (const at of [v.x, v.y]) assert.ok(at + 0.5 / v.z <= 1 + 1e-9);
});

test("a large thing is seen whole", () => {
  assert.ok(toward(WHOLE, { x: 0, y: 0, width: 0.6, height: 0.2 }).z < 1.2);
  assert.deepEqual(toward(WHOLE, { x: 0, y: 0, width: 1, height: 1 }), WHOLE);
});

test("it stays when the next thing is in the picture already", () => {
  const v = held({ x: 0.5, y: 0.5, z: 1.6 });
  assert.equal(toward(v, { x: 0.5, y: 0.5, width: 0.05, height: 0.03 }), v);
  assert.notEqual(toward(v, button), v);
});

test("it goes back only for what can't be seen from here", () => {
  const v = held({ x: 0.9, y: 0.4, z: 1.6 });
  assert.ok(partly(v, { x: 0.7, y: 0, width: 0.3, height: 1 }), "the panel it looks at");
  assert.ok(!partly(v, { x: 0.02, y: 0.9, width: 0.2, height: 0.08 }), "a message in the other corner");
});

test("the way ends where it should, slow at both ends", () => {
  const to = held({ x: 0.7, y: 0.6, z: 1.6 });
  const all = way(WHOLE, to, 48);
  assert.equal(all.length, 48);
  assert.ok(Math.abs(all[47].z - 1.6) < 1e-9 && Math.abs(all[47].x - to.x) < 1e-9);
  assert.ok(all[1].z - 1 < (all[24].z - all[23].z) / 4);
});
