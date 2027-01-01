// A video in large, with what the agent did in it next to it.
import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { CloseIcon, DeleteIcon, EditIcon, OpenFolderIcon, OpenLinkIcon } from "../ui/icons";
import { fmtAgo, fmtDuration } from "../util/duration";
import { plan, toOut } from "./film";
import { madeWith, type Clip } from "./recordingStore";

/** Where its file is, new when it was made again. */
export const srcOf = (clip: Clip) => `${convertFileSrc(clip.path)}?${clip.film?.made?.length ?? 0}-${clip.size}`;
export const aboutOf = (clip: Clip) => [
  clip.by ? `${clip.by.name} in ${clip.by.project}` : "You",
  fmtAgo(clip.at),
  clip.size && `${Math.max(1, Math.round(clip.size / 1e6))} MB`,
].filter(Boolean).join(" · ");

const BUTTON = "rounded-md p-1.5 text-muted transition-colors hover:bg-edge hover:text-gray-100";

export function ClipPlayer({ clip, onEdit, onDelete, onClose }: { clip: Clip; onEdit: () => void; onDelete: () => void; onClose: () => void }) {
  const { film, steps } = clip;
  const p = useMemo(() => (film?.made ? plan(film.shots, madeWith(film), film.seconds) : { holds: [] }), [film?.made]);
  const [unplayable, setUnplayable] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  // OBS writes S:/videos, which Windows' own Explorer does not take.
  const open = (path: string) => void invoke("open_in_file_manager", { path: /^[a-z]:/i.test(path) ? path.replace(/\//g, "\\") : path }).catch(() => {});

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.fullscreenElement) return;
      e.stopPropagation();
      close.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={clip.title} onClick={(e) => e.stopPropagation()}
        className="flex h-full max-h-[52rem] w-full max-w-7xl flex-col rounded-xl border border-edge bg-panel shadow-2xl">
        <div className="flex items-center gap-1 border-b border-edge px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-gray-100" title={clip.title}>{clip.title}</h3>
            <p className="truncate text-xs text-muted">{fmtDuration(clip.seconds * 1000)} · {aboutOf(clip)}</p>
          </div>
          {film && <button onClick={onEdit} title="Zoom, highlights and text" aria-label="Edit" className={BUTTON}><EditIcon /></button>}
          <button onClick={() => open(clip.path)} title="Open in your player" aria-label="Open in your player" className={BUTTON}><OpenLinkIcon /></button>
          <button onClick={() => void invoke("clip_show", { path: clip.path }).catch(() => {})} title="Open in file manager" aria-label="Open in file manager" className={BUTTON}><OpenFolderIcon /></button>
          <button onClick={onDelete} title="Delete" aria-label="Delete" className={BUTTON}><DeleteIcon /></button>
          <span className="mx-1 h-5 w-px bg-edge" />
          <button onClick={onClose} title="Close" aria-label="Close the video" className={BUTTON}><CloseIcon /></button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-4">
            {unplayable ? <p className="text-xs text-muted">This format plays only in your own player.</p>
              : <video ref={video} controls autoPlay key={film?.made} src={srcOf(clip)} onError={() => setUnplayable(true)} aria-label={clip.title} className="h-full w-full rounded-lg bg-black" />}
          </div>
          {!!steps?.length && (
            <section aria-label="What the agent did" className="flex max-h-60 shrink-0 flex-col border-t border-edge lg:max-h-none lg:w-80 lg:border-l lg:border-t-0">
              <h4 className="px-4 pb-1 pt-3 text-xs font-medium text-muted">What the agent did</h4>
              <ol className="min-h-0 flex-1 overflow-y-auto p-2 pt-0">
                {steps.map((s, i) => (
                  <li key={i}>
                    <button onClick={() => { if (video.current) video.current.currentTime = toOut(p, s.at); }} title={s.text} className="flex w-full gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-edge">
                      <span className="w-10 shrink-0 tabular-nums text-muted">{toOut(p, s.at).toFixed(1)}s</span>
                      <span className={`min-w-0 flex-1 truncate ${/^(error|network|failed):/.test(s.text) ? "text-red-300" : "text-gray-200"}`}>{s.text}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
