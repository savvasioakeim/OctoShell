/** OctoShell's one way of saying "you are needed".
 *
 *  Every notification goes through `notifyEvent`, which decides from Settings →
 *  Notifications whether this event gets a banner, a sound, both, or nothing,
 *  and whether it should say anything at all while the user is looking at the
 *  window. The context (project, branch, task) is carried here rather than
 *  baked into the title, so a banner on a lock screen still says which worktree
 *  it is about.
 *
 *  Nothing in here throws: a notification is a nicety, never part of a turn. */

import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

import { settingsStore } from "../settings/settingsStore";
import { notifyAllowed } from "../util/notify";
import type { NotifyEventId } from "./events";
import { playSound } from "./sounds";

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
): void {
  void (async () => {
    const s = settingsStore.getSnapshot().notifications;
    if (s.muted) return;
    // The scope setting: which side may interrupt at all. Agent events are the
    // dispatched agents; the rest (questions, actions, QA, reviews) come from
    // the orchestrator's sidebar.
    if (!notifyAllowed(id.startsWith("agent") ? "agent" : "orchestrator")) return;
    const cfg = s.events[id];
    if (!cfg || cfg.action === "none") return;

    // Looking at the window: by default this is a sound at most, because the
    // thing being announced is already on screen. Per-event override for the
    // ones worth interrupting anyway.
    const focused = typeof document !== "undefined" && document.hasFocus();
    if (focused && !cfg.whenFocused) return;

    const wantsSound = cfg.action === "sound" || cfg.action === "both";
    const wantsBanner = (cfg.action === "banner" || cfg.action === "both") && !(focused && !s.bannerWhenFocused);

    if (wantsSound) {
      try {
        await playSound(cfg.sound, s.volume, cfg.customSoundPath);
      } catch {
        /* a missing sound file must not cost the banner */
      }
    }
    if (!wantsBanner) return;
    if (!(await ensurePermission())) return;
    try {
      const w = where(ctx);
      sendNotification({ title: w ? `${icon} ${w}` : `${icon} OctoShell`, body: body(`${what}${detail ? `: ${detail}` : ""}`, ctx) });
    } catch {
      /* ignore — notifications are a nicety, never critical */
    }
  })();
}
