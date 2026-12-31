import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { browserStore, useAgentsBrowse } from "../browser/browserStore";
import { LoginList } from "../browser/LoginList";
import { useServices } from "../services/serviceStore";
import { ToggleRow } from "../settings/SettingsPage";
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { DeleteIcon, EditIcon, OpenFolderIcon, OpenLinkIcon, RecordingIcon, RestartIcon, StopIcon } from "../ui/icons";
import { fmtAgo, fmtDuration } from "../util/duration";
import { Elapsed } from "./Elapsed";
import { plan, toOut } from "./film";
import { PromoEditor } from "./PromoEditor";
import { isMade, recordingStore, useRecording, type Clip, type RecordingState, type Target } from "./recordingStore";

const FIELD = "w-full min-w-0 rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent";
const KINDS = [["window", "Window"], ["page", "Web page"], ["obs", "OBS scene"]] as const;

const say = (e: unknown) => (e instanceof Error ? e.message : String(e));

const STEPS: Record<Exclude<RecordingState["link"], "on" | "looking">, { title: string; body: React.ReactNode; open?: boolean }> = {
  missing: { title: "OBS is not installed", body: "OctoShell records through OBS Studio, which is free. Install it and come back." },
  closed: { title: "OBS is not open", body: "Open it and this page connects by itself.", open: true },
  off: {
    title: "OBS does not let OctoShell in yet",
    body: <>In OBS open <b>Tools, WebSocket Server Settings</b>, tick <b>Enable WebSocket server</b> and press OK. Leave authentication on: OctoShell reads the password from the settings of OBS.</>,
    open: true,
  },
  refused: { title: "OBS did not take the password", body: "It was changed while OBS was open. Restart OBS." },
};

function Picture({ link, live }: { link: RecordingState["link"]; live: boolean }) {
  const img = useRef<HTMLImageElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (link !== "on") return;
    let over = false;
    void (async () => {
      while (!over) {
        if (!document.hidden) {
          const src = await recordingStore.picture(960).catch(() => "");
          if (src && !over && img.current) img.current.src = src;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    })();
    return () => { over = true; };
  }, [link]);
  const step = link !== "on" && link !== "looking" ? STEPS[link] : null;
  return (
    <div className={`relative flex aspect-video items-center justify-center overflow-hidden rounded-lg border bg-black ${live ? "border-red-400" : "border-edge"}`}>
      {link === "on" ? (
        <img ref={img} alt="What OBS shows now" className="h-full w-full object-contain" />
      ) : step ? (
        <div className="max-w-md p-6 text-center">
          <h2 className="text-sm font-semibold text-gray-100">{step.title}</h2>
          <p className="mt-2 text-xs leading-relaxed text-muted">{step.body}</p>
          {step.open && (
            <button onClick={() => recordingStore.open().catch((e) => setError(say(e)))} className="mt-4 rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge">
              Open OBS
            </button>
          )}
          {error && <p role="alert" className="mt-3 text-xs text-red-300">{error}</p>}
        </div>
      ) : (
        <span className="text-xs text-muted">Looking for OBS…</span>
      )}
    </div>
  );
}

