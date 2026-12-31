import { useEffect, useState } from "react";
import { browserStore, useAgentsBrowse } from "../browser/browserStore";
import { LoginList } from "../browser/LoginList";
import { ToggleRow } from "../settings/SettingsPage";
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { DeleteIcon, EditIcon, MediaIcon, SettingsIcon, StartIcon, StopIcon } from "../ui/icons";
import { fmtDuration } from "../util/duration";
import { aboutOf, ClipPlayer, srcOf } from "./ClipPlayer";
import { Elapsed } from "./Elapsed";
import { LookFields, LookSample } from "./LookFields";
import { PromoEditor } from "./PromoEditor";
import { RecordView } from "./RecordView";
import { isMade, kindOf, recordingStore, useRecording, type Clip, type Kind } from "./recordingStore";

const VIEWS = [["videos", "Videos"], ["record", "Record"], ["agents", "Agents"]] as const;
type View = (typeof VIEWS)[number][0] | "settings";
const KINDS: [Kind | "", string, string][] = [
  ["", "All", "No videos of this project."],
  ["promo", "Promos", "No promos yet. Ask an agent to film one, for a video to show to others."],
  ["debugging", "Debugging", "None yet. Here is what agents film to test and to find bugs."],
  ["yours", "Yours", "None yet. Here is what you record yourself."],
];

const BADGE = "pointer-events-none absolute rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-medium text-gray-100";
const BUTTON = "rounded-md p-1.5 text-muted transition-colors hover:bg-edge hover:text-gray-100";

function ClipCard({ clip, onPlay, onEdit, onDelete }: { clip: Clip; onPlay: () => void; onEdit: () => void; onDelete: () => void }) {
  const { film } = clip;
  const [pictured, setPictured] = useState(true);
  return (
    <li className="group flex flex-col overflow-hidden rounded-lg border border-edge bg-card transition-colors hover:border-accent/50">
      {clip.size === null ? (
        <div className="flex aspect-video items-center justify-center bg-black text-xs text-muted">The file is gone</div>
      ) : (
        <button onClick={onPlay} aria-label={`Play ${clip.title}`} className="relative block aspect-video w-full bg-black">
          {/* A moment inside it, as many begin with an empty page. */}
          {clip.size !== undefined && pictured && <video muted preload="metadata" tabIndex={-1} aria-hidden key={film?.made} src={`${srcOf(clip)}#t=${(clip.seconds * 0.4).toFixed(1)}`} onError={() => setPictured(false)} className="pointer-events-none h-full w-full object-cover" />}
          <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover:bg-black/30">
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/60 text-lg text-gray-100 transition-colors group-hover:bg-accentfill group-hover:text-onaccent"><StartIcon /></span>
          </span>
          {film && <span className={`${BADGE} left-2 top-2`}>Promo</span>}
          <span className={`${BADGE} bottom-2 right-2 tabular-nums`}>{fmtDuration(clip.seconds * 1000)}</span>
        </button>
      )}
      <div className="flex items-center gap-0.5 py-2 pl-3 pr-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-gray-100" title={clip.title}>{clip.title}</div>
          <div className="truncate text-xs text-muted" title={aboutOf(clip)}>{aboutOf(clip)}</div>
          {film && (film.making || film.failed || !isMade(film)) && (
            <div className={`truncate text-xs ${film.failed ? "text-red-300" : "text-accent"}`} title={film.failed}>
              {film.making ? `Making the video, ${Math.round(film.making * 100)}%` : film.failed ? `It could not be made: ${film.failed}` : "Has changes that are not in the video yet"}
            </div>
          )}
        </div>
        {film && <button onClick={onEdit} title="Zoom, highlights and text" aria-label={`Edit ${clip.title}`} className={BUTTON}><EditIcon /></button>}
        <button onClick={onDelete} title="Delete" aria-label={`Delete ${clip.title}`} className={BUTTON}><DeleteIcon /></button>
      </div>
    </li>
  );
}

function AgentsView() {
  const { agents } = useRecording();
  const browse = useAgentsBrowse();
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-3">
      <ToggleRow
        label="Agents may record"
        desc="They film a window or a page of what they make, always without sound. It counts from their next message, or their next conversation with Codex and Gemini."
        checked={agents}
        onChange={(on) => recordingStore.setAgents(on)}
      />
      <ToggleRow
        label="Agents may use a browser"
        desc="They test what they make in a window of Edge or Chrome that is only theirs, without your accounts and tabs. You see it and can use it too. Pages of this computer open freely, for any other site you are asked."
        checked={browse}
        onChange={(on) => browserStore.setOn(on)}
      />
      {browse && <LoginList />}
    </div>
  );
}

function SettingsView() {
  const { look } = useRecording();
  const set = (l: typeof look) => recordingStore.setLook(l);
  return (
    <section aria-label="Look of promos" className="mx-auto w-full max-w-5xl">
      <h2 className="text-sm font-semibold text-gray-100">Look of promos</h2>
      <p className="mb-4 mt-1 text-xs leading-relaxed text-muted">For the texts and highlights of new promos. Those you have stay as they are: each has its own look, under its pencil. You can drag the text in the picture.</p>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <LookSample look={look} onChange={set} />
        <LookFields look={look} onChange={set} />
      </div>
    </section>
  );
}

/** The videos that you and your agents made, and how to make them. */
export function MediaWorkspace() {
  const { live, busy, clips } = useRecording();
  const [view, setView] = useState<View>(live ? "record" : "videos");
  const [project, setProject] = useState("");
  const [kind, setKind] = useState<Kind | "">("");
  const [open, setOpen] = useState<{ id: string; as: "play" | "edit" } | null>(null);
  const [deleting, setDeleting] = useState<Clip | null>(null);
  const [error, setError] = useState("");
  const opened = clips.find((c) => c.id === open?.id);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  useEffect(() => recordingStore.watch(), []);

  const projects = [...new Set(clips.flatMap((c) => c.by?.project ?? []))].sort();
  const ofProject = project ? clips.filter((c) => c.by?.project === project) : clips;
  const shown = kind ? ofProject.filter((c) => kindOf(c) === kind) : ofProject;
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
        <div className="flex-1" />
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
        <button onClick={() => setView("settings")} aria-pressed={view === "settings"} className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${view === "settings" ? "border-accent bg-accent/10 text-gray-100" : "border-edge text-muted hover:bg-edge hover:text-gray-100"}`}>
          <SettingsIcon /> Settings
        </button>
      </div>

      <div role="tabpanel" aria-label={VIEWS.find(([id]) => id === view)?.[1] ?? "Settings"} className="min-h-0 flex-1 overflow-y-auto p-5">
        {error && <p role="alert" className="mb-3 text-xs leading-relaxed text-red-300">{error}</p>}
        {view === "record" ? <RecordView onVideos={() => setView("videos")} />
          : view === "agents" ? <AgentsView />
          : view === "settings" ? <SettingsView />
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
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-4">
              {shown.map((c) => <ClipCard key={c.id} clip={c} onPlay={() => setOpen({ id: c.id, as: "play" })} onEdit={() => setOpen({ id: c.id, as: "edit" })} onDelete={() => setDeleting(c)} />)}
            </ul></>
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
      {opened?.film && open?.as === "edit" && <PromoEditor clip={opened} film={opened.film} onClose={() => setOpen(null)} />}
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
    </main>
  );
}
