// Writes the finished video of a promo: each picture of the filmed one, with what film.ts draws
// over it, encoded by the webview itself.
import { invoke } from "@tauri-apps/api/core";
import { draw, fontOf, plan, sizeOf, toSource, type Effects, type Look, type Shot } from "./film";
import { bytes, groups, play } from "./frames";
import { readTrack } from "./mp4";
import { head, length, tail, type Written } from "./mp4Write";

const FPS = 60;
/** Until it has taken in a picture. Not by the clock, which is slow in a window behind others. */
const taken = (encoder: VideoEncoder) => new Promise<void>((ok, no) => {
  const stuck = setTimeout(() => no(new Error("the video encoder stopped answering")), 10_000);
  encoder.ondequeue = () => { clearTimeout(stuck); ok(); };
});
export class Stopped extends Error {}

/** Next to it, as `<name> promo.mp4`. Returns how long it is, in seconds. */
export async function makeFilm(raw: string, shots: Shot[], effects: Effects, look: Look, progress: (part: number) => void, stopped: () => boolean): Promise<number> {
  try {
    return await write(raw, shots, effects, look, "prefer-hardware", progress, stopped);
  } catch (e) {
    if (e instanceof Stopped) throw e;
    // A graphics card that says it can and then can't.
    return write(raw, shots, effects, look, "prefer-software", progress, stopped);
  }
}

async function write(raw: string, shots: Shot[], effects: Effects, look: Look, hardwareAcceleration: HardwareAcceleration, progress: (part: number) => void, stopped: () => boolean): Promise<number> {
  const track = await readTrack((at, size) => bytes(raw, at, size));
  const times = track.samples.map((s) => s.time);
  const last = times.reduce((a, b) => Math.max(a, b), 0);
  const p = plan(shots, effects, last + 1 / FPS);
  const { width, height } = sizeOf(track.width, track.height, look.most);
  // A font is read when it is first used, which is too late here.
  await document.fonts.load(fontOf(look, 40), Object.values(effects).map((e) => e.text ?? "").join("")).catch(() => {});
  const c = document.createElement("canvas");
  Object.assign(c, { width, height });
  const g = c.getContext("2d", { alpha: false })!;

  // The level says how many blocks of 16 pixels a player has to take in a second.
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const codec = blocks <= 8704 ? "avc1.64002a" : blocks <= 16384 ? "avc1.640033" : "avc1.640034";
  const bitrate = Math.round(Math.max(8, 16 * (width * height) / (1920 * 1080)) * 1e6);
  const samples: Written[] = [];
  let parts: Uint8Array[] = [head()];
  const first = parts[0].length;
  let avcC: Uint8Array | null = null;
  let failed: unknown;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      parts.push(data);
      samples.push({ size: data.length, key: chunk.type === "key" });
      const d = meta?.decoderConfig?.description;
      if (d) avcC = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength).slice() : new Uint8Array(d as ArrayBuffer).slice();
    },
    error: (e) => { failed = e; },
  });
  const waiting: VideoFrame[] = [];
  let shown: VideoFrame | null = null;
  try {
    encoder.configure({ codec, width, height, framerate: FPS, bitrate, bitrateMode: "variable", hardwareAcceleration, avc: { format: "avc" } });
    await invoke("film_begin", { raw });
    const save = async () => {
      const now = parts;
      parts = [];
      if (now.length) await invoke("film_write", new Uint8Array(await new Blob(now as BlobPart[]).arrayBuffer()));
    };
    let n = 0;
    /** Show what is there until the filmed video goes on. */
    const until = async (source: number) => {
      while (shown && n / FPS < p.seconds - 1e-6 && toSource(p, n / FPS) < source - 0.002) {
        if (stopped()) throw new Stopped();
        while (encoder.encodeQueueSize > 8 && !failed) await taken(encoder);
        if (failed) throw failed;
        draw(g, shown, { width: track.width, height: track.height }, p, look, n / FPS);
        const picture = new VideoFrame(c, { timestamp: Math.round((n * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
        encoder.encode(picture, { keyFrame: n % (2 * FPS) === 0 });
        picture.close();
        if (++n % 30 === 0) progress(n / FPS / p.seconds);
        if (n % 120 === 0) await save();
      }
    };
    const drain = async () => {
      for (let f = waiting.shift(); f; f = waiting.shift()) {
        await until(f.timestamp / 1e6);
        shown?.close();
        shown = f;
      }
    };
    await play(raw, track, groups(track.samples), (frame) => { waiting.push(frame.clone()); }, () => false, drain);
    await until(Infinity);
    await encoder.flush();
    if (failed || !avcC) throw failed ?? new Error("the encoder gave no description");
    parts.push(tail({ width, height, fps: FPS, avcC, samples, first }));
    await save();
    const pictures = samples.reduce((sum, s) => sum + s.size, 0);
    await invoke("film_end", { at: first - 16, patch: [...length(pictures)] });
    return n / FPS;
  } finally {
    (shown as VideoFrame | null)?.close();
    waiting.forEach((f) => f.close());
    if (encoder.state !== "closed") encoder.close();
  }
}
