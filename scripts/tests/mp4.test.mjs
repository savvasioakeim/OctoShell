import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { readTrack } from "../../src/recording/mp4.ts";

const file = fs.readFileSync(new URL("../test-bridge/recording.mp4", import.meta.url));
const from = (b) => async (at, size) => new Uint8Array(b.subarray(at, at + size));

test("finds every picture of a video that OBS made", async () => {
  const { codec, width, height, samples } = await readTrack(from(file));
  assert.match(codec, /^avc1\.[0-9a-f]{6}$/);
  assert.deepEqual([width, height], [640, 400]);
  assert.ok(samples[0].key && samples.length > 200);
  const times = samples.map((s) => s.time).sort((a, b) => a - b);
  assert.equal(times[0], 0);
  // The last one may come late: OBS was told to stop.
  times.slice(1, -1).forEach((t, i) => assert.ok(Math.abs(t - times[i] - 1 / 60) < 0.001, `a gap after ${times[i]}`));
  // Each one is a whole number of H.264 units, so its place and size are right.
  for (const { at, size } of samples) {
    let i = at;
    while (i < at + size) i += 4 + file.readUInt32BE(i);
    assert.equal(i, at + size);
  }
});

test("says so when a video was cut short", async () => {
  await assert.rejects(readTrack(from(file.subarray(0, 2000))), /not finished/);
  await assert.rejects(readTrack(from(Buffer.from("not a real video"))), /not finished/);
});
