// "Point at it instead of describing it": the capture half of QA Mode.
//
// A reviewer testing a feature has the app under test in front, not the QA
// window. So the trigger is an OS-level shortcut, not a key handler here: by the
// time a DOM keydown could reach this webview, the window would have had to take
// focus, which is exactly what you don't want mid-test.
//
// It is a key and not a spoken word for the same reason. Recognition only
// settles a word or two after you say it, so "here" would fire a second late,
// pointing at wherever the pointer drifted to — and it would fire on every
// ordinary "here" in a sentence.

import { invoke } from "@tauri-apps/api/core";
import { isMac } from "../platform/platform";
import { QA_CAPTURE_KEYS, accelerator, keyText, specFor, type KeyPlatform } from "../settings/shortcuts";

/** One written PNG: the path an agent opens, plus an inline preview. */
export interface Shot {
  path: string;
  /** `data:` URL — the window can't read `path` (no asset protocol). */
  thumb: string;
}

export interface PointerShot {
  /** Full frame first, then the detail crop when the monitor is bigger than it. */
  shots: Shot[];
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The QA capture keys for this platform, from the shortcut list
 *  (`QA_CAPTURE_KEYS`): ⌘⇧2 on macOS, where ⌘⌥Q sat one slipped key from ⌘Q;
 *  Ctrl+Alt+Q elsewhere, deliberately not Alt+Shift+something, which on
 *  Windows is the keyboard-layout switch that anyone typing in two languages
 *  presses all day. Read when used: the platform is known only after startup. */
const captureSpec = (): { spec: string; p: KeyPlatform } => {
  const p: KeyPlatform = isMac() ? "mac" : "other";
  return { spec: specFor(QA_CAPTURE_KEYS, p)!, p };
};

/** The capture shortcut as a global-shortcut accelerator. */
export function captureShortcut(): string {
  const { spec, p } = captureSpec();
  return accelerator(spec, p);
}

/** The same keys as the UI prints them. */
export function captureHint(): string {
  const { spec, p } = captureSpec();
  return keyText(spec, p);
}

/** Grab the monitor under the pointer, with the pointer ringed. */
export function capturePointer(): Promise<PointerShot> {
  return invoke<PointerShot>("capture_pointer", {});
}
