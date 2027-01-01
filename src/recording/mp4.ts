// Where each picture of an MP4 is in the file, as OBS writes them: what a VideoDecoder has to
// be fed. Only H.264, which is what OctoShell asks OBS for.

export interface Sample {
  at: number;
  size: number;
  /** When it is shown, in seconds from the first one. */
  time: number;
  /** It can be decoded without the ones before it. */
  key: boolean;
}

export interface Track {
  codec: string;
  description: Uint8Array;
  width: number;
  height: number;
  /** In the order they are decoded, which is not the order they are shown. */
  samples: Sample[];
}

export type Read = (at: number, size: number) => Promise<Uint8Array>;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function boxes(b: Uint8Array): Map<string, Uint8Array[]> {
  const all = new Map<string, Uint8Array[]>();
  for (let i = 0; i + 8 <= b.length; ) {
    const size = view(b).getUint32(i);
    if (size < 8) break;
    const type = String.fromCharCode(...b.subarray(i + 4, i + 8));
    all.set(type, [...(all.get(type) ?? []), b.subarray(i + 8, i + size)]);
    i += size;
  }
  return all;
}

function inside(b: Uint8Array, ...path: string[]): Uint8Array {
  for (const type of path) {
    const next = boxes(b).get(type)?.[0];
    if (!next) throw new Error(`the video has no ${type}`);
    b = next;
  }
  return b;
}

async function moov(read: Read): Promise<Uint8Array> {
  for (let at = 0; ; ) {
    const head = await read(at, 16);
    if (head.length < 8) throw new Error("the video was not finished");
    const short = view(head).getUint32(0);
    const size = short === 1 && head.length === 16 ? Number(view(head).getBigUint64(8)) : short;
    if (size < 8) throw new Error("the video was not finished");
    if (String.fromCharCode(...head.subarray(4, 8)) === "moov") return (await read(at, size)).subarray(8);
    at += size;
  }
}

/** The entries of a table: runs of a count and a value, one per sample. */
function runs(b: Uint8Array): number[] {
  const v = view(b);
  const all: number[] = [];
  for (let i = 0, n = v.getUint32(4); i < n; i++) {
    const value = v.getInt32(12 + i * 8);
    for (let k = v.getUint32(8 + i * 8); k > 0; k--) all.push(value);
  }
  return all;
}

/** Where each sample of a track is, and how long it lasts. */
function samplesOf(stbl: Uint8Array, timescale: number): { samples: Sample[]; durations: number[] } {
  const table = boxes(stbl);
  const need = (type: string) => inside(stbl, type);
  const stsz = view(need("stsz"));
  const same = stsz.getUint32(4);
  const count = stsz.getUint32(8);
  const wide = table.get("co64")?.[0];
  const chunks = view(wide ?? need("stco"));
  const stsc = view(need("stsc"));
  const durations = runs(need("stts"));
  const shifts = table.has("ctts") ? runs(need("ctts")) : [];
  const stss = table.get("stss")?.[0];
  const keys = stss && new Set(Array.from({ length: view(stss).getUint32(4) }, (_, i) => view(stss).getUint32(8 + i * 4) - 1));

  const samples: Sample[] = [];
  let ticks = 0;
  for (let chunk = 0, run = 0; samples.length < count && chunk < chunks.getUint32(4); chunk++) {
    if (run + 1 < stsc.getUint32(4) && stsc.getUint32(8 + (run + 1) * 12) === chunk + 1) run++;
    let at = wide ? Number(chunks.getBigUint64(8 + chunk * 8)) : chunks.getUint32(8 + chunk * 4);
    for (let k = stsc.getUint32(12 + run * 12); k > 0 && samples.length < count; k--) {
      const i = samples.length;
      const size = same || stsz.getUint32(12 + i * 4);
      samples.push({ at, size, time: (ticks + (shifts[i] ?? 0)) / timescale, key: !keys || keys.has(i) });
      at += size;
      ticks += durations[i] ?? 0;
    }
  }
  return { samples, durations };
}

const trakOf = (traks: Uint8Array[], kind: string) => traks.find((t) => String.fromCharCode(...inside(t, "mdia", "hdlr").subarray(8, 12)) === kind);
function scaleOf(trak: Uint8Array): number {
  const mdhd = inside(trak, "mdia", "mdhd");
  return view(mdhd).getUint32(mdhd[0] === 1 ? 20 : 12);
}

export async function readTrack(read: Read): Promise<Track> {
  const traks = boxes(await moov(read)).get("trak") ?? [];
  const trak = trakOf(traks, "vide");
  if (!trak) throw new Error("the video has no picture");
  const stbl = inside(trak, "mdia", "minf", "stbl");
  const need = (type: string) => inside(stbl, type);

  const entry = need("stsd").subarray(8);
  if (String.fromCharCode(...entry.subarray(4, 8)) !== "avc1") throw new Error("only H.264 videos can be read frame by frame");
  const description = inside(entry.subarray(86), "avcC");
  const codec = `avc1.${[...description.subarray(1, 4)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;

  const { samples } = samplesOf(stbl, scaleOf(trak));
  if (!samples.length) throw new Error("the video is empty");
  const first = samples.reduce((least, s) => Math.min(least, s.time), Infinity);
  // In whole microseconds, as a VideoDecoder gives them back.
  for (const s of samples) s.time = Math.round((s.time - first) * 1e6) / 1e6;
  return { codec, description, width: view(entry).getUint16(32), height: view(entry).getUint16(34), samples };
}

/** The first sound of a video, to be copied as it is. */
export interface Sound {
  /** What a player has to know to play it, as it is in the file. */
  stsd: Uint8Array;
  timescale: number;
  samples: (Sample & { ticks: number })[];
}

export async function readSound(read: Read): Promise<Sound | null> {
  const trak = trakOf(boxes(await moov(read)).get("trak") ?? [], "soun");
  if (!trak) return null;
  const stbl = inside(trak, "mdia", "minf", "stbl");
  const timescale = scaleOf(trak);
  const { samples, durations } = samplesOf(stbl, timescale);
  // An encoder begins with a little that is not to be heard.
  const elst = boxes(boxes(trak).get("edts")?.[0] ?? new Uint8Array()).get("elst")?.[0];
  const skip = elst && elst[0] === 0 && view(elst).getUint32(4) ? Math.max(0, view(elst).getInt32(12)) / timescale : 0;
  return { stsd: inside(stbl, "stsd"), timescale, samples: samples.map((s, i) => ({ ...s, time: s.time - skip, ticks: durations[i] ?? 0 })) };
}
