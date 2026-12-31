// Where the picture of a promo looks: `z` times closer, with the middle at x and y, which are
// parts of the page from 0 to 1. Kept free of imports so its tests need nothing installed.

export interface View {
  x: number;
  y: number;
  z: number;
}
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const WHOLE: View = { x: 0.5, y: 0.5, z: 1 };
const CLOSE = 1.6;

const between = (n: number, least: number, most: number) => Math.min(most, Math.max(least, n));

/** Never past the edge of the page. */
export const held = ({ x, y, z }: View): View => ({ x: between(x, 0.5 / z, 1 - 0.5 / z), y: between(y, 0.5 / z, 1 - 0.5 / z), z });

/** Whether all of a part of the page is in the picture, with some room around it. */
export function shows(v: View, b: Box, room = 0): boolean {
  const half = 0.5 / v.z - room / v.z;
  return b.x >= v.x - half && b.x + b.width <= v.x + half && b.y >= v.y - half && b.y + b.height <= v.y + half;
}

/** Whether enough of it is in the picture to see what came of it. */
export function partly(v: View, b: Box): boolean {
  const half = 0.5 / v.z;
  const across = Math.min(b.x + b.width, v.x + half) - Math.max(b.x, v.x - half);
  const down = Math.min(b.y + b.height, v.y + half) - Math.max(b.y, v.y - half);
  return across > 0 && down > 0 && across * down >= Math.min(b.width * b.height * 0.5, 0.1 / v.z ** 2);
}

/** Closer to this part, or as it is when it can be seen well already. */
export function toward(now: View, b: Box): View {
  if (now.z > 1 && shows(now, b, 0.1)) return now;
  const z = between(Math.min(0.7 / Math.max(b.width, 0.01), 0.7 / Math.max(b.height, 0.01)), 1, CLOSE);
  return held({ x: b.x + b.width / 2, y: b.y + b.height / 2, z });
}

/** The way from one to the other, slow at both ends. */
export function way(from: View, to: View, frames: number): View[] {
  return Array.from({ length: frames }, (_, i) => {
    const t = (i + 1) / frames;
    const part = t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
    const mix = (a: number, b: number) => a + (b - a) * part;
    return held({ x: mix(from.x, to.x), y: mix(from.y, to.y), z: mix(from.z, to.z) });
  });
}
