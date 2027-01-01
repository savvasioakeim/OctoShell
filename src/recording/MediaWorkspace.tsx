import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { CopyIcon, DeleteIcon, EditIcon, MediaIcon, OpenFolderIcon, RenameIcon, SettingsIcon, StartIcon, StopIcon } from "../ui/icons";
import { fmtDuration } from "../util/duration";
import { aboutOf, ClipPlayer, srcOf } from "./ClipPlayer";
import { Elapsed } from "./Elapsed";
import { AgentSwitches } from "./MediaSettings";
import { PromoEditor } from "./PromoEditor";
import { RecordView } from "./RecordView";
import { isMade, isPromo, kindOf, recordingStore, useRecording, type Clip, type Kind } from "./recordingStore";

const VIEWS = [["videos", "Videos"], ["record", "Record"], ["agents", "Agents"]] as const;
type View = (typeof VIEWS)[number][0];
const KINDS: [Kind | "", string, string][] = [
  ["", "All", "No videos of this project."],
  ["promo", "Promos", "No promos yet. Ask an agent to film one, for a video to show to others."],
  ["debugging", "Debugging", "None yet. Here is what agents film to test and to find bugs."],
  ["yours", "Yours", "None yet. Here is what you record yourself."],
];

const BADGE = "pointer-events-none absolute rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-medium text-gray-100";
const OVER = "rounded-md bg-black/70 p-1.5 text-gray-200 transition-colors hover:bg-black hover:text-white";
const ITEM = "flex w-full items-center gap-2 px-3 py-1.5 text-left text-gray-200 outline-hidden hover:bg-edge focus:bg-edge disabled:text-muted disabled:hover:bg-transparent";

const dayOf = (at: number) => {
  const d = new Date(at);
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
};

/** What a right click on a video offers. */
function ClipMenu({ clip, x, y, onShow, onCopy, onRename, onEdit, onDelete, onClose }: { clip: Clip; x: number; y: number; onShow: () => void; onCopy: () => void; onRename: () => void; onEdit: () => void; onDelete: () => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const { offsetWidth: w, offsetHeight: h } = box.current!;
    setPos({ left: Math.max(8, Math.min(x, innerWidth - w - 8)), top: Math.max(8, Math.min(y, innerHeight - h - 8)) });
  }, [x, y]);
  useEffect(() => {
    const before = document.activeElement;
    box.current!.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close.current();
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = [...box.current!.querySelectorAll<HTMLElement>("button:enabled")];
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[e.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      // Not when what was picked has taken it.
      if (document.activeElement === document.body && before instanceof HTMLElement) before.focus();
    };
  }, []);
  const pick = (run: () => void) => () => { onClose(); run(); };
  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div ref={box} role="menu" aria-label={clip.title} tabIndex={-1} onContextMenu={(e) => e.preventDefault()} style={pos} className="fixed z-50 w-48 rounded-lg border border-edge bg-panel py-1 text-xs shadow-xl outline-hidden">
        <button role="menuitem" disabled={clip.size === null} onClick={pick(onShow)} className={ITEM}><OpenFolderIcon /> Open in file manager</button>
        <button role="menuitem" disabled={clip.size === null} onClick={pick(onCopy)} className={ITEM}><CopyIcon /> Copy video</button>
        <button role="menuitem" onClick={pick(onRename)} className={ITEM}><RenameIcon /> Rename</button>
        <button role="menuitem" disabled={clip.size === null} onClick={pick(onEdit)} className={ITEM}><EditIcon /> Edit</button>
        <button role="menuitem" onClick={pick(onDelete)} className={`${ITEM} text-red-300`}><DeleteIcon /> Delete</button>
      </div>
    </>
  );
}

