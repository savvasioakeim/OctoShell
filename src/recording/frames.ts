// A recording, frame by frame, for an agent that can only look at pictures: which moments the
// picture changed, and the pictures of those moments.
import { invoke } from "@tauri-apps/api/core";
import { readTrack, type Sample, type Track } from "./mp4";

const MAX_PICTURES = 24;
/** Changes closer than this are one. */
const GAP = 0.1;
/** The agent's question waits for 90 s at most. */
const PATIENCE_MS = 55_000;
const COMPARE_WIDTH = 480;

export interface Ask {
  from?: number;
  to?: number;
  /** A picture every so many milliseconds, instead of where something changed. */
  every?: number;
}

interface Change {
  from: number;
  to: number;
  frames: number;
  /** The most of the picture that changed at once, in percent. */
  most: number;
}

export interface Answer {
  size: string;
  seconds: number;
  frames_per_second: number;
  looked_at: { from: number; to: number; frames: number };
  changes?: Change[];
  overview: string;
  pictures: { at: number; clock: string; file: string }[];
  note?: string;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
export const bytes = async (path: string, from: number, size: number) => new Uint8Array(await invoke<ArrayBuffer>("clip_bytes", { path, from, size }));

/** From one that needs no other to the one before the next such. */
export function groups(samples: Sample[]): Sample[][] {
  const all: Sample[][] = [];
  for (const s of samples) {
    if (s.key || !all.length) all.push([]);
    all[all.length - 1].push(s);
  }
  return all;
}

/** Show every frame of these groups, in order. It is gone when `each` returns. */
export async function play(path: string, track: Track, chosen: Sample[][], each: (frame: VideoFrame, time: number) => void, over: () => boolean = () => false, rest?: () => Promise<void>): Promise<void> {
  let failed: unknown;
  let wake = () => {};
  /** Until it has shown or taken in something. */
  const news = () => new Promise<void>((ok, no) => {
    const stuck = setTimeout(() => no(new Error("the video decoder stopped answering")), 10_000);
    wake = () => { clearTimeout(stuck); ok(); };
  });
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        if (!failed) each(frame, frame.timestamp / 1e6);
      } catch (e) {
        failed = e;
      } finally {
        frame.close();
        wake();
      }
    },
    error: (e) => { failed = e; wake(); },
  });
  decoder.ondequeue = () => wake();
  try {
    decoder.configure({ codec: track.codec, description: track.description });
    for (const group of chosen) {
      for (let i = 0; i < group.length; ) {
        // A few megabytes at a time: a long recording is not held whole.
        let end = i, until = 0;
        const start = group[i].at;
        while (end < group.length && group[end].at + group[end].size - start < 8e6) until = Math.max(until, group[end].at + group[end++].size);
        if (end === i) until = start + group[end++].size;
        const data = await bytes(path, start, until - start);
        for (; i < end; i++) {
          // It has room for few pictures, and goes on only when `rest` is done with some.
          for (await rest?.(); decoder.decodeQueueSize > 8 && !failed; await rest?.()) await news();
          if (failed) throw failed;
          if (over()) return;
          const { at, size, key, time } = group[i];
          decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: Math.round(time * 1e6), data: data.subarray(at - start, at - start + size) }));
        }
      }
    }
    let done = false;
    const flushed = decoder.flush().catch((e) => { failed ??= e; }).finally(() => { done = true; wake(); });
    for (await rest?.(); !done; await rest?.()) await news();
    await flushed;
    if (failed) throw failed;
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
}

function canvas(width: number, height: number, options?: CanvasRenderingContext2DSettings) {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return { c, g: c.getContext("2d", options)! };
}

const save = (c: HTMLCanvasElement, name: string) => invoke<string>("save_dropped_file", { name, data: c.toDataURL("image/jpeg", 0.95).split(",")[1] });

/** The frames that differ from the last one that did, so that a slow fade is found too. */
async function differences(path: string, track: Track, chosen: Sample[][], from: number, to: number) {
  const height = Math.max(1, Math.round((COMPARE_WIDTH * track.height) / track.width));
  const { g } = canvas(COMPARE_WIDTH, height, { willReadFrequently: true });
  let before: Uint8ClampedArray | null = null;
  const changed: { time: number; part: number }[] = [];
  let seen = from;
  let frames = 0;
  const end = Date.now() + PATIENCE_MS;
  await play(path, track, chosen, (frame, time) => {
    if (time < from || time > to) return;
    frames++;
    seen = time;
    g.drawImage(frame, 0, 0, COMPARE_WIDTH, height);
    const now = g.getImageData(0, 0, COMPARE_WIDTH, height).data;
    if (before) {
      let n = 0;
      for (let i = 0; i < now.length; i += 4) {
        // More than what compressing the video does to a still picture.
        if (Math.abs(now[i] - before[i]) + Math.abs(now[i + 1] - before[i + 1]) + Math.abs(now[i + 2] - before[i + 2]) > 60) n++;
      }
      if (n < 2) return;
      changed.push({ time, part: (n * 400) / now.length });
    }
    before = now;
  }, () => Date.now() > end);
  return { changed, seen, frames };
}

