import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { checksLine, type CheckPoint } from "./checkPlan";
import { pointsIn, stepsOf } from "./parseQa";
import { dragHasFiles, filesFromDrop, isImageFile, saveDroppedFile } from "../util/drop";
import { CAPTURE_HINT, CAPTURE_SHORTCUT, capturePointer } from "./captureShot";
import { useDictation } from "../voice/useDictation";
import { Neon } from "../ui/Neon";
import micIcon from "../assets/mic.png";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emit, listen } from "@tauri-apps/api/event";
import {
  QA,
  ticked,
  type QaCheckPayload,
  type QaChecks,
  type QaItem,
  type QaLoadPayload,
  type QaResult,
  type QaServerPayload,
  type Verdict,
} from "./qaTypes";
import { BranchIcon, CameraIcon, CheckIcon, CloseIcon, CopyIcon, ImageIcon, MicIcon, PinIcon, QaIcon, StartIcon, WarningIcon } from "../ui/icons";

/**
 * The floating, always-on-top QA Mode window. Walks the reviewer through each
 * feature the orchestrator flagged: shows branch + a one-click managed server to
 * test against, takes notes, and an approve / decline / skip verdict. Everything
 * is relayed to the main window over Tauri events (this webview has no direct
 * access to the main app's state).
 */
