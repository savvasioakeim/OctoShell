// Cuts a video, and for a promo also what is laid over it, step by step, with the video next to
// it as it will be.
import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { CloseIcon, StartIcon, StopIcon } from "../ui/icons";
import { LOOK, draw, plan, sizeOf, toOut, toSource, type Cut, type Effect, type Look, type Plan } from "./film";
import { LookFields, useDrag } from "./LookFields";
import { isMade, isPromo, recordingStore, useRecording, type Clip, type Film } from "./recordingStore";

const FIELD = "min-w-0 rounded-md border border-edge bg-well px-2 py-1 text-xs text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent";
const ZOOMS = [["", "Automatic"], ["1", "Whole page"], ["1.3", "Close"], ["1.6", "Closer"], ["2", "Very close"]];
const NO_SHOTS: Film["shots"] = [];
const NO_EFFECTS: Film["effects"] = {};
const WHOLE_SIZE: Look = { ...LOOK, most: 0 };
const tenths = (s: number) => `${Math.floor(s / 60)}:${(Math.floor((s % 60) * 10 + 1e-6) / 10).toFixed(1).padStart(4, "0")}`;
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** The least that can stay, in seconds. */
const LEAST = 0.5;

/** The whole video as a bar, with an end to drag on each side. */
function CutBar({ p, cut, onCut, onLook }: { p: Plan; cut?: Cut; onCut: (cut: Cut | undefined) => void; onLook: (out: number) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const from = toOut(p, cut?.from ?? 0);
  const to = cut ? Math.min(p.seconds, toOut(p, cut.to)) : p.seconds;
  const move = (end: "from" | "to", out: number) => {
    const [a, b] = end === "from" ? [Math.min(Math.max(0, out), to - LEAST), to] : [from, Math.max(Math.min(p.seconds, out), from + LEAST)];
    const whole = a < 0.05 && b > p.seconds - 0.05;
    onCut(whole ? undefined : { from: a < 0.05 ? 0 : toSource(p, a), to: toSource(p, b) });
    onLook(end === "from" ? a : Math.max(a, b - 0.05));
  };
  const part = (s: number) => `${(s / p.seconds) * 100}%`;
  return (
    <div ref={bar} className="relative mx-2 h-6 min-w-0 flex-1 rounded-md bg-well">
      <div className="absolute inset-y-0 border-y-2 border-accent bg-accent/20" style={{ left: part(from), right: part(p.seconds - to) }} />
      {([["from", from, "Start"], ["to", to, "End"]] as const).map(([end, at, name]) => (
        <div key={end} role="slider" tabIndex={0} aria-label={name} aria-valuemin={0} aria-valuemax={Math.round(p.seconds * 10) / 10} aria-valuenow={Math.round(at * 10) / 10} aria-valuetext={tenths(at)} title={`${name}: drag to cut`}
          style={{ left: part(at) }}
          className="absolute inset-y-0 w-3 -translate-x-1/2 cursor-ew-resize touch-none rounded-sm bg-accent outline-hidden transition-colors after:absolute after:inset-y-1.5 after:left-1/2 after:w-px after:bg-onaccent focus-visible:ring-2 focus-visible:ring-accent/60"
          onPointerDown={(e) => { if (!e.button) e.currentTarget.setPointerCapture(e.pointerId); }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const r = bar.current!.getBoundingClientRect();
            move(end, ((e.clientX - r.left) / r.width) * p.seconds);
          }}
          onKeyDown={(e) => {
            const by = { ArrowLeft: -0.1, ArrowRight: 0.1, PageDown: -1, PageUp: 1 }[e.key];
            if (!by) return;
            e.preventDefault();
            move(end, at + by);
          }} />
      ))}
    </div>
  );
}

