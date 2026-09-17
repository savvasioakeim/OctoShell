/** Resolving and playing a notification sound.
 *
 *  Two paths, because of where the file lives. A sound that ships with OctoShell
 *  is a bundled asset, so the webview can play it and `volume` is one property.
 *  An OS sound or the user's own file sits outside the webview's asset scope, so
 *  the Rust side plays it with the platform's own helper (see `sound.rs`).
 *  Everything here is best-effort: audio must never throw into a turn. */

import { invoke } from "@tauri-apps/api/core";
import notificationWav from "../assets/sounds/notification.wav";
import taskCompleteWav from "../assets/sounds/task-complete.wav";

/** `bundled:<name>` · `system:<label>` · `custom` (uses the event's own path) · `none`. */
export type SoundId = string;

const BUNDLED: Record<string, string> = {
  notification: notificationWav,
  "task-complete": taskCompleteWav,
};

export const BUNDLED_SOUNDS = Object.keys(BUNDLED).map((name) => ({
  id: `bundled:${name}`,
  label: name === "task-complete" ? "Task complete" : "Notification",
}));

export interface SystemSound {
  label: string;
  path: string;
}

let systemSoundsCache: SystemSound[] | null = null;

/** The OS sounds this machine offers (cached: the list cannot change while the
 *  app runs, and the picker asks for it on every render). */
export async function systemSounds(): Promise<SystemSound[]> {
  if (systemSoundsCache) return systemSoundsCache;
  try {
    systemSoundsCache = await invoke<SystemSound[]>("system_sounds");
  } catch {
    systemSoundsCache = [];
  }
  return systemSoundsCache;
}

/** Play `sound` at `volume` (0-100). `customPath` is used by `custom`, and by a
 *  `system:` id whose sound has since disappeared. Rejects only when the caller
 *  wants to know (the Settings preview button); notification paths ignore it. */
export async function playSound(sound: SoundId, volume: number, customPath?: string): Promise<void> {
  if (!sound || sound === "none" || volume <= 0) return;

  if (sound.startsWith("bundled:")) {
    const url = BUNDLED[sound.slice("bundled:".length)];
    if (!url) throw new Error(`Unknown bundled sound: ${sound}`);
    const el = new Audio(url);
    el.volume = Math.max(0, Math.min(1, volume / 100));
    await el.play();
    return;
  }

  let path = customPath ?? "";
  if (sound.startsWith("system:")) {
    const label = sound.slice("system:".length);
    const match = (await systemSounds()).find((s) => s.label === label);
    if (!match) throw new Error(`This machine has no system sound called "${label}"`);
    path = match.path;
  }
  if (!path) throw new Error("No sound file chosen");
  await invoke("play_sound_file", { path, volume: Math.round(Math.max(0, Math.min(100, volume))) });
}
