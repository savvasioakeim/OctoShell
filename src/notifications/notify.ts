/** OctoShell's one way of saying "you are needed".
 *
 *  Every notification goes through `notifyEvent`, which decides from Settings →
 *  Notifications whether this event gets a banner, a sound, both, or nothing,
 *  and whether it should say anything at all while the user is looking at the
 *  tab it is about. The context (project, branch, task) is carried here rather than
 *  baked into the title, so a banner on a lock screen still says which worktree
 *  it is about.
 *
 *  Nothing in here throws: a notification is a nicety, never part of a turn. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

import { settingsStore } from "../settings/settingsStore";
import { notifyAllowed } from "../util/notify";
import { DONE_EVENTS, type NotifyEventId } from "./events";
import { playSound } from "./sounds";
import { setTaskbarDot } from "../util/taskbarDot";

/** Permission state for this run. `null` = not asked yet. Re-asked after a
 *  failure rather than cached as "denied" for the life of the process: the old
 *  code cached a first-call failure and then stayed silent forever. */
let granted: boolean | null = null;

async function ensurePermission(): Promise<boolean> {
  if (granted === true) return true;
  try {
    granted = (await isPermissionGranted()) || (await requestPermission()) === "granted";
  } catch {
    granted = null;
    return false;
  }
  return granted;
}

/** Ask for notification permission at startup, while the window is in front.
 *
 *  macOS shows the permission sheet on the app that asks, and only the first
 *  time. The previous code asked from inside `notify()`, behind an "only when
 *  unfocused" guard, so on macOS the sheet was never reached: the first event
 *  that would have asked was by definition one where the user had tabbed away,
 *  and the prompt went to a background app. Hence "no notifications at all". */
export function primeNotifications(): void {
  void ensurePermission();
}

export interface NotifyContext {
  /** Project or tab name, e.g. `shop-api`. */
  project?: string;
  /** Worktree branch, when the tab is a worktree. */
  branch?: string;
  /** What the agent is working on: the first line of its task. */
  task?: string;
  /** The tab this is about: a click on the banner opens it, and the event
   *  counts as on screen only while that tab is the one showing. */
  tab?: string;
}

/** The tab showing in the window, set by App as the selection changes. */
let visibleTab: string | null = null;

export function setVisibleTab(id: string): void {
  visibleTab = id;
}

/** What a banner click does, set by App: select the tab. */
let openTab: (tab: string) => void = () => {};

/** Open the tab a clicked banner was about. The Rust side (`banner.rs`) raises
 *  the window and emits `notify://clicked`; the test bridge calls this directly. */
export function openNotifiedTab(tab: string): void {
  openTab(tab);
}

/** Route banner clicks to `open`. Returns the unlisten function. */
export function routeNotificationClicks(open: (tab: string) => void): () => void {
  openTab = open;
  const off = listen<string | null>("notify://clicked", (e) => {
    if (e.payload) openNotifiedTab(e.payload);
  });
  return () => void off.then((f) => f());
}

/** One `notifyEvent` call as the test bridge sees it, written once the call
 *  is over. `fired` says the settings let it through (else `reason` says what
 *  stopped it). `wantSound` and `wantBanner` are what the event's row asked
 *  for; `sound` and `banner` are what actually went out, and `error` says why
 *  one that was wanted didn't. */
export interface NotifyLogEntry {
  seq: number;
  at: number;
  id: NotifyEventId;
  tab: string | null;
  fired: boolean;
  wantSound: boolean;
  wantBanner: boolean;
  sound: boolean;
  banner: boolean;
  reason?: string;
  error?: string;
  /** The taskbar dot this call painted, if any. */
  dot: "done" | "error" | null;
  /** Whether this call sent the phone push. */
  push: boolean;
  title: string;
  body: string;
}

/** Filled only in a test-bridge build, for the verifier to count. */
export const notifyLog: NotifyLogEntry[] = [];
let notifySeq = 0;

function record(entry: Omit<NotifyLogEntry, "seq" | "at">): void {
  if (!__TEST_BRIDGE__) return;
  notifyLog.push({ ...entry, seq: ++notifySeq, at: Date.now() });
  if (notifyLog.length > 200) notifyLog.shift();
}

/** Title suffix: `shop-api · fix/vat-check`, trimmed of the empties. */
function where(ctx: NotifyContext | undefined): string {
  const parts = [ctx?.project, ctx?.branch].filter((p): p is string => !!p && p.trim() !== "");
  return parts.join(" · ");
}

