// What is laid over a promo, step by step, with the video next to it as it will be.
import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { CloseIcon, StartIcon, StopIcon } from "../ui/icons";
import { LOOK, draw, plan, sizeOf, toOut, toSource, type Effect, type Look } from "./film";
import { LookFields, useDrag } from "./LookFields";
import { isMade, recordingStore, useRecording, type Clip, type Film } from "./recordingStore";

const FIELD = "min-w-0 rounded-md border border-edge bg-well px-2 py-1 text-xs text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent";
const ZOOMS = [["", "Automatic"], ["1", "Whole page"], ["1.3", "Close"], ["1.6", "Closer"], ["2", "Very close"]];
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export function PromoEditor({ clip, film, onClose }: { clip: Clip; film: Film; onClose: () => void }) {
  const { shots, effects, look = LOOK } = film;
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
        if (v.ended || at.current >= q.seconds - 0.02) setPlaying(false);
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
  const made = isMade(film);
  const play = () => {
    if (!playing && at.current >= p.seconds - 0.1) go(0);
    setPlaying(!playing);
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Edit promo" onClick={(e) => e.stopPropagation()}
        className="flex h-full max-h-[52rem] w-full max-w-7xl flex-col rounded-xl border border-edge bg-panel shadow-2xl">
        <div className="flex items-center gap-3 border-b border-edge px-4 py-2.5">
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-100">{clip.title}</h3>
          <span role="status" className={`text-xs ${film.failed ? "text-red-300" : "text-muted"}`}>
            {film.making ? `Making the video, ${Math.round(film.making * 100)}%` : film.failed ? `It could not be made: ${film.failed}` : made ? "The video has all of this" : "Not in the video yet"}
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
                : <canvas ref={canvas} width={1} height={1} {...handlers} title="Drag the text to put it elsewhere" aria-label="How it will be" className="max-h-full max-w-full touch-none" />}
              <video ref={video} src={convertFileSrc(film.raw)} muted playsInline preload="auto" className="hidden"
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
              <span ref={time} className="shrink-0 text-xs tabular-nums text-muted" />
            </div>
          </div>
          <div className="flex max-h-60 shrink-0 flex-col border-t border-edge lg:max-h-none lg:w-80 lg:border-l lg:border-t-0">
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
          </div>
        </div>
      </div>
    </div>
  );
}