export async function lookAt(path: string, clock: (at: number) => number, ask: Ask): Promise<Answer> {
  const track = await readTrack((at, size) => bytes(path, at, size));
  const times = track.samples.map((s) => s.time).sort((a, b) => a - b);
  const last = times[times.length - 1];
  const frame = times.length > 1 ? last / (times.length - 1) : 1 / 60;
  const from = Math.max(0, ask.from ?? 0) - frame / 2;
  let to = Math.min(last, ask.to ?? last) + frame / 2;
  let inRange = times.filter((t) => t >= from && t <= to);
  if (!inRange.length) throw new Error(`the video is ${round(last + frame)} seconds long`);
  const all = groups(track.samples);
  const holding = (wanted: number[]) => all.filter((g) => {
    const shown = g.map((s) => s.time);
    const [a, b] = [Math.min(...shown), Math.max(...shown)];
    return wanted.some((t) => t >= a && t <= b);
  });

  let picks: number[] = [];
  let changes: Change[] | undefined;
  let note: string | undefined;
  if (ask.every !== undefined) {
    let next = -Infinity;
    for (const t of inRange) {
      if (t < next - frame / 2) continue;
      if (picks.length === MAX_PICTURES) {
        note = `Only ${MAX_PICTURES} pictures at a time. Go on with from: ${round(t)}.`;
        break;
      }
      picks.push(t);
      next = (next === -Infinity ? t : next) + Math.max(frame, ask.every / 1000);
    }
  } else {
    const { changed, seen, frames } = await differences(path, track, holding(inRange), from, to);
    if (frames < inRange.length) {
      note = `It is long: only the part until ${round(seen)} was looked at. Go on with from: ${round(seen)}.`;
      to = seen;
      inRange = inRange.filter((t) => t <= seen);
    }
    changes = [];
    for (const { time, part } of changed) {
      const now = changes[changes.length - 1];
      if (now && time - now.to <= GAP) {
        now.to = time;
        now.frames++;
        now.most = Math.max(now.most, part);
      } else changes.push({ from: time, to: time, frames: 1, most: part });
    }
    // Each change as it began and as it ended, after how it was at first, and halfway if there is room.
    const room = Math.floor((MAX_PICTURES - 1) / 2);
    const shown = changes.length > room ? [...changes].sort((a, b) => b.most - a.most).slice(0, room) : changes;
    if (shown !== changes) note = `${note ? `${note} ` : ""}There are pictures only of the ${room} biggest changes.`;
    const halfway = shown.length * 3 < MAX_PICTURES ? shown.map((c) => inRange.find((t) => t >= (c.from + c.to) / 2)!) : [];
    picks = [...new Set([inRange[0], ...shown.flatMap((c) => [c.from, c.to]), ...halfway])].sort((a, b) => a - b);
    changes = changes.slice(0, 200).map((c) => ({ from: round(c.from), to: round(c.to), frames: c.frames, most: Math.max(0.01, Math.round(c.most * 100) / 100) }));
  }

  const { width, height } = track;
  const whole = canvas(width, height);
  const columns = Math.min(picks.length, width > height ? 4 : 6);
  const tile = Math.min(width, Math.floor(1560 / columns));
  const high = Math.round((tile * height) / width);
  const LABEL = 22;
  const sheet = canvas(columns * tile, Math.ceil(picks.length / columns) * (high + LABEL));
  sheet.g.fillStyle = "#111";
  sheet.g.fillRect(0, 0, sheet.c.width, sheet.c.height);
  sheet.g.font = "14px monospace";
  sheet.g.fillStyle = "#fff";
  const saving: Promise<string>[] = [];
  await play(path, track, holding(picks), (f, time) => {
    const i = saving.length;
    if (i >= picks.length || Math.abs(time - picks[i]) > frame / 4) return;
    whole.g.drawImage(f, 0, 0, width, height);
    const [x, y] = [(i % columns) * tile, Math.floor(i / columns) * (high + LABEL)];
    sheet.g.fillText(`${time.toFixed(3)} s`, x + 5, y + 16);
    sheet.g.imageSmoothingQuality = "high";
    sheet.g.drawImage(f, x, y + LABEL, tile - 2, high);
    saving.push(save(whole.c, `frame-${time.toFixed(3)}.jpg`));
  });
  const files = await Promise.all(saving);
  return {
    size: `${width}x${height}`,
    seconds: round(last + frame),
    frames_per_second: Math.round(1 / frame),
    looked_at: { from: round(inRange[0]), to: round(inRange[inRange.length - 1]), frames: inRange.length },
    changes,
    overview: await save(sheet.c, "frames.jpg"),
    pictures: files.map((file, i) => ({ at: round(picks[i]), clock: new Date(clock(picks[i])).toISOString(), file })),
    note,
  };
}
