// What is laid over the video of a promo: where the picture goes closer, what is highlighted
// and what is written. The video itself stays as it was filmed, so all of it can be changed
// later, by the user or an agent. The editor and the finished video draw with the same code.
import { WHOLE, closer, held, partly, toward, type Box, type View } from "./camera";

/** One thing that was done on the page. Times are in seconds of the video as it was filmed. */
export interface Shot {
  text: string;
  do: string;
  /** The mouse sets off. */
  from: number;
  /** It is there, right before it clicks. */
  at: number;
  /** The page has answered. */
  done: number;
  /** What it was done to, in parts of the page from 0 to 1. */
  box?: Box;
  /** The page was scrolled to it, from then on. */
  far?: number;
  /** What the page changed. */
  changed?: Box;
  /** Another page, or another part of it. */
  moved?: true;
}

/** What someone chose for a shot. What is not here is as the rules have it. */
export interface Effect {
  /** 1 is the whole page. */
  zoom?: number;
  light?: true;
  text?: string;
  /** An agent leaves it as it is. */
  by?: "user";
}
export type Effects = Record<number, Effect>;

/** How the words and the highlights of a promo look. */
export interface Look {
  /** The middle of the words, in parts of the picture from 0 to 1. Null is next to what the step uses. */
  at: { x: number; y: number } | null;
  font: string;
  /** In pixels of a picture that is 1920 wide. */
  size: number;
  text: string;
  back: string;
  light: string;
  /** The longer side of the finished video, at most. 0 is as large as it was filmed. */
  most: number;
}
export const LOOK: Look = { at: null, font: "Segoe UI", size: 38, text: "#ffffff", back: "#1c1634", light: "#7c5cff", most: 1920 };
/** Inter and JetBrains Mono come with the app, the others with Windows. */
export const FONTS = ["Segoe UI", "Inter", "Arial", "Verdana", "Trebuchet MS", "Georgia", "Impact", "JetBrains Mono"];
export const SIZES = [[1280, "720p"], [1920, "1080p"], [2560, "1440p"], [0, "As filmed"]] as const;
export const PLACES = {
  "top left": { x: 0, y: 0 }, top: { x: 0.5, y: 0 }, "top right": { x: 1, y: 0 },
  middle: { x: 0.5, y: 0.5 },
  "bottom left": { x: 0, y: 1 }, bottom: { x: 0.5, y: 1 }, "bottom right": { x: 1, y: 1 },
};
export const fontOf = ({ font }: Look, px: number) => `600 ${px}px "${font}", ${font === "Inter" || font === "JetBrains Mono" ? `"${font} Variable", ` : ""}"Segoe UI", system-ui, sans-serif`;

/** The part that stays, in seconds of the video as it was filmed. */
export interface Cut {
  from: number;
  to: number;
}

interface Move {
  at: number;
  for: number;
  from: View;
  to: View;
}
interface Mark {
  shot: number;
  box: Box;
  light: boolean;
  text: string;
  from: number;
  to: number;
}
export interface Plan {
  /** Of the finished video, as all times here but `source` of a hold. */
  seconds: number;
  moves: Move[];
  marks: Mark[];
  /** The picture stands still, so that there is time to read. */
  holds: { source: number; at: number; for: number }[];
}

const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);

/** How long it has to be there to be seen, or read. */
const reading = (text: string) => (text ? Math.min(5, 1 + text.split(/\s+/).length * 0.3) : 1);

export function toOut(p: Pick<Plan, "holds">, source: number): number {
  return p.holds.reduce((t, h) => (h.source < source ? t + h.for : t), source);
}
export function toSource(p: Pick<Plan, "holds">, out: number): number {
  let before = 0;
  for (const h of p.holds) {
    if (out <= h.at) break;
    if (out < h.at + h.for) return h.source;
    before += h.for;
  }
  return out - before;
}

export function plan(shots: Shot[], effects: Effects, seconds: number): Plan {
  const marks: (Mark & { hold: number })[] = [];
  shots.forEach((s, i) => {
    const { light = false, text = "" } = effects[i] ?? {};
    if (!s.box || (!light && !text)) return;
    // A click takes away what was clicked, so before it. What was typed is seen after.
    const click = s.do.endsWith("click");
    const next = shots[i + 1];
    const from = click ? s.from + 0.15 : s.at;
    const to = Math.min(seconds, Math.max(from + 0.05, click ? s.at - 0.03 : next ? next.far ?? next.from : Math.max(s.done, seconds - 1.5)));
    if (from >= seconds) return;
    marks.push({ shot: i, box: s.box, light, text, from, to, hold: Math.max(0, reading(text) - (to - from)) });
  });
  const holds: Plan["holds"] = [];
  let longer = 0;
  for (const m of marks) {
    if (m.hold < 0.1) continue;
    holds.push({ source: m.to, at: m.to + longer, for: m.hold });
    longer += m.hold;
  }
  const out = (t: number) => toOut({ holds }, t);

  const moves: Move[] = [];
  let view = WHOLE;
  const go = (at: number, long: number, to: View) => {
    if (to.x === view.x && to.y === view.y && to.z === view.z) return;
    moves.push({ at, for: long, from: viewAt({ moves }, at), to });
    view = to;
  };
  shots.forEach((s, i) => {
    const z = effects[i]?.zoom;
    if (s.far !== undefined) go(out(s.far), 0.5, WHOLE);
    if (s.box) go(out(s.from), 0.55, z === undefined ? toward(view, s.box) : z <= 1 ? WHOLE : closer(s.box, z));
    else if (s.moved) go(out(s.from), 0.5, WHOLE);
    if (s.moved || (s.changed && view.z > 1 && !partly(view, s.changed))) go(out(s.done), 0.5, WHOLE);
  });
  const end = seconds + longer;
  if (shots.length) go(Math.max(out(shots[shots.length - 1].done), end - 1.6), 0.6, WHOLE);
  return { seconds: end, moves, holds, marks: marks.map(({ hold, ...m }) => ({ ...m, from: out(m.from), to: out(m.to) + (hold < 0.1 ? 0 : hold) })) };
}

