import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({ resolve: (to, from, next) => next(to.startsWith("./") && !/\.\w+$/.test(to) ? `${to}.ts` : to, from) });
const { plan, sizeOf, toOut, toSource, viewAt } = await import("../../src/recording/film.ts");
const { head, length, tail } = await import("../../src/recording/mp4Write.ts");
const { readSound, readTrack } = await import("../../src/recording/mp4.ts");

const box = { x: 0.8, y: 0.2, width: 0.05, height: 0.03 };
const shots = [
  { text: "click New", do: "click", from: 1, at: 1.5, done: 2, box },
  { text: "type price", do: "type", from: 3, at: 3.5, done: 4.2, box: { ...box, y: 0.3 } },
  { text: "click Save", do: "click", from: 5, at: 5.5, done: 6, box: { ...box, y: 0.8 }, far: 4.6, moved: true },
];

test("it goes closer, stays there, and ends with the whole page", () => {
  const p = plan(shots, {}, 9);
  assert.equal(p.seconds, 9);
  assert.equal(viewAt(p, 0.9).z, 1);
  assert.equal(viewAt(p, 2.5).z, 1.6);
  assert.deepEqual(viewAt(p, 3.8), viewAt(p, 2.5), "the next one was in the picture already");
  assert.equal(viewAt(p, 8.9).z, 1);
  for (let t = 0; t < 9; t += 1 / 60) assert.ok(Math.abs(viewAt(p, t).z - viewAt(p, t + 1 / 60).z) < 0.1, `no jump at ${t}`);
});

test("the picture stands still until the words are read", () => {
  const p = plan(shots, { 1: { text: "The price comes by itself" } }, 9);
  const [m] = p.marks;
  assert.equal(p.holds.length, 1);
  assert.ok(m.to - m.from >= 2.4, "five words");
  assert.ok(p.seconds > 9);
  const { at, source } = p.holds[0];
  assert.equal(toSource(p, at + 0.3), source);
  for (const t of [0, 2, 4.5, 4.7, 8]) assert.ok(Math.abs(toSource(p, toOut(p, t)) - t) < 1e-9, `there and back at ${t}`);
  let before = 0;
  for (let t = 0; t < p.seconds; t += 0.01) { const s = toSource(p, t); assert.ok(s >= before - 1e-9 && s <= 9.001); before = s; }
});

test("a click is highlighted before it takes the button away, and the camera has arrived by then", () => {
  const p = plan(shots, { 0: { light: true, text: "One click" } }, 9);
  assert.ok(p.holds[0].source < shots[0].at);
  assert.equal(viewAt(p, p.marks[0].to).z, 1.6);
});

test("what someone chose goes before the rules", () => {
  assert.equal(viewAt(plan(shots, { 0: { zoom: 1 } }, 9), 2.5).z, 1);
  assert.equal(viewAt(plan(shots, { 0: { zoom: 2 } }, 9), 2.5).z, 2);
});

test("steps after the end of the video do no harm", () => {
  const p = plan(shots, { 1: { text: "late" }, 2: { light: true } }, 3.2);
  assert.ok(p.marks.length === 0 && p.seconds === 3.2);
  assert.ok(plan([], {}, 3).seconds === 3);
});

test("the size is even, as large as was chosen, and never larger than it was filmed", () => {
  assert.deepEqual(sizeOf(2560, 1440, 1920), { width: 1920, height: 1080 });
  assert.deepEqual(sizeOf(663, 1435, 1920), { width: 664, height: 1436 });
  assert.deepEqual(sizeOf(2560, 1440, 0), { width: 2560, height: 1440 });
  assert.deepEqual(sizeOf(1920, 1080, 2560), { width: 1920, height: 1080 });
});

test("a video that is written can be read again", async () => {
  const samples = [{ size: 100, key: true }, { size: 40, key: false }, { size: 60, key: true }];
  const h = head();
  h.set(length(200), h.length - 16);
  const all = Buffer.concat([h, Buffer.alloc(200), tail({ width: 1920, height: 1080, fps: 60, avcC: Uint8Array.of(1, 0x64, 0, 0x2a, 255), samples, chunks: [{ at: h.length, count: 3 }] })]);
  const t = await readTrack(async (at, size) => new Uint8Array(all.subarray(at, at + size)));
  assert.equal(t.codec, "avc1.64002a");
  assert.deepEqual([t.width, t.height], [1920, 1080]);
  assert.deepEqual(t.samples.map((s) => [s.at - h.length, s.size, s.key]), [[0, 100, true], [100, 40, false], [140, 60, true]]);
  assert.ok(Math.abs(t.samples[2].time - 2 / 60) < 1e-5);
});

test("a sound that is copied lies between the pictures", async () => {
  const h = head();
  const samples = [{ size: 10, key: true }, { size: 20, key: false }, { size: 30, key: false }];
  const at = h.length;
  // Pictures 10 and 20, sound 5 and 6, picture 30, sound 7.
  const sound = { stsd: Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0), timescale: 48000, samples: [{ size: 5, ticks: 1024 }, { size: 6, ticks: 1024 }, { size: 7, ticks: 512 }], chunks: [{ at: at + 30, count: 2 }, { at: at + 71, count: 1 }] };
  const all = Buffer.concat([h, Buffer.alloc(78), tail({ width: 640, height: 360, fps: 60, avcC: Uint8Array.of(1, 0x64, 0, 0x2a, 255), samples, chunks: [{ at, count: 2 }, { at: at + 41, count: 1 }], sound })]);
  all.set(length(78), h.length - 16);
  const read = async (from, size) => new Uint8Array(all.subarray(from, from + size));
  assert.deepEqual((await readTrack(read)).samples.map((s) => s.at - at), [0, 10, 41]);
  const s = await readSound(read);
  assert.deepEqual(s.samples.map((x) => [x.at - at, x.size, x.ticks]), [[30, 5, 1024], [35, 6, 1024], [71, 7, 512]]);
  assert.equal(s.samples[2].time, 2048 / 48000);
  assert.deepEqual([...s.stsd], [...sound.stsd]);
});
