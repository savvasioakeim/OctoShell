import { useEffect, useRef, useState } from "react";
import { stepsOf } from "./parseQa";
import { dragHasFiles, filesFromDrop, isImageFile, saveDroppedFile } from "../util/drop";
import { captureHint, captureShortcut, capturePointer } from "./captureShot";
import { useDictation } from "../voice/useDictation";
import { Icon, BrandGradient } from "../ui/icons";
import { useAdapt } from "../util/usePalette";
import { TEXT_CONTRAST } from "../util/theme";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emit, listen } from "@tauri-apps/api/event";
import {
  QA,
  type AutoQaPoint,
  type QaAutoQaPayload,
  type QaItem,
  type QaLoadPayload,
  type QaPrMergePayload,
  type QaResult,
  type QaServerPayload,
  type Verdict,
} from "./qaTypes";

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
  const [pinned, setPinned] = useState(true);
  const [notices, setNotices] = useState<string[]>([]);
  // False until the first load arrives, so an empty pass isn't "Loading" forever.
  const [loaded, setLoaded] = useState(false);
  const adapt = useAdapt();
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
      setIdx(0);
      // Start from the verdicts this QA was saved with (reopened from history),
      // or from nothing. Never from whatever the previous QA left in this window.
      setResults(Object.fromEntries((e.payload.results ?? []).map((r) => [r.id, r])));
      setNotices(e.payload.notices ?? []);
      setLoaded(true);
    }).then((u) => unsubs.push(u));
    void listen<QaPrMergePayload>(QA.prMerge, (e) => {
      const { id, merge } = e.payload;
      setItems((list) => list.map((it) => (it.id === id && it.pr ? { ...it, pr: { ...it.pr, merge } } : it)));
    }).then((u) => unsubs.push(u));
    // Auto-QA's ticks join whatever was ticked here. It never decides a
    // verdict: that stays a person's tick or Accept.
    void listen<QaAutoQaPayload>(QA.autoQa, (e) => {
      const { id, auto, checked } = e.payload;
      setItems((list) => list.map((it) => (it.id === id && it.pr ? { ...it, pr: { ...it.pr, auto } } : it)));
      setResults((r) => {
        const cur = r[id];
        const next = checked.map((c, i) => c || !!cur?.checked?.[i]);
        return { ...r, [id]: { ...cur, id, verdict: cur?.verdict ?? null, notes: cur?.notes ?? "", checked: next } };
      });
    }).then((u) => unsubs.push(u));
    void listen<string[]>(QA.notices, (e) => setNotices(e.payload)).then((u) => unsubs.push(u));
    void listen<QaServerPayload>(QA.server, (e) => {
      setServers((s) => ({ ...s, [`${e.payload.id}:${e.payload.role}`]: e.payload }));
    }).then((u) => unsubs.push(u));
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
    const combo = captureShortcut();
    void register(combo, (e) => {
      // Fires for press AND release; without this every capture happens twice.
      if (e.state !== "Pressed") return;
      void captureRef.current();
    })
      .then(() => { if (live) setShortcutErr(null); })
      .catch((err) => {
        // Another app owns the combo. Say so: a silent no-op would look like the
        // capture itself is broken.
        if (live) setShortcutErr(`${captureHint()} is taken by another app (${err})`);
      });
    return () => {
      live = false;
      void unregister(combo).catch(() => { /* never registered */ });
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
  // A pull request's tab has a box per step. Accepting it ticks them all, and
  // ticking the last one by hand counts as accepting it. Boxes Auto-QA ticked
  // alone don't: the tab is tested once a person accepts it.
  const steps = item ? stepsOf(item) : [];
  const checked = steps.map((_, i) => !!result?.checked?.[i]);
  const tested = !!item?.pr && steps.length > 0 && checked.every(Boolean) && result?.verdict === "approve";
  const toggleStep = (i: number) => {
    if (!item) return;
    const cur = resultsRef.current[item.id];
    const nextChecked = steps.map((_, j) => (j === i ? !checked[j] : checked[j]));
    const all = nextChecked.every(Boolean);
    const verdict = all ? "approve" : cur?.verdict === "approve" ? null : cur?.verdict ?? null;
    const next: QaResult = { ...cur, id: item.id, verdict, notes: cur?.notes ?? "", checked: nextChecked };
    setResults((r) => ({ ...r, [item.id]: next }));
    void emit(QA.result, next);
  };
  const decide = (verdict: Verdict) => {
    if (!item) return;
    const next: QaResult = {
      ...results[item.id],
      id: item.id,
      verdict,
      notes: results[item.id]?.notes ?? "",
      ...(item.pr && verdict === "approve" ? { checked: steps.map(() => true) } : {}),
    };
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
      <BrandGradient />
      {/* Custom chrome: drag region + per-item progress dots + stick/close. */}
      <div
        data-tauri-drag-region
        className="flex shrink-0 items-center justify-between border-b border-edge bg-linear-to-r from-accent/15 via-transparent to-transparent px-3 py-1.5"
      >
        <span data-tauri-drag-region className="flex select-none items-center gap-2 text-[12px] font-semibold text-accent">
          <span className="inline-flex items-center gap-1.5"><Icon name="qa" brand className="h-3.5 w-3.5" /> <span className="text-grad">QA</span></span>
          {items.length > 0 && (
            <span data-tauri-drag-region className="flex items-center gap-1">
              {items.map((it, i) => {
                const v = results[it.id]?.verdict;
                if (it.pr) {
                  // A pull request gets a real tab with its number, so a pass
                  // over several PRs reads as one tab each.
                  const tone =
                    v === "approve"
                      ? "border-emerald-500/50 text-emerald-300"
                      : v === "decline"
                        ? "border-red-500/50 text-red-300"
                        : "border-edge text-muted";
                  return (
                    <button
                      key={it.id}
                      onClick={() => setIdx(i)}
                      title={it.title}
                      className={`inline-flex items-center gap-0.5 rounded-md border px-1.5 py-px text-[10px] font-medium transition-colors ${tone} ${
                        i === idx ? "bg-accent/20 ring-1 ring-accent/40" : "hover:bg-edge/60"
                      }`}
                    >
                      #{it.pr.number}
                      {v === "approve" ? <Icon name="circle-check" className="h-3 w-3" /> : v === "decline" ? <Icon name="circle-x" className="h-3 w-3" /> : null}
                    </button>
                  );
                }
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
            <Icon name="pin" className="h-3 w-3" />
          </button>
          <button
            onClick={() => void getCurrentWindow().close()}
            title="Close QA (verdicts are sent)"
            className="rounded-md px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-red-500/20 hover:text-red-300"
          >
            <Icon name="x" className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Above the items, and shown even when no item is left to show: a pass
          whose every PR was left out still says why. */}
      {notices.length > 0 && (
        <div className="mx-3.5 mt-3 max-h-32 shrink-0 space-y-0.5 overflow-y-auto rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
          {notices.map((n, i) => (
            <p key={i}>{n}</p>
          ))}
        </div>
      )}

      {!item ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted">
          {!loaded ? "Loading QA…" : items.length === 0 ? "Nothing to test in this pass." : "End of QA."}
        </div>
      ) : (
        <div className="flex flex-1 flex-col overflow-y-auto px-3.5 py-3">
          <div className="text-[15px] font-semibold leading-snug text-gray-50">{item.title}</div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            {item.branch && (
              <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-medium text-sky-300">
                <Icon name="git-branch" className="h-3 w-3" /> {item.branch}
              </span>
            )}
            {tested && (
              <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-300">
                <Icon name="circle-check" className="h-3 w-3" /> Manually tested
              </span>
            )}
            {item.pr?.merge && (
              <span
                title={item.pr.merge.error}
                className={`rounded-md border px-2 py-0.5 font-medium ${
                  item.pr.merge.state === "failed"
                    ? "border-red-500/40 bg-red-500/10 text-red-300"
                    : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                }`}
              >
                {item.pr.merge.state === "merging"
                  ? "Merging on GitHub…"
                  : item.pr.merge.state === "merged"
                    ? "Merged on GitHub"
                    : "Not merged on GitHub"}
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

          {item.pr?.merge?.state === "failed" && item.pr.merge.error && (
            <p className="mt-1.5 text-[11px] leading-snug text-red-300">{item.pr.merge.error}</p>
          )}
          <div className="mt-3 rounded-lg border border-edge bg-card/60 px-3 py-2">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
              What to check
            </div>
            {(() => {
              // Steps as a real list, one per line, however the orchestrator
              // formatted them; unstructured prose falls back to a paragraph.
              if (item.pr && steps.length > 0) {
                return (
                  <ul className="space-y-1.5 text-xs leading-relaxed text-gray-300">
                    {steps.map((step, i) => (
                      <li key={i}>
                        <label className="flex cursor-pointer gap-2">
                          <input
                            type="checkbox"
                            checked={checked[i]}
                            onChange={() => toggleStep(i)}
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
                          />
                          <span className={`min-w-0 flex-1 whitespace-pre-wrap ${checked[i] ? "text-muted" : ""}`}>
                            {step}
                          </span>
                        </label>
                        {item.pr?.auto?.[i] && <AutoQaNote point={item.pr.auto[i]} />}
                      </li>
                    ))}
                  </ul>
                );
              }
              if (steps.length === 0) {
                return <p className="whitespace-pre-wrap text-xs leading-relaxed text-gray-300">{item.whatToCheck}</p>;
              }
              return (
                <ol className="space-y-1.5 text-xs leading-relaxed text-gray-300">
                  {steps.map((step, i) => (
                    <li key={i} className="flex gap-2">
                      <span className="mt-px flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent/20 text-[10px] font-semibold text-accent">
                        {i + 1}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap">{step}</span>
                    </li>
                  ))}
                </ol>
              );
            })()}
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
            placeholder={`Notes (optional, kept even if you close). Talk instead of typing, drop screenshots here, or press ${captureHint()} to capture what you're pointing at…`}
            className={`mt-3 min-h-[72px] flex-1 resize-none rounded-lg border bg-card px-3 py-2 text-xs leading-relaxed text-gray-100 outline-hidden transition-colors placeholder:text-muted focus:border-accent/60 focus:ring-1 focus:ring-accent/30 ${
              dropping ? "border-accent bg-accent/5" : "border-edge"
            }`}
          />

          {/* Talk the note instead of typing it: hands stay on the app under test. */}
          <div className="mt-1.5 flex items-center gap-2">
            <button
              onClick={dictation.toggle}
              disabled={!dictation.supported || dictation.thinking}
              title={
                !dictation.supported
                  ? "Dictation isn't available in this webview"
                  : dictation.thinking
                  ? "Transcribing what you said"
                  : dictation.recording
                  ? "Stop dictating"
                  : "Dictate the note"
              }
              // The mic keeps its own colour (pink), as the input's does, so it
              // is told apart from attach at a glance; the states keep theirs.
              style={dictation.recording || dictation.thinking ? undefined : { color: adapt("#e879f9", TEXT_CONTRAST) }}
              className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors disabled:cursor-not-allowed ${
                dictation.recording
                  ? "border-pink-400 text-pink-200 ring-1 ring-pink-400/50"
                  : dictation.thinking
                  ? "border-accent/60 text-accent"
                  : "border-current/40 bg-current/10 hover:bg-current/20 disabled:opacity-40"
              }`}
            >
              <Icon
                name="mic"
                className={`h-4 w-4 ${dictation.recording || dictation.thinking ? "animate-pulse" : ""}`}
              />
              {dictation.thinking
                ? "Transcribing…"
                : dictation.recording
                ? "Listening… click to stop"
                : "Dictate"}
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
                        <Icon name="image" className="mr-1 h-3 w-3" />
                        <span className="truncate">{name}</span>
                      </div>
                    )}
                    <button
                      onClick={() => setImages((result?.images ?? []).filter((p) => p !== path))}
                      title="Remove"
                      className="absolute -right-1 -top-1 hidden h-4 w-4 items-center justify-center rounded-full bg-red-500/80 text-[9px] text-white group-hover:flex"
                    >
                      <Icon name="x" className="h-2.5 w-2.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {dropErr && <p className="mt-1 text-[11px] text-red-300">{dropErr}</p>}
          {shortcutErr && <p className="mt-1 text-[11px] text-amber-300">{shortcutErr}</p>}
          {dictation.error && <p className="mt-1 text-[11px] text-amber-300"><Icon name="mic" className="mr-1 inline-block h-3 w-3 align-[-0.125em]" />{dictation.error}</p>}
          {flash && <p className="mt-1 text-[11px] text-emerald-300"><Icon name="camera" className="mr-1 inline-block h-3 w-3 align-[-0.125em]" />{flash}</p>}

          <div className="mt-3 grid grid-cols-2 gap-2">
            <VerdictBtn active={result?.verdict === "approve"} tone="approve" onClick={() => decide("approve")}>
              <span className="inline-flex items-center gap-1.5">
                <Icon name="check" className="h-3.5 w-3.5" />
                {item.pr ? "Accept" : "Approve"}
              </span>
            </VerdictBtn>
            <VerdictBtn active={result?.verdict === "decline"} tone="decline" onClick={() => decide("decline")}>
              <span className="inline-flex items-center gap-1.5">
                <Icon name="x" className="h-3.5 w-3.5" />
                Decline
              </span>
            </VerdictBtn>
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[11px] text-muted">
            <button
              onClick={() => setIdx((i) => Math.max(0, i - 1))}
              disabled={idx === 0}
              className="inline-flex items-center gap-1 rounded-md border border-transparent px-2 py-1 transition-colors enabled:hover:border-edge enabled:hover:bg-edge/60 enabled:hover:text-gray-200 disabled:opacity-40"
            >
              <Icon name="arrow-left" className="h-3 w-3" /> prev
            </button>
            <span className="text-[10px] text-muted">
              {items.filter((it) => results[it.id]?.verdict).length}/{items.length} decided
            </span>
            <button
              onClick={() => setIdx((i) => Math.min(items.length - 1, i + 1))}
              disabled={idx >= items.length - 1}
              className="inline-flex items-center gap-1 rounded-md border border-transparent px-2 py-1 transition-colors enabled:hover:border-edge enabled:hover:bg-edge/60 enabled:hover:text-gray-200 disabled:opacity-40"
            >
              next <Icon name="arrow-right" className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}
    </div>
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
          className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 ${degraded ? "bg-amber-500/20 text-amber-200" : "bg-edge/60 text-emerald-300/90"}`}
        >
          {degraded && <Icon name="triangle-alert" className="h-3 w-3" />}
          {server.url.replace(/^https?:\/\//, "")} <Icon name="copy" className="h-3 w-3" />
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
        className="inline-flex items-center gap-1 rounded-sm bg-sky-500/25 px-1.5 py-0.5 text-sky-100 hover:bg-sky-500/35 disabled:opacity-60"
      >
        {server?.status === "starting" ? (
          `starting ${label}…`
        ) : server?.status === "error" ? (
          <>
            <Icon name="triangle-alert" className="h-3 w-3" /> {`${label} — retry`}
          </>
        ) : (
          <>
            <Icon name="play" className="h-3 w-3" /> {label}
          </>
        )}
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

/** What Auto-QA found for one point: the check that proved it, or failed,
 *  with its output, or why it's left for a person. Outside the box's label, so
 *  the checkbox keeps the point's text as its name. */
function AutoQaNote({ point }: { point: AutoQaPoint }) {
  if (point.state === "eyes") {
    return (
      <p className="ml-5.5 mt-0.5 text-[11px] leading-snug text-amber-300">
        <Icon name="hand" className="mr-1 inline-block h-3 w-3 align-[-0.125em]" />
        Needs your eyes{point.why ? `: ${point.why}` : ""}
      </p>
    );
  }
  const proved = point.state === "proved";
  return (
    <details className="ml-5.5 mt-0.5 text-[11px] leading-snug">
      <summary className={`cursor-pointer ${proved ? "text-emerald-300" : "text-red-300"}`}>
        <Icon name={proved ? "circle-check" : "circle-x"} className="mr-1 inline-block h-3 w-3 align-[-0.125em]" />
        {proved ? "Proved by Auto-QA" : "Auto-QA check failed"}
      </summary>
      <div className="mt-1 rounded-md border border-edge bg-card/60 p-1.5 font-mono text-[10.5px] text-gray-300">
        <div className="whitespace-pre-wrap break-all">$ {point.command}</div>
        <div className="text-muted">{point.code == null ? "stopped at the time limit" : `exit ${point.code}`}</div>
        {point.output && <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all">{point.output}</pre>}
      </div>
    </details>
  );
}
