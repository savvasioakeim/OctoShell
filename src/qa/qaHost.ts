// Main-window side of QA Mode: spawns the floating QA webview, feeds it the
// items, relays "start server" requests to the managed-service layer, and
// delivers the reviewer's verdicts back to the caller (AiSidebar) when the window
// closes. The QA webview has no access to the main app's state, so every
// interaction crosses via Tauri events (see QA in qaTypes).

import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  QA,
  type QaAutoQaPayload,
  type QaItem,
  type QaPrMergePayload,
  type QaResult,
  type QaServerPayload,
  type QaStartServerPayload,
  type ServerRole,
} from "./qaTypes";

export interface QaHandlers {
  /** Start this feature's managed server of the given role (frontend or backend).
   *  Resolve with the URL and an optional `warning` (started but degraded — e.g.
   *  fell back to the base checkout because no worktree matched the branch). THROW
   *  a descriptive Error to fail loudly (surfaced as the error reason), instead of
   *  returning undefined silently. */
  onStartServer: (item: QaItem, role: ServerRole) => Promise<{ url?: string; warning?: string } | undefined>;
  /** The reviewer finished/closed — final verdicts (incl. notes-only items). */
  onClosed: (results: QaResult[]) => void;
  /** Each decision, tick or note as it happens, for a caller that acts before
   *  the window closes (manual testing marks a PR tested on its last tick). */
  onResult?: (result: QaResult) => void;
}

// One QA session at a time; tear down the previous wiring before a new open.
let active: (() => void) | null = null;
// The open in flight, so two calls in one tick (two QA offers confirmed at once,
// say) cannot both decide the window does not exist yet and both create the
// label "qa". The second call waits, then takes the reuse path below.
let opening: Promise<void> | null = null;
// Items the live window is showing, so a second offer ADDS to the session
// instead of replacing it: the point of QA is to walk everything in one pass.
let liveItems: QaItem[] = [];
// Verdicts the window was opened with (reopened history), extended when another
// session is folded in. Later entries win, so reopening a session twice does not
// resurrect its older verdicts.
let liveResults: QaResult[] | undefined;
// Lines shown above the items; the newest open that brings any replaces them.
// An open with `replaces` owns its items: known ones are refreshed, and ones it
// claims but no longer brings leave the window.
let liveNotices: string[] | undefined;
// Who asked for which items. Folding a second session into the open window must
// not lose its verdicts: on close each caller gets back the results for the
// items it brought, and a server start goes to the caller that owns the item.
let liveOwners: { ids: Set<string>; handlers: QaHandlers }[] = [];

function ownerOf(id: string): QaHandlers | undefined {
  return liveOwners.find((o) => o.ids.has(id))?.handlers;
}

function mergeResults(a: QaResult[] | undefined, b: QaResult[] | undefined): QaResult[] | undefined {
  if (!a) return b;
  if (!b) return a;
  const byId = new Map(a.map((r) => [r.id, r]));
  for (const r of b) byId.set(r.id, r);
  return [...byId.values()];
}

export interface QaOpenExtras {
  /** Lines shown above the items. An empty list clears the ones shown. */
  notices?: string[];
  /** Items of the open window that belong to this caller: refreshed from
   *  `items`, or dropped when `items` no longer has them. */
  replaces?: (id: string) => boolean;
}

export function openQaWindow(
  items: QaItem[],
  handlers: QaHandlers,
  /** Earlier verdicts to restore (reopening from QA history). */
  results?: QaResult[],
  extras?: QaOpenExtras,
): Promise<void> {
  const next = (opening ?? Promise.resolve())
    .catch(() => {})
    .then(() => openQaWindowInner(items, handlers, results, extras));
  // The chain, never the caller's rejection: one failed open must not wedge the
  // queue for the next one.
  opening = next.catch(() => {});
  return next;
}

