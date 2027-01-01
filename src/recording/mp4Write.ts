// Puts encoded pictures (H.264) in an MP4: the counterpart of mp4.ts, for a video that
// OctoShell drew itself, in the order they are shown, and a sound that is copied.

export interface Written {
  size: number;
  key: boolean;
}

const text = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function join(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}
/** Numbers of four bytes each. */
function words(...n: number[]): Uint8Array {
  const b = new Uint8Array(n.length * 4);
  n.forEach((v, i) => new DataView(b.buffer).setUint32(i * 4, v));
  return b;
}
const half = (...n: number[]) => Uint8Array.from(n.flatMap((v) => [(v >> 8) & 255, v & 255]));
const box = (type: string, ...parts: Uint8Array[]) => join([words(8 + parts.reduce((n, p) => n + p.length, 0)), text(type), ...parts]);
const wide = (n: number) => words(Math.floor(n / 2 ** 32), n % 2 ** 32);
const MATRIX = words(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** What comes before the pictures. How long they are together is told at the end: `length`. */
export const head = (): Uint8Array => join([box("ftyp", text("isom"), words(0x200), text("isomiso2avc1mp41")), length(0)]);
/** The last 16 bytes of `head`, once all pictures are there. */
export const length = (pictures: number): Uint8Array => join([words(1), text("mdat"), wide(16 + pictures)]);

/** Samples that lie next to each other in the file. */
export interface Chunk {
  at: number;
  count: number;
}
export interface WrittenSound {
  stsd: Uint8Array;
  timescale: number;
  samples: { size: number; ticks: number }[];
  chunks: Chunk[];
}

/** The tables that say where samples are. */
function places(sizes: number[], chunks: Chunk[]): Uint8Array[] {
  const runs = chunks.flatMap((c, i) => (i && chunks[i - 1].count === c.count ? [] : [i + 1, c.count, 1]));
  return [
    box("stsc", words(0, runs.length / 3, ...runs)),
    box("stsz", words(0, 0, sizes.length, ...sizes)),
    box("co64", words(0, chunks.length), ...chunks.map((c) => wide(c.at))),
  ];
}

/** What comes after them. */
export function tail(o: { width: number; height: number; fps: number; avcC: Uint8Array; samples: Written[]; chunks: Chunk[]; sound?: WrittenSound }): Uint8Array {
  const { width, height, fps, samples, sound } = o;
  const n = samples.length;
  const dinf = box("dinf", box("dref", words(0, 1), box("url ", words(1))));
  const trak = (id: number, ms: number, timescale: number, ticks: number, kind: string, header: Uint8Array, stbl: Uint8Array[]) => box("trak",
    box("tkhd", words(3, 0, 0, id, 0, ms, 0, 0, 0, kind === "soun" ? 0x1000000 : 0), MATRIX, kind === "soun" ? words(0, 0) : words(width * 0x10000, height * 0x10000)),
    box("mdia", box("mdhd", words(0, 0, 0, timescale, ticks), half(0x55c4, 0)), box("hdlr", words(0, 0), text(kind), words(0, 0, 0), text(`${kind}\0`)),
      box("minf", header, dinf, box("stbl", ...stbl))));

  const visual = join([new Uint8Array(6), half(1), new Uint8Array(16), half(width, height), words(0x480000, 0x480000, 0), half(1), new Uint8Array(32), half(24, 0xffff)]);
  // 1, 1, 1: the colors of HD video, in the usual range.
  const colr = box("colr", text("nclx"), half(1, 1, 1), Uint8Array.of(0));
  const seconds = Math.round((n / fps) * 1000);
  const traks = [trak(1, seconds, fps, n, "vide", box("vmhd", words(1, 0, 0)), [
    box("stsd", words(0, 1), box("avc1", visual, box("avcC", o.avcC), colr)),
    box("stts", words(0, 1, n, 1)),
    box("stss", words(0, samples.filter((s) => s.key).length, ...samples.flatMap((s, i) => (s.key ? [i + 1] : [])))),
    ...places(samples.map((s) => s.size), o.chunks),
  ])];
  let longest = seconds;
  if (sound?.samples.length) {
    const ticks = sound.samples.reduce((sum, s) => sum + s.ticks, 0);
    const ms = Math.round((ticks / sound.timescale) * 1000);
    const runs: number[][] = [];
    for (const s of sound.samples) {
      const run = runs[runs.length - 1];
      if (run?.[1] === s.ticks) run[0]++;
      else runs.push([1, s.ticks]);
    }
    longest = Math.max(longest, ms);
    traks.push(trak(2, ms, sound.timescale, ticks, "soun", box("smhd", words(0, 0)), [
      box("stsd", sound.stsd),
      box("stts", words(0, runs.length, ...runs.flat())),
      ...places(sound.samples.map((s) => s.size), sound.chunks),
    ]));
  }
  const mvhd = box("mvhd", words(0, 0, 0, 1000, longest, 0x10000, 0x1000000, 0, 0), MATRIX, words(0, 0, 0, 0, 0, 0, traks.length + 1));
  return box("moov", mvhd, ...traks);
}