/** Body: the detail first (a question, an error), then the task it belongs to. */
function body(detail: string, ctx: NotifyContext | undefined): string {
  const task = ctx?.task?.trim();
  const lead = detail.trim();
  if (!task) return lead || "Open OctoShell to see what happened.";
  const short = task.length > 140 ? `${task.slice(0, 139)}…` : task;
  return lead ? `${lead}\n↳ ${short}` : short;
}

export interface NotifyOptions {
  /** The orchestrator's turn landed: paint the taskbar dot. Its own rules
   *  (scope, cleared while the window is focused) live in `setTaskbarDot`. */
  dot?: "done" | "error";
  /** False: only the dot, no banner or sound. For a turn that landed with
   *  nothing to tell you, such as one that dispatched agents. */
  announce?: boolean;
  /** Also send this to the subscribed phones. It answers to the mute and the
   *  scope, never to the event's row or to the tab being in view: the phone is
   *  for someone away from the desk. */
  push?: { title: string; body: string };
}

/**
 * Announce one event, as configured.
 *
 * @param id     which event this is (Settings has a row per id)
 * @param icon   one emoji, the glance-level "what kind of thing is this"
 * @param what   the headline, e.g. "the agent has a question"
 * @param detail the body's first line: the question text, the error, ""
 */
export function notifyEvent(
  id: NotifyEventId,
  icon: string,
  what: string,
  detail: string,
  ctx?: NotifyContext,
  opts?: NotifyOptions,
): void {
  // The dot first and outside the settings below: it answers to the scope
  // alone, as it did before it came through here.
  if (opts?.dot) setTaskbarDot(opts.dot);
  void (async () => {
    const w = where(ctx);
    const title = w ? `${icon} ${w}` : `${icon} OctoShell`;
    const text = body(`${what}${detail ? `: ${detail}` : ""}`, ctx);
    const tab = ctx?.tab ?? null;
    const dot = opts?.dot ?? null;
    let push = false;
    const none = { wantSound: false, wantBanner: false, sound: false, banner: false, dot };
    const skip = (reason: string) => record({ id, tab, fired: false, ...none, push, reason, title, body: text });

    if (opts?.announce === false) return skip("dot only");
    const s = settingsStore.getSnapshot().notifications;
    // The mute covers the phone push too. The dot, painted above, is status
    // rather than an alert, so it stays.
    if (s.muted) return skip("muted");
    // The scope setting: which side may interrupt at all. Agent events are the
    // dispatched agents; the rest (questions, actions, QA, reviews) come from
    // the orchestrator's sidebar.
    if (!notifyAllowed(id.startsWith("agent") ? "agent" : "orchestrator")) return skip("scope");
    if (opts?.push) {
      push = true;
      void invoke("push_notify", opts.push).catch(() => {
        /* nothing subscribed, or no network: never worth interrupting the turn */
      });
    }
    const cfg = s.events[id];
    if (!cfg || cfg.action === "none") return skip("off");

    // In view: the window is focused and, for a tab's event, that tab is the
    // one showing. Then it is a sound at most, because the thing being
    // announced is already on screen; a per-event override covers the ones
    // worth interrupting anyway. A background tab is out of view even in a
    // focused window.
    const focused = typeof document !== "undefined" && document.hasFocus();
    const inView = focused && (tab === null || tab === visibleTab);
    if (inView && DONE_EVENTS.includes(id)) return skip("in view");
    if (inView && !cfg.whenFocused) return skip("in view");

    // A row set to a sound, with no sound picked or the volume at zero, plays
    // nothing, so it doesn't count as wanting one.
    const wantSound = (cfg.action === "sound" || cfg.action === "both") && cfg.sound !== "none" && s.volume > 0;
    const wantBanner = (cfg.action === "banner" || cfg.action === "both") && !(inView && !s.bannerWhenFocused);
    let sound = false;
    let banner = false;
    const errors: string[] = [];

    if (wantSound) {
      try {
        await playSound(cfg.sound, s.volume, cfg.customSoundPath);
        sound = true;
      } catch (e) {
        // A missing sound file must not cost the banner.
        errors.push(`sound: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (wantBanner) {
      if (!(await ensurePermission())) {
        errors.push("banner: notification permission not granted");
      } else {
        try {
          // macOS sends it from Rust so a click can open the tab; elsewhere
          // the plugin shows it and a click only brings the app forward.
          const sent = await invoke<boolean>("notify_banner", { title, body: text, tab });
          if (!sent) sendNotification({ title, body: text });
          banner = true;
        } catch (e) {
          // Never part of a turn: the failure is only recorded.
          errors.push(`banner: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    record({ id, tab, fired: true, wantSound, wantBanner, sound, banner, dot, push, ...(errors.length ? { error: errors.join("; ") } : {}), title, body: text });
  })();
}