function ClipCard({ clip, naming, onNaming, onPlay, onEdit, onDelete, onMenu }: { clip: Clip; /** Its name is being changed. */ naming: boolean; onNaming: (on: boolean) => void; onPlay: () => void; onEdit: () => void; onDelete: () => void; onMenu: (x: number, y: number) => void }) {
  const { film } = clip;
  const [pictured, setPictured] = useState(true);
  const keep = (name: string) => {
    recordingStore.rename(clip.id, name);
    onNaming(false);
  };
  return (
    <li onContextMenu={(e) => { e.preventDefault(); onMenu(e.clientX, e.clientY); }} className="group relative flex flex-col overflow-hidden rounded-lg border border-edge bg-card transition-colors hover:border-accent/50">
      {clip.size === null ? (
        <div className="flex aspect-video items-center justify-center bg-black text-xs text-muted">The file is gone</div>
      ) : (
        <button onClick={onPlay} aria-label={`Play ${clip.title}`} className="relative block aspect-video w-full bg-black">
          {/* A moment inside it, as many begin with an empty page. */}
          {clip.size !== undefined && pictured && <video muted preload="metadata" tabIndex={-1} aria-hidden key={clip.path + film?.made} src={`${srcOf(clip)}#t=${(clip.seconds * 0.4).toFixed(1)}`} onError={() => setPictured(false)} className="pointer-events-none h-full w-full object-cover" />}
          <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover:bg-black/30">
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/60 text-lg text-gray-100 transition-colors group-hover:bg-accentfill group-hover:text-onaccent"><StartIcon /></span>
          </span>
          {isPromo(clip) && <span className={`${BADGE} left-2 top-2`}>Promo</span>}
          <span className={`${BADGE} bottom-2 right-2 tabular-nums`}>{fmtDuration(clip.seconds * 1000)}</span>
        </button>
      )}
      <div className="flex items-center gap-0.5 px-3 py-2">
        <div className="min-w-0 flex-1">
          {naming ? (
            <input autoFocus aria-label="Name" defaultValue={clip.title} maxLength={120} spellCheck={false}
              onFocus={(e) => e.target.select()}
              // Another window in front takes the focus too, but not the name away.
              onBlur={(e) => { if (document.activeElement !== e.target) keep(e.target.value); }}
              onKeyDown={(e) => {
                if (e.key === "Enter") keep(e.currentTarget.value);
                else if (e.key === "Escape") onNaming(false);
              }}
              className="w-full rounded-md border border-accent bg-well px-1.5 text-sm font-medium text-gray-100 outline-hidden" />
          ) : <div onDoubleClick={() => onNaming(true)} className="truncate text-sm font-medium text-gray-100" title={clip.title}>{clip.title}</div>}
          <div className="truncate text-xs text-muted" title={aboutOf(clip)}>{aboutOf(clip)}</div>
          {film && (film.making || film.failed || !isMade(film)) && (
            <div className={`truncate text-xs ${film.failed ? "text-red-300" : "text-accent"}`} title={film.failed}>
              {film.making ? `Making the video, ${Math.round(film.making * 100)}%` : film.failed ? `It could not be made: ${film.failed}` : "Has changes that are not in the video yet"}
            </div>
          )}
        </div>
      </div>
      <div className="absolute right-2 top-2 flex flex-col gap-1">
        {clip.size !== null && <button onClick={onEdit} title="Edit" aria-label={`Edit ${clip.title}`} className={OVER}><EditIcon /></button>}
        <button onClick={onDelete} title="Delete" aria-label={`Delete ${clip.title}`} className={OVER}><DeleteIcon /></button>
      </div>
    </li>
  );
}

