// Main-window side of QA Mode: spawns the floating QA webview, feeds it the
// items, relays "start server" requests to the managed-service layer, and
// delivers the reviewer's verdicts back to the caller (AiSidebar) when the window
// closes. The QA webview has no access to the main app's state, so every
// interaction crosses via Tauri events (see QA in qaTypes).

import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  QA,
  type QaItem,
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

export function openQaWindow(items: QaItem[], handlers: QaHandlers): Promise<void> {
  const next = (opening ?? Promise.resolve())
    .catch(() => {})
    .then(() => openQaWindowInner(items, handlers));
  // The chain, never the caller's rejection: one failed open must not wedge the
  // queue for the next one.
  opening = next.catch(() => {});
  return next;
}

async function openQaWindowInner(items: QaItem[], handlers: QaHandlers): Promise<void> {
  // Already showing a session: fold these features into it rather than opening a
  // second window (two windows with the same label is a hard error, and two QA
  // passes at once is not a thing a person can do anyway).
  const open = await WebviewWindow.getByLabel("qa");
  if (open && active) {
    const known = new Set(liveItems.map((i) => i.id));
    liveItems = [...liveItems, ...items.filter((i) => !known.has(i.id))];
    await open.setFocus();
    void emitTo("qa", QA.load, { items: liveItems });
    return;
  }
  active?.();
  liveItems = items;
  const unsubs: Array<() => void> = [];
  const cleanup = () => {
    unsubs.forEach((u) => u());
    if (active === cleanup) active = null;
  };
  active = cleanup;

  // The window asks for its items on mount. `liveItems`, not `items`: a second
  // offer folded in while the window was still booting must not be dropped.
  unsubs.push(await listen(QA.ready, () => void emitTo("qa", QA.load, { items: liveItems })));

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
        res = await handlers.onStartServer(item, role);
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
      handlers.onClosed(e.payload.results ?? []);
      liveItems = [];
      cleanup();
    }),
  );

  // Re-use an open QA window whose session we no longer own (a leftover from a
  // previous chat); else create it (≈ 1/3 × 1/2 screen).
  const existing = await WebviewWindow.getByLabel("qa");
  if (existing) {
    await existing.setFocus();
    void emitTo("qa", QA.load, { items: liveItems });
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
  });
  void win.once("tauri://error", (e) => {
    console.error("QA window failed:", e);
    cleanup();
  });
}