function ClipCard({ clip, onEdit, onDelete }: { clip: Clip; onEdit: () => void; onDelete: () => void }) {
  const { film } = clip;
  const p = useMemo(() => (film?.made ? plan(film.shots, JSON.parse(film.made), film.seconds) : { holds: [] }), [film?.made]);
  const [unplayable, setUnplayable] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  // OBS writes S:/videos, which Windows' own Explorer does not take.
  const open = (path: string) => void invoke("open_in_file_manager", { path: /^[a-z]:/i.test(path) ? path.replace(/\//g, "\\") : path }).catch(() => {});
  const folder = clip.path.replace(/[\\/][^\\/]*$/, "");
  const button = "rounded-md p-1.5 text-muted transition-colors hover:bg-edge hover:text-gray-100";
  return (
    <li className="overflow-hidden rounded-lg border border-edge bg-card">
      <div className="flex aspect-video items-center justify-center bg-black text-xs text-muted">
        {clip.size === null ? "The file is gone"
          : unplayable ? "This format plays only in your own player"
          : clip.size !== undefined && <video ref={video} controls preload="metadata" key={film?.made} src={`${convertFileSrc(clip.path)}?${film?.made?.length ?? 0}-${clip.size}#t=0.1`} onError={() => setUnplayable(true)} aria-label={clip.title} className="h-full w-full" />}
      </div>
      <div className="flex items-center gap-1 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-gray-100" title={clip.title}>{clip.title}</div>
          <div className="truncate text-xs text-muted">
            {clip.by ? `${clip.by.name} in ${clip.by.project}` : "You"} · {fmtDuration(clip.seconds * 1000)} · {fmtAgo(clip.at)}
            {clip.size ? ` · ${Math.max(1, Math.round(clip.size / 1e6))} MB` : ""}
          </div>
          {film && (film.making || film.failed || !isMade(film)) && (
            <div className={`truncate text-xs ${film.failed ? "text-red-300" : "text-accent"}`} title={film.failed}>
              {film.making ? `Making the video, ${Math.round(film.making * 100)}%` : film.failed ? `It could not be made: ${film.failed}` : "Has changes that are not in the video yet"}
            </div>
          )}
        </div>
        {film && <button onClick={onEdit} title="Zoom, highlights and text" aria-label={`Edit ${clip.title}`} className={button}><EditIcon /></button>}
        {clip.size !== null && <button onClick={() => open(clip.path)} title="Open in your player" aria-label="Open in your player" className={button}><OpenLinkIcon /></button>}
        <button onClick={() => open(folder)} title="Open its folder" aria-label="Open its folder" className={button}><OpenFolderIcon /></button>
        <button onClick={onDelete} title="Delete" aria-label={`Delete ${clip.title}`} className={button}><DeleteIcon /></button>
      </div>
      {!!clip.steps?.length && (
        <details className="border-t border-edge text-xs">
          <summary className="cursor-pointer px-3 py-1.5 text-muted transition-colors hover:text-gray-100">What the agent did</summary>
          <ol className="max-h-48 overflow-y-auto pb-1.5">
            {clip.steps.map((s, i) => (
              <li key={i}>
                <button onClick={() => { if (video.current) video.current.currentTime = toOut(p, s.at); }} title={s.text} className="flex w-full gap-2 px-3 py-0.5 text-left transition-colors hover:bg-edge">
                  <span className="w-10 shrink-0 tabular-nums text-muted">{toOut(p, s.at).toFixed(1)}s</span>
                  <span className={`min-w-0 truncate ${/^(error|network|failed):/.test(s.text) ? "text-red-300" : "text-gray-200"}`}>{s.text}</span>
                </button>
              </li>
            ))}
          </ol>
        </details>
      )}
    </li>
  );
}

/** Record with OBS, and the videos that you and your agents made. */
export function RecordingWorkspace() {
  const { link, live, busy, clips, agents } = useRecording();
  const browse = useAgentsBrowse();
  const [kind, setKind] = useState<Target["kind"]>("window");
  const [windows, setWindows] = useState<{ id: string; name: string }[]>([]);
  const [windowId, setWindowId] = useState("");
  const [url, setUrl] = useState("");
  const [page, setPage] = useState("");
  const [title, setTitle] = useState("");
  const [sound, setSound] = useState(false);
  const [error, setError] = useState("");
  const [project, setProject] = useState("");
  const [deleting, setDeleting] = useState<Clip | null>(null);
  const [editing, setEditing] = useState("");
  const edited = clips.find((c) => c.id === editing);
  const servers = useServices().filter((s) => s.url && s.status === "running");

  useEffect(() => recordingStore.watch(), []);

  const look = () => recordingStore.windows().then(setWindows, (e) => setError(say(e)));
  useEffect(() => { if (link === "on" && kind === "window") void look(); }, [link, kind]);

  const target = useMemo<Target | null>(() => {
    if (kind === "obs") return { kind };
    if (kind === "page") return page ? { kind, url: page } : null;
    const w = windows.find((x) => x.id === windowId);
    return w ? { kind, ...w } : null;
  }, [kind, page, windows, windowId]);

  // OBS has a picture only of what is in front there.
  const recording = !!live;
  useEffect(() => {
    if (link !== "on" || recording) return;
    setError("");
    recordingStore.show(target ?? { kind: "obs" }).catch((e) => setError(say(e)));
  }, [link, recording, target]);

  const goToPage = () => {
    const to = url.trim();
    setPage(!to ? "" : /^https?:\/\//i.test(to) ? to : `http://${to}`);
  };

  const press = () => {
    setError("");
    if (live) return void recordingStore.stop().catch((e) => setError(say(e)));
    if (!target) return;
    const name = title.trim() || (target.kind === "window" ? target.name : target.kind === "page" ? target.url : "OBS scene");
    recordingStore.start(name, target, { sound }).then(() => setTitle(""), (e) => setError(say(e)));
  };

  const projects = [...new Set(clips.flatMap((c) => c.by?.project ?? []))].sort();
  const shown = project ? clips.filter((c) => c.by?.project === project) : clips;

  return (
    <main aria-label="Recording" className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-edge bg-panel">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 p-5">
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <Picture link={link} live={recording} />
          <div className="flex min-w-0 flex-col gap-3">
            {live ? (
              <div className="rounded-lg border border-red-400/40 bg-red-500/10 px-3 py-2.5 text-xs">
                <div className="flex items-center gap-2 text-sm font-medium text-red-300"><RecordingIcon /> Recording <Elapsed since={live.since} until={live.pausedAt} /></div>
                <div className="mt-1 break-words text-gray-200">{live.title}</div>
                {live.owner && <div className="mt-0.5 text-muted">{live.owner.name} in {live.owner.project}</div>}
              </div>
            ) : (
              <>
                <div role="radiogroup" aria-label="What to record" className="flex rounded-lg border border-edge bg-well p-0.5">
                  {KINDS.map(([id, name]) => (
                    <button key={id} role="radio" aria-checked={kind === id} onClick={() => setKind(id)}
                      className={`flex-1 rounded-md px-2 py-1 text-xs transition-colors ${kind === id ? "bg-edge text-gray-100" : "text-muted hover:text-gray-100"}`}>
                      {name}
                    </button>
                  ))}
                </div>
                {kind === "window" && (
                  <div className="flex gap-1.5">
                    <select aria-label="Window" value={target ? windowId : ""} onChange={(e) => setWindowId(e.target.value)} disabled={link !== "on"} className={FIELD}>
                      <option value="">Choose a window</option>
                      {windows.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </select>
                    <button onClick={look} disabled={link !== "on"} title="Look for windows again" aria-label="Look for windows again" className="rounded-lg border border-edge px-2 text-muted transition-colors hover:bg-edge hover:text-gray-100 disabled:opacity-50"><RestartIcon /></button>
                  </div>
                )}
                {kind === "page" && (
                  <div>
                    <input aria-label="Address" value={url} onChange={(e) => setUrl(e.target.value)} onBlur={goToPage} onKeyDown={(e) => { if (e.key === "Enter") goToPage(); }} list="recording-servers" placeholder="localhost:3000" spellCheck={false} className={FIELD} />
                    <datalist id="recording-servers">{servers.map((s) => <option key={s.id} value={s.url}>{s.name}</option>)}</datalist>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted">OBS opens the page by itself, not on your screen. It can't be clicked.</p>
                  </div>
                )}
                {kind === "obs" && <p className="text-xs leading-relaxed text-muted">What OBS shows now, with its own sound.</p>}
                <input aria-label="Title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" className={FIELD} />
                {kind !== "obs" && (
                  <label className="flex items-center gap-2 text-xs text-gray-200">
                    <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} className="accent-[var(--color-accent)]" />
                    With the sound and microphone of OBS
                  </label>
                )}
              </>
            )}
            <button onClick={press} disabled={link !== "on" || busy || (!live && !target)}
              className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-semibold transition-colors disabled:opacity-50 ${live ? "bg-red-500/20 text-red-300 hover:bg-red-500/30" : "bg-accentfill text-onaccent hover:opacity-90"}`}>
              {live ? <StopIcon /> : <RecordingIcon />}
              {live ? (busy ? "Saving…" : "Stop") : busy ? "Starting…" : "Record"}
            </button>
            {error && <p role="alert" className="text-xs leading-relaxed text-red-300">{error}</p>}
            <ToggleRow
              label="Agents may record"
              desc="They can film any open window or a page of what they make, always without sound. Off, they don't have the tools at all. It counts from their next message, or their next conversation with Codex and Gemini."
              checked={agents}
              onChange={(on) => recordingStore.setAgents(on)}
            />
            <ToggleRow
              label="Agents may use a browser"
              desc="They test what they make in a window of Edge or Chrome that is only theirs, without your accounts and tabs. You see it and can use it too. Pages of this computer open freely, for any other site you are asked. What they do there is kept with the videos of it."
              checked={browse}
              onChange={(on) => browserStore.setOn(on)}
            />
            {browse && <LoginList />}
          </div>
        </div>

        <section aria-label="Videos">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-gray-100">Videos</h2>
            {projects.length > 0 && (
              <select aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)} className={`${FIELD} !w-auto max-w-56`}>
                <option value="">Everything</option>
                {projects.map((p) => <option key={p}>{p}</option>)}
              </select>
            )}
          </div>
          {shown.length ? (
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-4">
              {shown.map((c) => <ClipCard key={c.id} clip={c} onEdit={() => setEditing(c.id)} onDelete={() => setDeleting(c)} />)}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed border-edge px-4 py-8 text-center text-xs leading-relaxed text-muted">
              No videos yet. Record something here, or let agents record and ask one to film what it made.
            </p>
          )}
        </section>
      </div>
      {edited?.film && <PromoEditor clip={edited} film={edited.film} onClose={() => setEditing("")} />}
      {deleting && (
        <ConfirmRemove
          title={deleting.size === null ? "Remove it from the list?" : "Delete this video?"}
          message={deleting.size === null ? deleting.title : <>{deleting.title}<br />The file is deleted from your disk and can't be brought back.</>}
          confirmLabel={deleting.size === null ? "Remove" : "Delete"}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            void recordingStore.remove(deleting).catch((e) => setError(say(e)));
            setDeleting(null);
          }}
        />
      )}
    </main>
  );
}
