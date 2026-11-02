// When the main window writes its drafts: on blur (crash cover, only what
// changed), when the window is closed, and when Quit or SIGTERM asks (quit.rs
// waits for `quit_flushed`). Listeners only, no timers.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { flushAll } from "./drafts";

/** Start the saves; returns the function that stops them. Main window only. */
export function startCloseSaves(): () => void {
  const onBlur = () => void flushAll();
  window.addEventListener("blur", onBlur);
  const offs = [
    // Tauri closes the window once this resolves (needs allow-destroy).
    getCurrentWindow().onCloseRequested(async () => {
      // A failed save must never keep the window open.
      await flushAll().catch(() => {});
    }),
    listen("app://flush", async () => {
      try {
        await flushAll();
      } finally {
        await invoke("quit_flushed").catch(() => {});
      }
    }),
  ];
  return () => {
    window.removeEventListener("blur", onBlur);
    for (const off of offs) void off.then((f) => f());
  };
}

/** Before the updater restarts the app. */
export async function beforeRelaunch(): Promise<void> {
  await flushAll();
}
