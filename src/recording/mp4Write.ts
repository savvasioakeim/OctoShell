// Puts encoded pictures (H.264) in an MP4: the counterpart of mp4.ts, for a video that
// OctoShell drew itself. Pictures only, in the order they are shown.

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

/** What comes after them. `first` is where the first one is in the file. */
export function tail(o: { width: number; height: number; fps: number; avcC: Uint8Array; samples: Written[]; first: number }): Uint8Array {
  const { width, height, fps, samples } = o;
  const n = samples.length;
  const seconds = Math.round((n / fps) * 1000);
  const visual = join([new Uint8Array(6), half(1), new Uint8Array(16), half(width, height), words(0x480000, 0x480000, 0), half(1), new Uint8Array(32), half(24, 0xffff)]);
  // 1, 1, 1: the colors of HD video, in the usual range.
  const colr = box("colr", text("nclx"), half(1, 1, 1), Uint8Array.of(0));
  const stbl = box("stbl",
    box("stsd", words(0, 1), box("avc1", visual, box("avcC", o.avcC), colr)),
    box("stts", words(0, 1, n, 1)),
    box("stss", words(0, samples.filter((s) => s.key).length, ...samples.flatMap((s, i) => (s.key ? [i + 1] : [])))),
    box("stsc", words(0, 1, 1, n, 1)),
    box("stsz", words(0, 0, n, ...samples.map((s) => s.size))),
    box("co64", words(0, 1), wide(o.first)));
  const minf = box("minf", box("vmhd", words(1, 0, 0)), box("dinf", box("dref", words(0, 1), box("url ", words(1)))), stbl);
  const mdia = box("mdia", box("mdhd", words(0, 0, 0, fps, n), half(0x55c4, 0)), box("hdlr", words(0, 0), text("vide"), words(0, 0, 0), text("video\0")), minf);
  const tkhd = box("tkhd", words(3, 0, 0, 1, 0, seconds, 0, 0, 0, 0), MATRIX, words(width * 0x10000, height * 0x10000));
  const mvhd = box("mvhd", words(0, 0, 0, 1000, seconds, 0x10000, 0x1000000, 0, 0), MATRIX, words(0, 0, 0, 0, 0, 0, 2));
  return box("moov", mvhd, box("trak", tkhd, mdia));
}