async function openQaWindowInner(
  items: QaItem[],
  handlers: QaHandlers,
  results?: QaResult[],
  extras?: QaOpenExtras,
): Promise<void> {
  const notices = extras?.notices;
  // Already showing a session: fold these features into it rather than opening a
  // second window (two windows with the same label is a hard error, and two QA
  // passes at once is not a thing a person can do anyway).
  const open = await WebviewWindow.getByLabel("qa");
  if (open && active) {
    const incoming = new Map(items.map((i) => [i.id, i]));
    const owned = extras?.replaces;
    if (owned) liveItems = liveItems.filter((i) => !owned(i.id) || incoming.has(i.id)).map((i) => incoming.get(i.id) ?? i);
    const known = new Set(liveItems.map((i) => i.id));
    const added = items.filter((i) => !known.has(i.id));
    liveItems = [...liveItems, ...added];
    if (owned) {
      // The newest open owns everything it claims, so results go to the
      // handlers that know the current items, not to an earlier pass's.
      for (const o of liveOwners) for (const id of [...o.ids]) if (owned(id)) o.ids.delete(id);
      liveOwners.push({ ids: new Set(items.map((i) => i.id)), handlers });
    } else if (added.length) liveOwners.push({ ids: new Set(added.map((i) => i.id)), handlers });
    // A dropped item's verdict goes with it, so the window never counts a
    // decision for an item it no longer shows.
    const shown = new Set(liveItems.map((i) => i.id));
    liveResults = mergeResults(liveResults?.filter((r) => shown.has(r.id)), results);
    if (notices) liveNotices = notices;
    await open.setFocus();
    void emitTo("qa", QA.load, { items: liveItems, results: liveResults, notices: liveNotices });
    return;
  }
  active?.();
  liveItems = items;
  liveResults = results;
  liveNotices = notices;
  liveOwners = [{ ids: new Set(items.map((i) => i.id)), handlers }];
  const unsubs: Array<() => void> = [];
  const cleanup = () => {
    unsubs.forEach((u) => u());
    if (active === cleanup) active = null;
  };
  active = cleanup;

  // The window asks for its items on mount. `liveItems`, not `items`: a second
  // offer folded in while the window was still booting must not be dropped.
  unsubs.push(
    await listen(QA.ready, () =>
      void emitTo("qa", QA.load, { items: liveItems, results: liveResults, notices: liveNotices }),
    ),
  );

  // Live decisions, for the callers that act on them before the close.
  unsubs.push(
    await listen<QaResult>(QA.result, (e) => {
      const r = e.payload;
      if (!liveItems.some((it) => it.id === r.id)) return;
      liveResults = mergeResults(liveResults, [r]);
      ownerOf(r.id)?.onResult?.(r);
    }),
  );

  // Relay a "start server" click to the managed-service layer, echoing status.
  unsubs.push(
    await listen<QaStartServerPayload>(QA.startServer, async (e) => {
      const { id, role } = e.payload;
      const item = liveItems.find((it) => it.id === id);
      if (!item) return;
      const starting: QaServerPayload = { id, role, status: "starting" };
      void emitTo("qa", QA.server, starting);
      // Fail LOUD: a thrown error carries its reason; a returned `warning` means
      // "started but degraded" (e.g. ran from base/dev because no worktree matched).
      let res: { url?: string; warning?: string } | undefined;
      let errMsg: string | undefined;
      try {
        res = await (ownerOf(item.id) ?? handlers).onStartServer(item, role);
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      const url = res?.url;
      const warning = res?.warning;
      const status: QaServerPayload["status"] = errMsg
        ? "error"
        : url
          ? warning
            ? "warning"
            : "running"
          : "error";
      const message = errMsg ?? warning ?? (url ? undefined : "could not start the server (no matching project/worktree open)");
      void emitTo("qa", QA.server, { id, role, status, url, message });
    }),
  );

  // Final verdicts on close.
  unsubs.push(
    await listen<{ results: QaResult[] }>(QA.closed, (e) => {
      const all = e.payload.results ?? [];
      for (const o of liveOwners) o.handlers.onClosed(all.filter((r) => o.ids.has(r.id)));
      liveItems = [];
      liveResults = undefined;
      liveNotices = undefined;
      liveOwners = [];
      cleanup();
    }),
  );

  // Re-use an open QA window whose session we no longer own (a leftover from a
  // previous chat); else create it (≈ 1/3 × 1/2 screen).
  const existing = await WebviewWindow.getByLabel("qa");
  if (existing) {
    await existing.setFocus();
    void emitTo("qa", QA.load, { items: liveItems, results: liveResults, notices: liveNotices });
    return;
  }
  const w = Math.max(320, Math.round((window.screen.availWidth || 1280) / 3));
  const h = Math.max(360, Math.round((window.screen.availHeight || 800) / 2));
  const win = new WebviewWindow("qa", {
    url: "/",
    title: "OctoShell · QA",
    width: w,
    height: h,
    minWidth: 280,
    minHeight: 320,
    resizable: true,
    alwaysOnTop: true,
    decorations: false,
    // Like the main window: without this Tauri claims every file drop natively
    // and the page never sees it, so a dropped screenshot would silently vanish.
    dragDropEnabled: false,
  });
  void win.once("tauri://error", (e) => {
    console.error("QA window failed:", e);
    cleanup();
  });
}

/** Tell the open QA window how a pull request's merge on GitHub went, and keep
 *  it on the item so a reload of the window shows it too. */
export function showQaPrMerge(p: QaPrMergePayload): void {
  liveItems = liveItems.map((it) => (it.id === p.id && it.pr ? { ...it, pr: { ...it.pr, merge: p.merge } } : it));
  void emitTo("qa", QA.prMerge, p);
}

/** Tell the open QA window what Auto-QA found for an item and which boxes it
 *  ticked, and keep both so a reload of the window shows them too. */
export function showQaAutoQa(p: QaAutoQaPayload): void {
  if (!liveItems.some((it) => it.id === p.id)) return;
  liveItems = liveItems.map((it) => (it.id === p.id && it.pr ? { ...it, pr: { ...it.pr, auto: p.auto } } : it));
  const cur = liveResults?.find((r) => r.id === p.id);
  liveResults = mergeResults(liveResults, [{ id: p.id, verdict: cur?.verdict ?? null, notes: cur?.notes ?? "", ...cur, checked: p.checked }]);
  void emitTo("qa", QA.autoQa, p);
}

/** Replace the lines above the items, while the window shows items `owns`
 *  claims (another pass's window keeps its own lines). */
export function showQaNotices(notices: string[], owns: (id: string) => boolean): void {
  if (!liveItems.some((it) => owns(it.id))) return;
  liveNotices = notices;
  void emitTo("qa", QA.notices, notices);
}