export function PromoEditor({ clip, onClose }: { clip: Clip; onClose: () => void }) {
  const promo = isPromo(clip);
  /** One that was not changed yet. */
  const [whole] = useState<Film>(() => ({ raw: clip.path, seconds: clip.seconds, shots: NO_SHOTS, effects: NO_EFFECTS, plain: true }));
  const film = clip.film ?? whole;
  const { shots, effects, cut } = film;
  const look = film.look ?? (promo ? LOOK : WHOLE_SIZE);
  const { look: usual } = useRecording();
  const [side, setSide] = useState<"steps" | "look">("steps");
  const [chosen, setChosen] = useState(() => shots.findIndex((s) => s.box));
  const [playing, setPlaying] = useState(false);
  const [length, setLength] = useState(film.seconds);
  const [error, setError] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const at = useRef(0);
  const p = useMemo(() => plan(shots, effects, length), [shots, effects, length]);
  const now = useRef(p);
  now.current = p;
  /** What stays, in the finished video as it would be without a cut. */
  const stays = { from: toOut(p, cut?.from ?? 0), to: cut ? Math.min(p.seconds, toOut(p, cut.to)) : p.seconds };
  const part = useRef(stays);
  part.current = stays;
  const looks = useRef(look);
  looks.current = look;
  const setLook = (l: Look) => recordingStore.setFilmLook(clip.id, l);
  const { words, drag, handlers } = useDrag((at) => setLook({ ...looks.current, at }));
  const resize = () => {
    const v = video.current;
    if (canvas.current && v?.videoWidth) Object.assign(canvas.current, sizeOf(v.videoWidth, v.videoHeight, looks.current.most));
  };
  useEffect(resize, [look.most]);

  const go = (to: number) => {
    at.current = Math.min(Math.max(0, to), now.current.seconds - 0.01);
    if (video.current) video.current.currentTime = toSource(now.current, at.current);
  };
  /** Where the effect of this step is seen best. */
  const goTo = (i: number, q = p) => {
    const mark = q.marks.find((m) => m.shot === i);
    setPlaying(false);
    go(mark ? Math.max(mark.from, mark.to - 0.2) : toOut(q, Math.max(shots[i].at, shots[i].from + 0.6)));
  };

  useEffect(() => {
    const v = video.current!;
    const c = canvas.current!;
    const g = c.getContext("2d", { alpha: false })!;
    let before = performance.now();
    let frame = 0;
    const tick = (t: number) => {
      const passed = Math.min(0.1, (t - before) / 1000);
      before = t;
      const q = now.current;
      if (playing) {
        const still = q.holds.find((h) => at.current >= h.at - 1e-3 && at.current < h.at + h.for - 1e-3);
        if (still) {
          if (!v.paused) v.pause();
          at.current += passed;
        } else {
          if (v.paused && !v.ended) void v.play().catch(() => {});
          const next = toOut(q, v.currentTime);
          const hold = q.holds.find((h) => h.at + 1e-3 >= at.current && next > h.at);
          at.current = Math.max(at.current, hold ? hold.at : next);
        }
        if (v.ended || at.current >= Math.min(q.seconds - 0.02, part.current.to)) setPlaying(false);
      } else if (!v.paused) v.pause();
      if (v.readyState >= 2 && c.width > 1) words.current = draw(g, v, { width: v.videoWidth, height: v.videoHeight }, q, drag.current ? { ...looks.current, at: drag.current } : looks.current, at.current);
      if (slider.current) slider.current.value = String(at.current);
      if (time.current) time.current.textContent = `${clock(at.current)} / ${clock(q.seconds)}`;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  const change = (i: number, patch: Partial<Record<keyof Effect, unknown>>) => {
    const e = Object.fromEntries(Object.entries({ ...effects[i], ...patch, by: "user" }).filter(([, v]) => v !== undefined && v !== "" && v !== false)) as Effect;
    recordingStore.setEffect(clip.id, i, e);
    goTo(i, plan(shots, { ...effects, [i]: e }, length));
  };
  const made = clip.film ? isMade(clip.film) : true;
  const play = () => {
    if (!playing && (at.current >= stays.to - 0.1 || at.current < stays.from - 0.05)) go(stays.from);
    setPlaying(!playing);
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={promo ? "Edit promo" : "Edit video"} onClick={(e) => e.stopPropagation()}
        className="flex h-full max-h-[52rem] w-full max-w-7xl flex-col rounded-xl border border-edge bg-panel shadow-2xl">
        <div className="flex items-center gap-3 border-b border-edge px-4 py-2.5">
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-100">{clip.title}</h3>
          <span role="status" className={`text-xs ${film.failed ? "text-red-300" : "text-muted"}`}>
            {film.making ? `Making the video, ${Math.round(film.making * 100)}%` : film.failed ? `It could not be made: ${film.failed}` : !clip.film ? "" : made ? "The video has all of this" : "Not in the video yet"}
          </span>
          <button onClick={() => void recordingStore.make(clip.id)} disabled={made || !!film.making}
            className="rounded-lg bg-accentfill px-3 py-1.5 text-xs font-semibold text-onaccent transition-opacity hover:opacity-90 disabled:opacity-40">
            Save video
          </button>
          <button onClick={onClose} title="Close" aria-label="Close the editor" className="rounded-md p-1.5 text-muted transition-colors hover:bg-edge hover:text-gray-100"><CloseIcon /></button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-4">
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-lg bg-black">
              {error ? <p role="alert" className="p-6 text-center text-xs text-red-300">{error}</p>
                : <canvas ref={canvas} width={1} height={1} {...handlers} title={promo ? "Drag the text to put it elsewhere" : undefined} aria-label="How it will be" className="max-h-full max-w-full touch-none" />}
              <video ref={video} src={convertFileSrc(film.raw)} muted={promo} playsInline preload="auto" className="hidden"
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  resize();
                  setLength(v.duration);
                  if (chosen >= 0) goTo(chosen, plan(shots, effects, v.duration));
                }}
                onError={() => setError("What was filmed is gone, so nothing can be changed any more. The finished video stays as it is.")} />
            </div>
            <div className="flex items-center gap-3">
              <button onClick={play} aria-label={playing ? "Stop" : "Play"} title={playing ? "Stop" : "Play"} className="rounded-md border border-edge p-2 text-gray-100 transition-colors hover:bg-edge">{playing ? <StopIcon /> : <StartIcon />}</button>
              <input ref={slider} type="range" min={0} max={p.seconds} step={0.01} defaultValue={0} aria-label="Where in the video" className="min-w-0 flex-1 accent-accent"
                onChange={(e) => { setPlaying(false); go(Number(e.target.value)); }} />
              <span ref={time} className="w-20 shrink-0 text-right text-xs tabular-nums text-muted" />
            </div>
            <div className="flex items-center gap-3">
              <span className="w-[34px] shrink-0 text-center text-xs text-muted">Cut</span>
              <CutBar p={p} cut={cut} onCut={(c) => { setPlaying(false); recordingStore.setCut(clip.id, c, length); }} onLook={go} />
              <span className="w-20 shrink-0 text-right text-xs tabular-nums text-muted" title="How long it will be">{tenths(stays.to - stays.from)}</span>
            </div>
            <p className="text-xs text-muted">
              {cut ? <>{tenths(stays.from)} to {tenths(stays.to)} stays. What was filmed is kept. <button onClick={() => recordingStore.setCut(clip.id, undefined, length)} className="underline underline-offset-2 transition-colors hover:text-gray-100">Whole video</button></>
                : "Drag the two ends of the bar to leave out the beginning or the end."}
            </p>
          </div>
          {promo && <div className="flex max-h-60 shrink-0 flex-col border-t border-edge lg:max-h-none lg:w-80 lg:border-l lg:border-t-0">
          <div role="tablist" aria-label="What to change" className="flex shrink-0 gap-4 border-b border-edge px-4">
            {([["steps", "Steps"], ["look", "Look"]] as const).map(([id, name]) => (
              <button key={id} role="tab" aria-selected={side === id} onClick={() => setSide(id)}
                className={`-mb-px border-b-2 py-2 text-xs font-medium transition-colors ${side === id ? "border-accent text-gray-100" : "border-transparent text-muted hover:text-gray-100"}`}>{name}</button>
            ))}
          </div>
          {side === "look" ? (
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <p className="mb-3 text-xs leading-relaxed text-muted">For all texts and highlights of this video. You can also drag the text in the picture.</p>
              <LookFields look={look} onChange={setLook} />
              {JSON.stringify(look) !== JSON.stringify(usual) && (
                <div className="mt-4 flex flex-col items-start gap-2 border-t border-edge pt-3">
                  <button onClick={() => recordingStore.setLook(look)} className="rounded-md border border-edge px-2 py-1 text-xs text-gray-200 transition-colors hover:bg-edge">Use it for new promos too</button>
                  <button onClick={() => setLook(usual)} className="rounded-md border border-edge px-2 py-1 text-xs text-gray-200 transition-colors hover:bg-edge">Take the one from Settings</button>
                </div>
              )}
            </div>
          ) : (
          <ol aria-label="Steps" className="min-h-0 flex-1 overflow-y-auto p-2">
            {shots.map((s, i) => {
              const e = effects[i] ?? {};
              const has = [e.zoom !== undefined && ZOOMS.find(([z]) => Number(z) === e.zoom)?.[1], e.light && "Highlight", e.text && `“${e.text}”`].filter(Boolean).join(" · ");
              return (
                <li key={i} className={`rounded-lg ${i === chosen ? "bg-accent/10" : ""}`}>
                  <button onClick={() => { setChosen(i); goTo(i); }} aria-expanded={i === chosen} title={s.text} className="flex w-full gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-edge">
                    <span className="w-5 shrink-0 tabular-nums text-muted">{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-gray-100">{s.text}</span>
                      {has && i !== chosen && <span className="block truncate text-accent">{has}</span>}
                    </span>
                  </button>
                  {i === chosen && (s.box ? (
                    <div className="flex flex-col gap-2 px-2.5 pb-3 pl-9 pt-1">
                      <label className="flex items-center justify-between gap-2 text-xs text-muted">Zoom
                        <select value={e.zoom ?? ""} onChange={(x) => change(i, { zoom: x.target.value ? Number(x.target.value) : undefined })} className={FIELD}>
                          {ZOOMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          {e.zoom !== undefined && !ZOOMS.some(([v]) => Number(v) === e.zoom) && <option value={e.zoom}>{e.zoom}x</option>}
                        </select>
                      </label>
                      <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-muted">Highlight
                        <input type="checkbox" checked={!!e.light} onChange={(x) => change(i, { light: x.target.checked })} className="h-4 w-4 accent-accent" />
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted">Text
                        <textarea aria-label="Text" rows={2} maxLength={90} value={e.text ?? ""} placeholder="What the viewer gains, in a few words" onChange={(x) => change(i, { text: x.target.value.replace(/\n/g, " ") })} className={`${FIELD} resize-none`} />
                      </label>
                      {effects[i] && <button onClick={() => { recordingStore.setEffect(clip.id, i, null); goTo(i, plan(shots, { ...effects, [i]: {} }, length)); }} className="self-start text-xs text-muted underline-offset-2 transition-colors hover:text-gray-100 hover:underline">As it was filmed</button>}
                    </div>
                  ) : <p className="px-2.5 pb-3 pl-9 text-xs text-muted">Nothing on the page to point at.</p>)}
                </li>
              );
            })}
          </ol>
          )}
          </div>}
        </div>
      </div>
    </div>
  );
}
