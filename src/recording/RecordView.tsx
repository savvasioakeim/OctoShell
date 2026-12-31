// What OBS shows now, and what to record of it.
import { useEffect, useMemo, useRef, useState } from "react";
import { useServices } from "../services/serviceStore";
import { RecordingIcon, RestartIcon, StopIcon } from "../ui/icons";
import { Elapsed } from "./Elapsed";
import { recordingStore, useRecording, type RecordingState, type Target } from "./recordingStore";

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

export function RecordView({ onVideos }: { onVideos: () => void }) {
  const { link, live, busy } = useRecording();
  const [kind, setKind] = useState<Target["kind"]>("window");
  const [windows, setWindows] = useState<{ id: string; name: string }[]>([]);
  const [windowId, setWindowId] = useState("");
  const [url, setUrl] = useState("");
  const [page, setPage] = useState("");
  const [title, setTitle] = useState("");
  const [sound, setSound] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const servers = useServices().filter((s) => s.url && s.status === "running");

  // The user gets their scene back also when they only go to the videos.
  useEffect(() => () => void recordingStore.show({ kind: "obs" }).catch(() => {}), []);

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
    if (live) return void recordingStore.stop().then(() => setSaved(true), (e) => setError(say(e)));
    setSaved(false);
    if (!target) return;
    const name = title.trim() || (target.kind === "window" ? target.name : target.kind === "page" ? target.url : "OBS scene");
    recordingStore.start(name, target, { sound }).then(() => setTitle(""), (e) => setError(say(e)));
  };

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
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
        {saved && !live && (
          <p role="status" className="text-xs text-muted">Saved. <button onClick={onVideos} className="text-accent underline-offset-2 hover:underline">See it in Videos</button></p>
        )}
      </div>
    </div>
  );
}
