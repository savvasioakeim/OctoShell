// How the words and highlights of a promo look: the same fields for one video and for new ones.
import { useEffect, useRef } from "react";
import { FONTS, LOOK, PLACES, SIZES, draw, type Look } from "./film";
import { WHOLE, type Box } from "./camera";

const FIELD = "min-w-0 rounded-md border border-edge bg-well px-2 py-1 text-xs text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent";
const ROW = "flex min-h-7 items-center justify-between gap-3 text-xs text-muted";
const LINK = "text-xs text-muted underline-offset-2 transition-colors hover:text-gray-100 hover:underline";
const upper = (s: string) => s[0].toUpperCase() + s.slice(1);

export function LookFields({ look, onChange }: { look: Look; onChange: (look: Look) => void }) {
  const set = (patch: Partial<Look>) => onChange({ ...look, ...patch });
  const { at } = look;
  const place = !at ? "near" : Object.entries(PLACES).find(([, p]) => p.x === at.x && p.y === at.y)?.[0] ?? "own";
  return (
    <div className="flex flex-col gap-2">
      <label className={ROW}>Where the text is
        <select value={place} onChange={(e) => e.target.value !== "own" && set({ at: e.target.value === "near" ? null : PLACES[e.target.value as keyof typeof PLACES] })} className={FIELD}>
          <option value="near">Next to the step</option>
          {Object.keys(PLACES).map((p) => <option key={p} value={p}>{upper(p)}</option>)}
          {place === "own" && <option value="own">Where you put it</option>}
        </select>
      </label>
      <label className={ROW}>Font
        <select value={look.font} onChange={(e) => set({ font: e.target.value })} className={FIELD}>
          {FONTS.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
      </label>
      <label className={ROW}>Text size
        <span className="flex items-center gap-2">
          <input type="range" aria-label="Text size" min={20} max={90} step={2} value={look.size} onChange={(e) => set({ size: Number(e.target.value) })} className="w-28 accent-accent" />
          <span className="w-5 text-right tabular-nums text-gray-100">{look.size}</span>
        </span>
      </label>
      {([["text", "Text colour"], ["back", "Behind the text"], ["light", "Highlight colour"]] as const).map(([key, name]) => (
        <label key={key} className={ROW}>{name}
          <input type="color" aria-label={name} value={look[key]} onChange={(e) => set({ [key]: e.target.value })} className="h-7 w-12 cursor-pointer rounded-md border border-edge bg-well p-0.5" />
        </label>
      ))}
      <label className={ROW}>Resolution
        <select value={look.most} onChange={(e) => set({ most: Number(e.target.value) })} className={FIELD}>
          {SIZES.map(([n, name]) => <option key={n} value={n}>{name}</option>)}
        </select>
      </label>
      <p className="text-xs leading-relaxed text-muted">Never larger than it was filmed, which is as large as your screen allows.</p>
      {JSON.stringify(look) !== JSON.stringify(LOOK) && <button onClick={() => onChange(LOOK)} className={`self-start ${LINK}`}>As it was at first</button>}
    </div>
  );
}

/** Lets the words in a canvas be dragged to another place. `words` is where they were drawn last,
 *  `drag` where they are on the way. */
export function useDrag(onPlace: (at: NonNullable<Look["at"]>) => void) {
  const words = useRef<Box | null>(null);
  const drag = useRef<Look["at"]>(null);
  const grip = useRef<{ x: number; y: number } | null>(null);
  const spot = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const on = (p: { x: number; y: number }) => {
    const w = words.current;
    return !!w && p.x >= w.x && p.x <= w.x + w.width && p.y >= w.y && p.y <= w.y + w.height;
  };
  const drop = () => {
    if (drag.current) onPlace(drag.current);
    grip.current = drag.current = null;
  };
  return {
    words,
    drag,
    handlers: {
      onPointerDown: (e: React.PointerEvent) => {
        const p = spot(e);
        const w = words.current;
        if (e.button !== 0 || !w || !on(p)) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        grip.current = { x: p.x - w.x - w.width / 2, y: p.y - w.y - w.height / 2 };
      },
      onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
        const p = spot(e);
        if (!grip.current) {
          e.currentTarget.style.cursor = on(p) ? "move" : "";
          return;
        }
        const round = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
        drag.current = { x: round(p.x - grip.current.x), y: round(p.y - grip.current.y) };
      },
      onPointerUp: drop,
      onPointerCancel: () => { grip.current = drag.current = null; },
    },
  };
}

const PAGE = { width: 1920, height: 1080 };
const SAMPLE = { seconds: 9, moves: [{ at: -9, for: 1, from: WHOLE, to: WHOLE }], holds: [], marks: [{ shot: 0, box: { x: 0.54, y: 0.35, width: 0.16, height: 0.07 }, light: true, text: "This is how it will look", from: -9, to: 18 }] };

/** A page that is no one's, to see a look on. */
function samplePage(): HTMLCanvasElement {
  const c = Object.assign(document.createElement("canvas"), PAGE);
  const g = c.getContext("2d")!;
  const box = (colour: string, x: number, y: number, w: number, h: number, r = 14) => {
    g.fillStyle = colour;
    g.beginPath();
    g.roundRect(x, y, w, h, r);
    g.fill();
  };
  box("#f4f6fa", 0, 0, 1920, 1080, 0);
  box("#ffffff", 0, 0, 1920, 96, 0);
  box("#2f3b52", 60, 34, 190, 28);
  for (let i = 0; i < 4; i++) box("#d5dbe6", 1200 + i * 170, 38, 120, 20);
  box("#ffffff", 200, 170, 1520, 780, 24);
  box("#2f3b52", 280, 240, 420, 36);
  for (let i = 0; i < 4; i++) {
    box("#d5dbe6", 280, 340 + i * 130, 160, 18);
    box("#eef1f6", 280, 372 + i * 130, 700, 62);
  }
  box("#2563eb", 1037, 378, 307, 76);
  box("#ffffff", 1110, 406, 160, 20);
  for (let i = 0; i < 5; i++) box("#e3e8f0", 1037, 540 + i * 60, 560 - (i % 3) * 90, 22);
  return c;
}

/** The look on a sample page. The words can be dragged. */
export function LookSample({ look, onChange }: { look: Look; onChange: (look: Look) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const now = useRef(look);
  now.current = look;
  const { words, drag, handlers } = useDrag((at) => onChange({ ...now.current, at }));
  useEffect(() => {
    const page = samplePage();
    const g = canvas.current!.getContext("2d", { alpha: false })!;
    let before = "";
    let frame = 0;
    // A font comes in later than it is asked for.
    const read = () => { before = ""; };
    document.fonts.addEventListener("loadingdone", read);
    const tick = () => {
      const l = drag.current ? { ...now.current, at: drag.current } : now.current;
      const key = JSON.stringify(l);
      if (key !== before) {
        before = key;
        words.current = draw(g, page, PAGE, SAMPLE, l, 1);
      }
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => { cancelAnimationFrame(frame); document.fonts.removeEventListener("loadingdone", read); };
  }, []);
  return <canvas ref={canvas} {...PAGE} {...handlers} role="img" aria-label="How it will look" className="w-full touch-none rounded-lg border border-edge" />;
}