export function QaWindow() {
  const [items, setItems] = useState<QaItem[]>([]);
  const [idx, setIdx] = useState(0);
  const [results, setResults] = useState<Record<string, QaResult>>({});
  const [servers, setServers] = useState<Record<string, QaServerPayload>>({});
  const [checks, setChecks] = useState<QaChecks | undefined>();
  const [logins, setLogins] = useState<string[]>([]);
  /** The moment of the video that you asked for. */
  const [seek, setSeek] = useState<{ s: number } | null>(null);
  const play = (s: number) => setSeek({ s });
  const [pinned, setPinned] = useState(true);
  // Dropped screenshots: while dragging over the notes, any drop error, and a
  // preview per saved path. Previews are object URLs for files dropped in THIS
  // window; a QA reopened from history has paths but no previews, and shows names.
  const [dropping, setDropping] = useState(false);
  const [dropErr, setDropErr] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const resultsRef = useRef(results);
  resultsRef.current = results;
  // Brief confirmation after a capture. The reviewer is looking at the app under
  // test, not at us, so this is only for when they glance back.
  const [flash, setFlash] = useState<string | null>(null);

  // Receive the items (ask for them on mount) + live server status updates.
  useEffect(() => {
    const unsubs: Array<() => void> = [];
    void listen<QaLoadPayload>(QA.load, (e) => {
      setItems(e.payload.items);
      setChecks(e.payload.checks);
      setLogins(e.payload.logins ?? []);
      setIdx(0);
      // Start from the verdicts this QA was saved with (reopened from history),
      // or from nothing. Never from whatever the previous QA left in this window.
      setResults(Object.fromEntries((e.payload.results ?? []).map((r) => [r.id, r])));
    }).then((u) => unsubs.push(u));
    void listen<QaServerPayload>(QA.server, (e) => {
      setServers((s) => ({ ...s, [`${e.payload.id}:${e.payload.role}`]: e.payload }));
    }).then((u) => unsubs.push(u));
    void listen<{ checks?: QaChecks }>(QA.checks, (e) => setChecks(e.payload.checks)).then((u) => unsubs.push(u));
    void emit(QA.ready);
    return () => unsubs.forEach((u) => u());
  }, []);

  // On close, hand back everything typed so far (even items without a verdict).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        event.preventDefault();
        await emit(QA.closed, { results: Object.values(resultsRef.current) });
        await getCurrentWindow().destroy();
      })
      .then((u) => (unlisten = u));
    return () => unlisten?.();
  }, []);

  const item = items[idx];
  const result = item ? results[item.id] : undefined;
  // Servers are keyed by `${itemId}:${role}` so an item can have both a frontend
  // and a backend running at once.
  const srv = (role: "frontend" | "backend") => (item ? servers[`${item.id}:${role}`] : undefined);
  const feServer = srv("frontend");
  const beServer = srv("backend");

  const setNotes = (notes: string) => {
    if (!item) return;
    setResults((r) => ({ ...r, [item.id]: { ...r[item.id], id: item.id, verdict: r[item.id]?.verdict ?? null, notes } }));
  };
  /** Write a result through: the ref the handlers read, the state, and the main
   *  window, so a crash or a force-close cannot lose it. Screenshots and
   *  dictated phrases both arrive outside a render, so the ref has to move with
   *  the state rather than trail a render behind it. */
  const commitResult = (next: QaResult) => {
    resultsRef.current = { ...resultsRef.current, [next.id]: next };
    setResults((r) => ({ ...r, [next.id]: next }));
    void emit(QA.result, next);
  };
  const points = item && checks?.items[item.id];
  const toggle = (i: number) => {
    if (!item) return;
    const cur = resultsRef.current[item.id];
    const ticks = Array.from({ length: pointsIn(item).length }, (_, n) => cur?.ticks?.[n] ?? null);
    ticks[i] = !ticked(cur, points, i);
    commitResult({ ...cur, id: item.id, verdict: cur?.verdict ?? null, notes: cur?.notes ?? "", ticks });
  };
  /** Replace this item's screenshots. */
  const setImages = (images: string[]) => {
    if (!item) return;
    const cur = resultsRef.current[item.id];
    commitResult({ ...cur, id: item.id, verdict: cur?.verdict ?? null, notes: cur?.notes ?? "", images });
  };
  /** Dictation appends to this item's notes. There is no blur to flush spoken
   *  text, so each settled phrase is committed as it lands. */
  const dictation = useDictation((txt) => {
    if (!item) return;
    const cur = resultsRef.current[item.id];
    const notes = cur?.notes ? `${cur.notes} ${txt}` : txt;
    commitResult({ ...cur, id: item.id, verdict: cur?.verdict ?? null, notes });
  });

  /** Capture what the reviewer is pointing at and attach it to THIS item. */
  const captureNow = async () => {
    if (!item) return;
    try {
      const shot = await capturePointer();
      setPreviews((p) => {
        const n = { ...p };
        for (const sh of shot.shots) n[sh.path] = sh.thumb;
        return n;
      });
      const existing = resultsRef.current[item.id]?.images ?? [];
      setImages([...existing, ...shot.shots.map((sh) => sh.path)]);
      setDropErr(null);
      setFlash(`Captured at ${shot.x},${shot.y}`);
    } catch (err) {
      setDropErr(`Couldn't capture the screen: ${err}`);
    }
  };
  // Registered once, but must always act on the item currently on screen — so
  // the shortcut calls through a ref that every render refreshes.
  const captureRef = useRef(captureNow);
  captureRef.current = captureNow;

  // A global shortcut, because the reviewer is in the app under test when they
  // want the shot; a keydown here would need this window focused first, which
  // defeats the point. Unregistered on unmount so a reopened QA doesn't stack
  // handlers, and so the combo goes back to the OS when QA isn't running.
  const [shortcutErr, setShortcutErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void register(CAPTURE_SHORTCUT, (e) => {
      // Fires for press AND release; without this every capture happens twice.
      if (e.state !== "Pressed") return;
      void captureRef.current();
    })
      .then(() => { if (live) setShortcutErr(null); })
      .catch((err) => {
        // Another app owns the combo. Say so: a silent no-op would look like the
        // capture itself is broken.
        if (live) setShortcutErr(`${CAPTURE_HINT} is taken by another app (${err})`);
      });
    return () => {
      live = false;
      void unregister(CAPTURE_SHORTCUT).catch(() => { /* never registered */ });
    };
  }, []);

  // Clear the confirmation on its own; it is a glance, not a message.
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 2200);
    return () => clearTimeout(t);
  }, [flash]);

  const onDropImages = async (e: React.DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return; // dragged text: let the textarea have it
    e.preventDefault();
    setDropping(false);
    if (!item) return;
    const files = filesFromDrop(e.dataTransfer);
    const images = files.filter(isImageFile);
    if (!images.length) {
      setDropErr(files.length ? "Only images can be attached here." : null);
      return;
    }
    setDropErr(files.length > images.length ? "Skipped the files that aren't images." : null);
    try {
      const saved = await Promise.all(
        images.map(async (file) => ({ file, path: await saveDroppedFile(file) })),
      );
      setPreviews((p) => {
        const n = { ...p };
        for (const { file, path } of saved) n[path] = URL.createObjectURL(file);
        return n;
      });
      const existing = resultsRef.current[item.id]?.images ?? [];
      setImages([...existing, ...saved.map((s) => s.path)]);
    } catch (err) {
      setDropErr(`Couldn't attach the image: ${err}`);
    }
  };

  const flush = () => {
    if (!item) return;
    const r = resultsRef.current[item.id];
    if (r) void emit(QA.result, r);
  };
  const decide = (verdict: Verdict) => {
    if (!item) return;
    const next: QaResult = { ...results[item.id], id: item.id, verdict, notes: results[item.id]?.notes ?? "" };
    setResults((r) => ({ ...r, [item.id]: next }));
    void emit(QA.result, next);
    // Advance to the next feature; on the last, stay (reviewer can close).
    setIdx((i) => Math.min(i + 1, items.length - 1));
  };

  const togglePin = async () => {
    const v = !pinned;
    setPinned(v);
    await getCurrentWindow().setAlwaysOnTop(v);
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden rounded-xl border border-accent/25 bg-panel text-gray-100 shadow-2xl">
      {/* Custom chrome: drag region + per-item progress dots + stick/close. */}
      <div
        data-tauri-drag-region
        className="flex shrink-0 items-center justify-between border-b border-edge bg-linear-to-r from-accent/15 via-transparent to-transparent px-3 py-1.5"
      >
        <span data-tauri-drag-region className="flex select-none items-center gap-2 text-[12px] font-semibold text-accent">
          <span><QaIcon /> <span className="text-grad">QA</span></span>
          {items.length > 0 && (
            <span data-tauri-drag-region className="flex items-center gap-1">
              {items.map((it, i) => {
                const v = results[it.id]?.verdict;
                const bg =
                  v === "approve" ? "bg-emerald-400" : v === "decline" ? "bg-red-400" : i === idx ? "bg-accent" : "bg-edge";
                return (
                  <button
                    key={it.id}
                    onClick={() => setIdx(i)}
                    title={it.title}
                    className={`h-2 w-2 rounded-full transition-all ${bg} ${i === idx ? "scale-125 ring-2 ring-accent/40" : "hover:scale-110"}`}
                  />
                );
              })}
              <span className="ml-1 text-[10px] font-normal text-muted">
                {idx + 1}/{items.length}
              </span>
            </span>
          )}
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={togglePin}
            title={pinned ? "Unpin (stop staying on top)" : "Pin above all windows"}
            className={`rounded-md px-1.5 py-0.5 text-[11px] transition-colors ${
              pinned ? "bg-accent/25 text-accent" : "text-muted hover:bg-edge"
            }`}
          >
            <PinIcon />
          </button>
          <button
            onClick={() => void getCurrentWindow().close()}
            title="Close QA (verdicts are sent)"
            className="rounded-md px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-red-500/20 hover:text-red-300"
          >
            <CloseIcon />
          </button>
        </div>
      </div>

      {!item ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted">
          {items.length === 0 ? "Loading QA…" : "End of QA."}
        </div>
      ) : (
        <div className="flex flex-1 flex-col overflow-y-auto px-3.5 py-3">
          <Checks items={items} checks={checks} logins={logins} act={(act, login) => void emit(QA.check, { act, login } satisfies QaCheckPayload)} />
          <div className="text-[15px] font-semibold leading-snug text-gray-50">{item.title}</div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            {item.branch && (
              <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-medium text-sky-300">
                <BranchIcon /> {item.branch}
              </span>
            )}
            <ServerChip
              label="server"
              server={feServer}
              canStart={!!item.startCommand}
              onStart={() => void emit(QA.startServer, { id: item.id, role: "frontend" })}
            />
            {item.backend && (
              <ServerChip
                label={`backend · ${item.backend.project}`}
                server={beServer}
                canStart
                onStart={() => void emit(QA.startServer, { id: item.id, role: "backend" })}
              />
            )}
          </div>

          <div className="mt-3 rounded-lg border border-edge bg-card/60 px-3 py-2">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
              What to check
            </div>
            {/* Steps as a list, however the orchestrator formatted them; prose is one. */}
            <ol className="space-y-1.5 text-xs leading-relaxed text-gray-300">
              {pointsIn(item).map((step, i) => {
                const on = ticked(result, points, i);
                return (
                  <li key={i}>
                    <label className="flex cursor-pointer gap-2">
                      <input type="checkbox" aria-label={`Step ${i + 1}`} checked={on} onChange={() => toggle(i)} className="mt-[3px] shrink-0 accent-accent" />
                      <span className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${on ? "text-muted" : ""}`}>
                        {stepsOf(item).length > 0 && <b className="mr-1 font-semibold text-accent">{i + 1}.</b>}
                        {step}
                      </span>
                    </label>
                    {points?.[i] && <Evidence point={points[i]} play={checks?.videos?.[item.id] ? play : undefined} />}
                  </li>
                );
              })}
            </ol>
            {checks?.videos?.[item.id] && <Film key={checks.videos[item.id]} path={checks.videos[item.id]} at={seek} />}
            {!!checks?.problems?.[item.id]?.length && (
              <details className="mt-2 text-[11px]">
                <summary className="cursor-pointer text-amber-300">The pages reported {checks.problems[item.id].length === 1 ? "a problem" : `${checks.problems[item.id].length} problems`} by themselves</summary>
                <ul className="mt-1 space-y-1 text-muted">{checks.problems[item.id].map((p) => <li key={p} className="break-words">{p}</li>)}</ul>
              </details>
            )}
          </div>

          <textarea
            value={result?.notes ?? ""}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={flush}
            onDragOver={(e) => {
              if (!dragHasFiles(e.dataTransfer)) return;
              e.preventDefault();
              setDropping(true);
            }}
            onDragLeave={() => setDropping(false)}
            onDrop={(e) => void onDropImages(e)}
            placeholder={`Notes (optional · kept even if you close) — talk instead of typing, drop screenshots here, or press ${CAPTURE_HINT} to capture what you're pointing at…`}
            className={`mt-3 min-h-[72px] flex-1 resize-none rounded-lg border bg-card px-3 py-2 text-xs leading-relaxed text-gray-100 outline-hidden transition-colors placeholder:text-muted focus:border-accent/60 focus:ring-1 focus:ring-accent/30 ${
              dropping ? "border-accent bg-accent/5" : "border-edge"
            }`}
          />

          {/* Talk the note instead of typing it: hands stay on the app under test. */}
          <div className="mt-1.5 flex items-center gap-2">
            <button
              onClick={dictation.toggle}
              disabled={!dictation.supported}
              title={
                dictation.supported
                  ? dictation.recording
                    ? "Stop dictating"
                    : "Dictate the note"
                  : "Dictation isn't available in this webview"
              }
              className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                dictation.recording
                  ? "border-pink-400 text-pink-200 ring-1 ring-pink-400/50"
                  : "border-edge text-muted hover:bg-edge hover:text-gray-200"
              }`}
            >
              <Neon
                src={micIcon}
                Icon={MicIcon}
                className={`h-4 w-4 rounded-sm ${dictation.recording ? "animate-pulse" : ""}`}
              />
              {dictation.recording ? "Listening… click to stop" : "Dictate"}
            </button>
          </div>

          {(result?.images?.length ?? 0) > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {result!.images!.map((path) => {
                const name = path.split(/[\\/]/).pop() ?? path;
                return (
                  <div key={path} title={path} className="group relative">
                    {previews[path] ? (
                      <img
                        src={previews[path]}
                        alt={name}
                        className="h-14 w-14 rounded-md border border-edge object-cover"
                      />
                    ) : (
                      <div className="flex h-14 max-w-[9rem] items-center rounded-md border border-edge bg-card px-2 text-[10px] text-muted">
                        <span className="truncate"><ImageIcon /> {name}</span>
                      </div>
                    )}
                    <button
                      onClick={() => setImages((result?.images ?? []).filter((p) => p !== path))}
                      title="Remove"
                      className="absolute -right-1 -top-1 hidden h-4 w-4 items-center justify-center rounded-full bg-red-500/80 text-[9px] text-white group-hover:flex"
                    >
                      <CloseIcon />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {dropErr && <p className="mt-1 text-[11px] text-red-300">{dropErr}</p>}
          {shortcutErr && <p className="mt-1 text-[11px] text-amber-300">{shortcutErr}</p>}
          {dictation.error && <p className="mt-1 text-[11px] text-amber-300"><MicIcon /> {dictation.error}</p>}
          {flash && <p className="mt-1 text-[11px] text-emerald-300"><CameraIcon /> {flash}</p>}

          <div className="mt-3 grid grid-cols-2 gap-2">
            <VerdictBtn active={result?.verdict === "approve"} tone="approve" onClick={() => decide("approve")}>
              <CheckIcon /> Approve
            </VerdictBtn>
            <VerdictBtn active={result?.verdict === "decline"} tone="decline" onClick={() => decide("decline")}>
              <CloseIcon /> Decline
            </VerdictBtn>
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[11px] text-muted">
            <button
              onClick={() => setIdx((i) => Math.max(0, i - 1))}
              disabled={idx === 0}
              className="rounded-md border border-transparent px-2 py-1 transition-colors enabled:hover:border-edge enabled:hover:bg-edge/60 enabled:hover:text-gray-200 disabled:opacity-40"
            >
              ← prev
            </button>
            <span className="text-[10px] text-muted">
              {Object.values(results).filter((r) => r.verdict).length}/{items.length} decided
            </span>
            <button
              onClick={() => setIdx((i) => Math.min(items.length - 1, i + 1))}
              disabled={idx >= items.length - 1}
              className="rounded-md border border-transparent px-2 py-1 transition-colors enabled:hover:border-edge enabled:hover:bg-edge/60 enabled:hover:text-gray-200 disabled:opacity-40"
            >
              next →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** What an agent did in the browser. `at` is a new object for each click on a step. */
function Film({ path, at }: { path: string; at: { s: number } | null }) {
  const video = useRef<HTMLVideoElement>(null);
  const [gone, setGone] = useState(false);
  const old = useRef(at);
  useEffect(() => {
    if (!at || at === old.current || !video.current) return;
    old.current = at;
    video.current.currentTime = Math.max(0, at.s - 1);
    video.current.scrollIntoView({ block: "nearest" });
    void video.current.play().catch(() => {});
  }, [at]);
  if (gone) return <p className="mt-2 text-[11px] text-muted">The video is not there any more, or plays only in your own player.</p>;
  return <video ref={video} controls muted preload="metadata" src={`${convertFileSrc(path)}#t=0.1`} onError={() => setGone(true)} aria-label="What the agent did" className="mt-2 aspect-video w-full rounded-md bg-black" />;
}

/** The checks for the whole QA, by commands or by an agent in a browser: asked for, read, run, or done. */
function Checks({ items, checks, logins, act }: { items: QaItem[]; checks?: QaChecks; logins: string[]; act: (a: QaCheckPayload["act"], login?: string) => void }) {
  const [as, setAs] = useState<string | null>(null);
  const login = as ?? logins[0] ?? "";
  const button = "shrink-0 rounded-md border border-edge px-2 py-1 text-[11px] text-gray-200 transition-colors hover:bg-edge";
  const all = Object.values(checks?.items ?? {}).flat();
  const commands = all.filter((p) => p.command);
  const busy = checks?.state === "writing" || checks?.state === "running" || checks?.state === "trying";
  const tried = all.some((p) => p.by === "browser") || !!checks?.videos;
  const asks = checks?.asks;
  if (items.every((it) => it.fork)) return null;
  if (checks?.state === "ready") {
    return (
      <div className="mb-3 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2">
        <p className="text-xs text-gray-200">Claude wrote {commands.length === 1 ? "this command" : `these ${commands.length} commands`}. Read {commands.length === 1 ? "it" : "them"} before OctoShell runs {commands.length === 1 ? "it" : "them"} on your computer.</p>
        {checks.note && <p className="mt-1 break-words text-[11px] text-amber-300">{checks.note}</p>}
        <div className="mt-2 max-h-60 space-y-2 overflow-y-auto">
          {items.map((it) => (checks.items[it.id] ?? []).map((p, i) => p.command && (
            <div key={`${it.id}:${i}`} className="text-[11px]">
              <p className="break-words text-muted">{it.title}, step {i + 1}: {pointsIn(it)[i]}</p>
              <pre className="mt-0.5 whitespace-pre-wrap break-all rounded-md bg-well/60 px-2 py-1 text-gray-200" title={checks.folders?.[it.id]}>{p.command}</pre>
            </div>
          )))}
        </div>
        <div className="mt-2 flex justify-end gap-2">
          <button onClick={() => act("stop")} className={button}>Don't run</button>
          <button onClick={() => act("run")} className="rounded-md bg-accent/25 px-2 py-1 text-[11px] font-semibold text-gray-100 hover:bg-accent/35">Run {commands.length}</button>
        </div>
      </div>
    );
  }
  return (
    <div className="mb-3 text-[11px] text-muted">
    {asks && (
      <div role="alert" className="mb-2 rounded-lg border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-xs text-gray-200">
        <p className="font-semibold">{asks.kind === "site" ? `May the agent open ${asks.what}?` : "Your turn: sign in in the agent's browser window"}</p>
        <p className="mt-1 break-words text-[11px] text-muted">
          {asks.kind === "site" ? "It is not on this computer. What it does there is real." : "It waits, does not see what you type, and the video pauses."}
          {asks.why && ` It says: ${asks.why}`}
        </p>
        <div className="mt-2 flex justify-end gap-2">
          <button onClick={() => act("no")} className={button}>{asks.kind === "site" ? "Don't allow" : "Not now"}</button>
          <button onClick={() => act("yes")} className="rounded-md bg-accent/25 px-2 py-1 text-[11px] font-semibold text-gray-100 hover:bg-accent/35">{asks.kind === "site" ? "Allow" : "Continue"}</button>
        </div>
      </div>
    )}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span role="status" className={`min-w-0 break-words ${checks?.state === "stopped" ? "text-amber-300" : ""}`}>
        {checks?.state === "writing" && "Claude reads the code and writes the checks…"}
        {checks?.state === "running" && `Checking, ${commands.filter((p) => p.state).length} of ${commands.length} done…`}
        {checks?.state === "trying" && `An agent tries it in a browser${items.length > 1 && checks.trying ? `: ${items.find((it) => it.id === checks.trying)?.title}` : ""}…`}
        {checks?.state === "stopped" && checks.note}
        {checks?.state === "done" && `${tried ? "Checked" : "Checked by commands"}: ${checksLine(all)}`}
        {checks?.state === "done" && checks.note && <span className="block text-amber-300">{checks.note}</span>}
      </span>
      <button
        onClick={() => act(busy ? "stop" : "write")}
        title={busy ? undefined : "Claude writes a command for each step that one can prove. You see them before they run. It uses some of your plan."}
        className={button}
      >
        {busy ? "Stop" : checks ? "Check again" : "Check what you can"}
      </button>
      {!busy && (
        <>
          {logins.length > 0 && (
            <select aria-label="Try it as" value={login} onChange={(e) => setAs(e.target.value)} className="max-w-32 rounded-md border border-edge bg-card px-1.5 py-1 text-[11px] text-gray-200">
              {logins.map((l) => <option key={l} value={l}>as {l}</option>)}
              <option value="">as a new visitor</option>
            </select>
          )}
          <button
            onClick={() => act("try", login || undefined)}
            title="Another agent than the one that wrote it clicks through the steps that no command has checked. It can't change code. With OBS open, you get a video. It uses some of your plan."
            className={button}
          >
            {tried ? "Try again in a browser" : "Try it in a browser"}
          </button>
        </>
      )}
    </div>
    </div>
  );
}

/** What a command or an agent found out about a step, or why it is left to you. */
function Evidence({ point, play }: { point: CheckPoint; play?: (s: number) => void }) {
  const { at } = point;
  const moment = at !== undefined && play && (
    <button onClick={() => play(at)} title="Show it in the video" className="ml-1.5 rounded-sm bg-edge/60 px-1 tabular-nums text-gray-200 hover:bg-edge">
      <StartIcon /> {Math.floor(at / 60)}:{String(Math.floor(at % 60)).padStart(2, "0")}
    </button>
  );
  if (point.why) return <p className="ml-5 mt-0.5 break-words text-[11px] text-muted">For you: {point.why}{moment}</p>;
  if (!point.state) return null;
  const passed = point.state === "passed";
  if (point.by === "browser") {
    return (
      <div className="ml-5 mt-0.5 break-words text-[11px] text-muted">
        <span className={passed ? "text-emerald-300" : "text-red-300"}>{passed ? "Passed in a browser" : "Failed in a browser"}</span>{moment}
        <p>{point.output}{point.saw && <> The page showed: <q className="text-gray-300">{point.saw}</q></>}</p>
      </div>
    );
  }
  return (
    <details className="ml-5 mt-0.5 text-[11px]">
      <summary className={`cursor-pointer ${passed ? "text-emerald-300" : "text-red-300"}`}>{passed ? "A command proved it" : "The check failed"}</summary>
      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-well/60 px-2 py-1 text-gray-300">{`> ${point.command}\n${point.output || "(it printed nothing)"}`}</pre>
    </details>
  );
}

/** A start/running chip for one managed server (frontend or backend): shows a
 *  Start button until it's up, then the clickable URL to copy. */
function ServerChip({
  label,
  server,
  canStart,
  onStart,
}: {
  label: string;
  server?: QaServerPayload;
  canStart: boolean;
  onStart: () => void;
}) {
  const msg = server?.message;
  const degraded = server?.status === "warning";
  if (server?.url) {
    // Started — but if degraded (e.g. ran from base/dev), say so LOUDLY: amber chip
    // + the reason inline, so the user doesn't unknowingly QA stale code.
    return (
      <span className="inline-flex max-w-[24rem] flex-col gap-0.5">
        <button
          onClick={() => void navigator.clipboard?.writeText(server.url!)}
          title={msg ? `${label} — ${msg}` : `${label} — copy URL`}
          className={`rounded-sm px-1.5 py-0.5 ${degraded ? "bg-amber-500/20 text-amber-200" : "bg-edge/60 text-emerald-300/90"}`}
        >
          {degraded && <><WarningIcon />{" "}</>}{server.url.replace(/^https?:\/\//, "")} <CopyIcon />
        </button>
        {degraded && msg && <span className="text-[10px] leading-snug text-amber-300/90">{msg}</span>}
      </span>
    );
  }
  if (!canStart) return null;
  return (
    <span className="inline-flex max-w-[24rem] flex-col gap-0.5">
      <button
        onClick={onStart}
        disabled={server?.status === "starting"}
        title={msg}
        className="rounded-sm bg-sky-500/25 px-1.5 py-0.5 text-sky-100 hover:bg-sky-500/35 disabled:opacity-60"
      >
        {server?.status === "starting"
          ? `starting ${label}…`
          : server?.status === "error"
            ? <><WarningIcon /> {label} — retry</>
            : <><StartIcon /> {label}</>}
      </button>
      {server?.status === "error" && msg && (
        <span className="text-[10px] leading-snug text-red-300/90">{msg}</span>
      )}
    </span>
  );
}

function VerdictBtn({
  active,
  tone,
  onClick,
  children,
}: {
  active: boolean;
  tone: Verdict;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const tones: Record<Verdict, string> = {
    approve: active
      ? "border-emerald-500/60 bg-emerald-500/30 text-emerald-100 shadow-[0_0_12px_rgba(16,185,129,0.25)]"
      : "border-edge text-emerald-300/80 hover:border-emerald-500/40 hover:bg-emerald-500/15 hover:text-emerald-200",
    decline: active
      ? "border-red-500/60 bg-red-500/30 text-red-100 shadow-[0_0_12px_rgba(239,68,68,0.25)]"
      : "border-edge text-red-300/80 hover:border-red-500/40 hover:bg-red-500/15 hover:text-red-200",
  };
  return (
    <button
      onClick={onClick}
      className={`rounded-lg border px-2 py-1.5 text-xs font-semibold transition-all ${tones[tone]}`}
    >
      {children}
    </button>
  );
}