/** The videos that you and your agents made, and how to make them. */
export function MediaWorkspace({ onSettings }: { onSettings: () => void }) {
  const { live, busy, clips } = useRecording();
  const [view, setView] = useState<View>(live ? "record" : "videos");
  const [project, setProject] = useState("");
  const [kind, setKind] = useState<Kind | "">("");
  const [open, setOpen] = useState<{ id: string; as: "play" | "edit" } | null>(null);
  const [deleting, setDeleting] = useState<Clip | null>(null);
  const [menu, setMenu] = useState<{ clip: Clip; x: number; y: number } | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [error, setError] = useState("");
  const opened = clips.find((c) => c.id === open?.id);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  useEffect(() => recordingStore.watch(), []);
  useEffect(() => {
    const gone = setTimeout(() => setSaid(""), 5000);
    return () => clearTimeout(gone);
  }, [said]);

  const projects = [...new Set(clips.flatMap((c) => c.by?.project ?? []))].sort();
  const ofProject = project ? clips.filter((c) => c.by?.project === project) : clips;
  const shown = kind ? ofProject.filter((c) => kindOf(c) === kind) : ofProject;
  const days = new Map<string, Clip[]>();
  for (const c of [...shown].sort((a, b) => b.at - a.at)) {
    const day = dayOf(c.at);
    days.set(day, [...(days.get(day) ?? []), c]);
  }
  const quiet = "rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge";

  return (
    <main aria-label="Media" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-edge bg-panel">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-edge px-5">
        <div role="tablist" aria-label="Media" className="flex h-full gap-5">
          {VIEWS.map(([id, name]) => (
            <button key={id} role="tab" aria-selected={view === id} aria-label={name} onClick={() => setView(id)}
              className={`-mb-px flex items-center gap-1.5 border-b-2 text-sm font-medium transition-colors ${view === id ? "border-accent text-gray-100" : "border-transparent text-muted hover:text-gray-100"}`}>
              {name}
                          </button>
          ))}
        </div>
        <p role="status" className="min-w-0 flex-1 truncate text-right text-xs text-muted">{said}</p>
        {live && view !== "record" && (
          <div className="flex min-w-0 items-center gap-2 text-xs text-red-300">
            <button onClick={() => setView("record")} title={live.title} className="flex min-w-0 items-center gap-2 hover:underline">
              <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-400" />
              <span className="truncate">{live.title}</span>
              <Elapsed since={live.since} until={live.pausedAt} />
            </button>
            <button onClick={() => void recordingStore.stop().catch(fail)} disabled={busy} title="Stop recording" aria-label="Stop recording" className="rounded-md bg-red-500/20 p-1.5 transition-colors hover:bg-red-500/30 disabled:opacity-50"><StopIcon /></button>
          </div>
        )}
        <button onClick={onSettings} className="flex items-center gap-1.5 rounded-lg border border-edge px-2.5 py-1 text-xs text-muted transition-colors hover:bg-edge hover:text-gray-100">
          <SettingsIcon /> Settings
        </button>
      </div>

      <div role="tabpanel" aria-label={VIEWS.find(([id]) => id === view)![1]} className="min-h-0 flex-1 overflow-y-auto p-5">
        {error && <p role="alert" className="mb-3 text-xs leading-relaxed text-red-300">{error}</p>}
        {view === "record" ? <RecordView onVideos={() => setView("videos")} />
          : view === "agents" ? <div className="mx-auto w-full max-w-2xl"><AgentSwitches /></div>
          : clips.length ? (<>
            <div className="mb-4 flex flex-wrap items-center gap-1.5">
              <div role="radiogroup" aria-label="Which videos" className="flex flex-wrap gap-1.5">
                {KINDS.map(([id, name]) => (
                  <button key={id} role="radio" aria-checked={kind === id} aria-label={name} onClick={() => setKind(id)}
                    className={`rounded-full border px-3 py-1 text-xs transition-colors ${kind === id ? "border-accent bg-accent/15 text-gray-100" : "border-edge text-muted hover:bg-edge hover:text-gray-100"}`}>
                    {name} <span className="tabular-nums text-muted">{id ? ofProject.filter((c) => kindOf(c) === id).length : ofProject.length}</span>
                  </button>
                ))}
              </div>
              <div className="flex-1" />
              {projects.length > 0 && (
                <select aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)} className="max-w-56 rounded-lg border border-edge bg-well px-2 py-1 text-xs text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent">
                  <option value="">All projects</option>
                  {projects.map((p) => <option key={p}>{p}</option>)}
                </select>
              )}
            </div>
            {!shown.length && <p className="py-16 text-center text-xs text-muted">{KINDS.find(([id]) => id === kind)![2]}</p>}
            {[...days].map(([day, ofDay]) => (
              <section key={day} aria-label={day} className="mb-6 last:mb-0">
                <h2 className="mb-2 text-sm font-semibold tabular-nums text-gray-100">{day}</h2>
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-4">
                  {ofDay.map((c) => <ClipCard key={c.id} clip={c} naming={naming === c.id} onNaming={(on) => setNaming((now) => (on ? c.id : now === c.id ? null : now))} onPlay={() => setOpen({ id: c.id, as: "play" })} onEdit={() => setOpen({ id: c.id, as: "edit" })} onDelete={() => setDeleting(c)} onMenu={(x, y) => setMenu({ clip: c, x, y })} />)}
                </ul>
              </section>
            ))}</>
          ) : (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <MediaIcon className="text-3xl text-muted" />
              <h2 className="mt-3 text-sm font-semibold text-gray-100">No videos yet</h2>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted">Record something yourself, or let agents record and ask one to film what it made.</p>
              <div className="mt-4 flex gap-2">
                <button onClick={() => setView("record")} className={quiet}>Record something</button>
                <button onClick={() => setView("agents")} className={quiet}>Let agents record</button>
              </div>
            </div>
          )}
      </div>

      {opened && open?.as === "play" && <ClipPlayer clip={opened} onEdit={() => setOpen({ id: opened.id, as: "edit" })} onDelete={() => { setOpen(null); setDeleting(opened); }} onClose={() => setOpen(null)} />}
      {opened && open?.as === "edit" && <PromoEditor key={opened.id} clip={opened} onClose={() => setOpen(null)} />}
      {deleting && (
        <ConfirmRemove
          title={deleting.size === null ? "Remove it from the list?" : "Delete this video?"}
          message={deleting.size === null ? deleting.title : <>{deleting.title}<br />The file is deleted from your disk and can't be brought back.</>}
          confirmLabel={deleting.size === null ? "Remove" : "Delete"}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            setError("");
            void recordingStore.remove(deleting).catch(fail);
            setDeleting(null);
          }}
        />
      )}
      {menu && (
        <ClipMenu {...menu} key={`${menu.clip.id} ${menu.x} ${menu.y}`} onClose={() => setMenu(null)}
          onShow={() => void invoke("clip_show", { path: menu.clip.path }).catch(fail)}
          onCopy={() => {
            setError("");
            void invoke("clip_copy", { path: menu.clip.path }).then(() => setSaid(`“${menu.clip.title}” is copied. Paste it in a chat or a folder.`), fail);
          }}
          onRename={() => setNaming(menu.clip.id)}
          onEdit={() => setOpen({ id: menu.clip.id, as: "edit" })}
          onDelete={() => setDeleting(menu.clip)} />
      )}
    </main>
  );
}