export function viewAt({ moves }: Pick<Plan, "moves">, at: number): View {
  let now: Move | undefined;
  for (const m of moves) if (m.at <= at) now = m;
  if (!now) return WHOLE;
  const part = ease(Math.min(1, (at - now.at) / now.for));
  const mix = (a: number, b: number) => a + (b - a) * part;
  return held({ x: mix(now.from.x, now.to.x), y: mix(now.from.y, now.to.y), z: mix(now.from.z, now.to.z) });
}

type Canvas = CanvasRenderingContext2D;

function lines(g: Canvas, text: string, most: number): string[] {
  const all: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const longer = line ? `${line} ${word}` : word;
    if (line && g.measureText(longer).width > most) {
      all.push(line);
      line = word;
    } else line = longer;
  }
  return [...all, line];
}

/** The picture at this moment of the finished video. Returns where words are in it. */
export function draw(g: Canvas, picture: CanvasImageSource, from: { width: number; height: number }, p: Plan, look: Look, at: number): Box | null {
  let words: Box | null = null;
  const { width: W, height: H } = g.canvas;
  const v = viewAt(p, at);
  const [w, h] = [from.width / v.z, from.height / v.z];
  g.imageSmoothingQuality = "high";
  g.drawImage(picture, v.x * from.width - w / 2, v.y * from.height - h / 2, w, h, 0, 0, W, H);
  for (const m of p.marks) {
    if (at < m.from || at > m.to) continue;
    const unit = Math.max(W, H) / 1920;
    const pad = 7 * unit;
    const x = ((m.box.x - v.x) * v.z + 0.5) * W - pad;
    const y = ((m.box.y - v.y) * v.z + 0.5) * H - pad;
    const [bw, bh] = [m.box.width * v.z * W + 2 * pad, m.box.height * v.z * H + 2 * pad];
    g.save();
    g.globalAlpha = Math.min(1, (at - m.from) / 0.2, Math.max(0, m.to - at) / 0.15);
    if (m.light) {
      g.beginPath();
      g.rect(0, 0, W, H);
      g.roundRect(x, y, bw, bh, 12 * unit);
      g.fillStyle = "rgba(10, 14, 28, 0.45)";
      g.fill("evenodd");
      g.beginPath();
      g.roundRect(x, y, bw, bh, 12 * unit);
      g.strokeStyle = look.light;
      g.lineWidth = 4 * unit;
      g.stroke();
    }
    if (m.text) {
      const size = look.size * unit;
      g.font = fontOf(look, size);
      g.textBaseline = "middle";
      const all = lines(g, m.text, Math.min(W * 0.8, 20 * size));
      const [tw, th] = [Math.max(...all.map((l) => g.measureText(l).width)) + 44 * unit, all.length * size * 1.3 + 26 * unit];
      const edge = 24 * unit;
      const gap = 16 * unit;
      const below = y + bh + gap + th < H - edge;
      const within = (v: number, long: number, all: number) => Math.max(edge, Math.min(all - long - edge, v));
      const tx = within(look.at ? look.at.x * W - tw / 2 : x + bw / 2 - tw / 2, tw, W);
      const ty = look.at ? within(look.at.y * H - th / 2, th, H) : below ? y + bh + gap : Math.max(edge, y - gap - th);
      words = { x: tx / W, y: ty / H, width: tw / W, height: th / H };
      g.shadowColor = "rgba(0, 0, 0, 0.35)";
      g.shadowBlur = 24 * unit;
      g.beginPath();
      g.roundRect(tx, ty, tw, th, 14 * unit);
      g.fillStyle = look.back;
      g.fill();
      g.shadowColor = "transparent";
      g.fillStyle = look.text;
      all.forEach((l, i) => g.fillText(l, tx + 22 * unit, ty + 13 * unit + size * 1.3 * (i + 0.5)));
    }
    g.restore();
  }
  return words;
}

/** The size of the finished video. */
export function sizeOf(width: number, height: number, most: number): { width: number; height: number } {
  const shrink = Math.min(1, (most || 4096) / Math.max(width, height));
  return { width: 2 * Math.round((width * shrink) / 2), height: 2 * Math.round((height * shrink) / 2) };
}
