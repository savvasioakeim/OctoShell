// Main-window side of QA Mode: spawns the floating QA webview, feeds it the
// items, relays "start server" requests to the managed-service layer, and
// delivers the reviewer's verdicts back to the caller (AiSidebar) when the window
// closes. The QA webview has no access to the main app's state, so every
// interaction crosses via Tauri events (see QA in qaTypes).

import { invoke } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  QA,
  type QaCheckPayload,
  type QaChecks,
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
  checks: { get: () => QaChecks | undefined; subscribe: (fn: () => void) => () => void; act: (a: QaCheckPayload) => void; logins: () => string[] };
  /** The reviewer finished/closed — final verdicts (incl. notes-only items). */
  onClosed: (results: QaResult[]) => void;
}

// One QA session at a time; tear down the previous wiring before a new open.
let active: (() => void) | null = null;

export async function openQaWindow(
  items: QaItem[],
  handlers: QaHandlers,
  /** Earlier verdicts to restore (reopening from QA history). */
  results?: QaResult[],
): Promise<void> {
  active?.();
  const unsubs: Array<() => void> = [];
  const cleanup = () => {
    unsubs.forEach((u) => u());
    if (active === cleanup) active = null;
  };
  active = cleanup;

  const load = async () => {
    const checks = handlers.checks.get();
    // After a restart the videos have to be let in again, before a window can play them.
    const paths = Object.values(checks?.videos ?? {});
    if (paths.length) await invoke("clip_sizes", { paths }).catch(() => {});
    await emitTo("qa", QA.load, { items, results, checks, logins: handlers.checks.logins() });
  };
  // The window asks for its items on mount.
  unsubs.push(await listen(QA.ready, () => void load()));
  // One at a time: two that are under way together can arrive the wrong way round.
  let sending: Promise<void> | null = null;
  let again = false;
  const tell = () => {
    again = true;
    sending ??= (async () => {
      while (again) {
        again = false;
        await emitTo("qa", QA.checks, { checks: handlers.checks.get() }).catch(() => {});
      }
      sending = null;
    })();
  };
  unsubs.push(handlers.checks.subscribe(tell));
  unsubs.push(await listen<QaCheckPayload>(QA.check, (e) => handlers.checks.act(e.payload)));

  // Relay a "start server" click to the managed-service layer, echoing status.
  unsubs.push(
    await listen<QaStartServerPayload>(QA.startServer, async (e) => {
      const { id, role } = e.payload;
      const item = items.find((it) => it.id === id);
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
      cleanup();
    }),
  );

  // Re-use an open QA window if there is one; else create it (≈ 1/3 × 1/2 screen).
  const existing = await WebviewWindow.getByLabel("qa");
  if (existing) {
    await existing.setFocus();
    void load();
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
