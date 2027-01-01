// Writes the finished video of a promo: each picture of the filmed one, with what film.ts draws
// over it, encoded by the webview itself. Also a part of any other video, with its sound.
import { invoke } from "@tauri-apps/api/core";
import { LOOK, draw, fontOf, plan, sizeOf, toOut, toSource, type Cut, type Effects, type Look, type Shot } from "./film";
import { bytes, groups, play } from "./frames";
import { readSound, readTrack } from "./mp4";
import { head, length, tail, type Chunk, type Written, type WrittenSound } from "./mp4Write";

const FPS = 60;
/** Until it has taken in a picture. Not by the clock, which is slow in a window behind others. */
const taken = (encoder: VideoEncoder) => new Promise<void>((ok, no) => {
  const stuck = setTimeout(() => no(new Error("the video encoder stopped answering")), 10_000);
  encoder.ondequeue = () => { clearTimeout(stuck); ok(); };
});
export class Stopped extends Error {}

export interface Making {
  raw: string;
  shots: Shot[];
  effects: Effects;
  look?: Look;
  cut?: Cut;
  /** Not a promo: nothing is laid over it, and its sound stays. */
  plain?: true;
}

/** Next to it, as `<name> promo.mp4` or `<name> cut.mp4`. Returns how long it is, in seconds. */
export async function makeFilm(film: Making, progress: (part: number) => void, stopped: () => boolean): Promise<number> {
  try {
    return await write(film, "prefer-hardware", progress, stopped);
  } catch (e) {
    if (e instanceof Stopped) throw e;
    // A graphics card that says it can and then can't.
    return write(film, "prefer-software", progress, stopped);
  }
}

async function write({ raw, shots, effects, look = LOOK, cut, plain }: Making, hardwareAcceleration: HardwareAcceleration, progress: (part: number) => void, stopped: () => boolean): Promise<number> {
  if (!/\.(mp4|m4v|mov)$/i.test(raw)) throw new Error("only MP4 videos can be changed here");
  const read = (at: number, size: number) => bytes(raw, at, size);
  const track = await readTrack(read);
  const times = track.samples.map((s) => s.time);
  const last = times.reduce((a, b) => Math.max(a, b), 0);
  const p = plan(shots, effects, last + 1 / FPS);
  const begin = Math.round(toOut(p, cut?.from ?? 0) * FPS);
  const end = cut ? Math.min(p.seconds, toOut(p, cut.to)) : p.seconds;
  const { width, height } = sizeOf(track.width, track.height, plain ? 0 : look.most);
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
  let parts: Uint8Array[] = [];
  const first = head().length;
  let size = first;
  const chunks: Chunk[] = [];
  const from = begin / FPS;
  const heard = plain ? await readSound(read) : null;
  const sound: WrittenSound | undefined = heard ? { stsd: heard.stsd, timescale: heard.timescale, samples: [], chunks: [] } : undefined;
  const sounds = heard?.samples.filter((s) => s.time + s.ticks / heard.timescale / 2 >= from && s.time < end) ?? [];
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
    await invoke("film_begin", { raw, cut: !!plain });
    const put = async (now: Uint8Array[]) => {
      const all = new Uint8Array(await new Blob(now as BlobPart[]).arrayBuffer());
      await invoke("film_write", all);
      size += all.length;
    };
    await invoke("film_write", head());
    /** The pictures that are ready, and then the sound up to there. */
    const save = async (until: number) => {
      const now = parts;
      parts = [];
      if (now.length) {
        chunks.push({ at: size, count: now.length });
        await put(now);
      }
      const next: typeof sounds = [];
      while (sounds.length && sounds[0].time < until) next.push(sounds.shift()!);
      if (!next.length) return;
      const data: Uint8Array[] = [];
      for (let i = 0; i < next.length; ) {
        // Those that lie next to each other at once.
        let k = i + 1;
        while (k < next.length && next[k].at === next[k - 1].at + next[k - 1].size) k++;
        data.push(await read(next[i].at, next[k - 1].at + next[k - 1].size - next[i].at));
        i = k;
      }
      sound!.chunks.push({ at: size, count: next.length });
      sound!.samples.push(...next);
      await put(data);
    };
    let n = begin;
    /** Show what is there until the filmed video goes on. */
    const until = async (source: number) => {
      while (shown && n / FPS < end - 1e-6 && toSource(p, n / FPS) < source - 0.002) {
        if (stopped()) throw new Stopped();
        while (encoder.encodeQueueSize > 8 && !failed) await taken(encoder);
        if (failed) throw failed;
        draw(g, shown, { width: track.width, height: track.height }, p, look, n / FPS);
        const picture = new VideoFrame(c, { timestamp: Math.round(((n - begin) * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
        encoder.encode(picture, { keyFrame: (n - begin) % (2 * FPS) === 0 });
        picture.close();
        if (++n % 30 === 0) progress((n / FPS - from) / (end - from));
        if (n % 120 === 0) await save(n / FPS);
      }
    };
    const drain = async () => {
      for (let f = waiting.shift(); f; f = waiting.shift()) {
        await until(f.timestamp / 1e6);
        shown?.close();
        shown = f;
      }
    };
    // Only what is needed: a picture can be decoded from the last one before it that stands alone.
    const all = groups(track.samples);
    const [low, high] = [toSource(p, from), toSource(p, end)];
    const needed = all.filter((group, i) => group[0].time <= high && (all[i + 1]?.[0].time ?? Infinity) > low);
    await play(raw, track, needed, (frame) => { waiting.push(frame.clone()); }, () => false, drain);
    await until(Infinity);
    await encoder.flush();
    if (failed || !avcC) throw failed ?? new Error("the encoder gave no description");
    await save(Infinity);
    const inside = size - first;
    await put([tail({ width, height, fps: FPS, avcC, samples, chunks, sound })]);
    await invoke("film_end", { at: first - 16, patch: [...length(inside)] });
    return n / FPS - from;
  } finally {
    (shown as VideoFrame | null)?.close();
    waiting.forEach((f) => f.close());
    if (encoder.state !== "closed") encoder.close();
  }
}
