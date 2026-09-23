// Telling a usage limit or a lost login apart from an ordinary failure.
//
// Both look like any other failed turn: a non-zero exit with a line of text. But
// retrying them is exactly wrong. A limit fails again until its window resets, and
// in the a large epic every retry re-sent the same brief: one dispatch went out
// four times, and the orchestrator once replayed its whole 155k-char transcript
// into a fresh session that hit the same limit at once. A login error fails until
// someone logs in. So these pause instead, and resume on their own when the reset
// time comes or the account changes.

import { invoke } from "@tauri-apps/api/core";

const LIMIT_RE =
  /usage limit|hit your (?:\w+ )?limit|(?:session|weekly|5-hour|five-hour|opus|sonnet) limit reached|limit reached.{0,40}resets|rate_limit_error|usage_limit_reached/i;
const LOGIN_RE =
  /not logged in|please run \/login|invalid api key|oauth token (?:has )?expired|authentication_error|please log ?in/i;

export type HaltKind = "limit" | "login";

/** Which kind of stop this error text is, or null for an ordinary failure. */
export function haltKind(text: string | null | undefined): HaltKind | null {
  if (!text) return null;
  if (LOGIN_RE.test(text)) return "login";
  if (LIMIT_RE.test(text)) return "limit";
  return null;
}

/** The reset time some CLIs put in the message itself ("…limit reached|1757…"),
 *  in epoch seconds. */
export function resetFromText(text: string): number | null {
  const m = /\|(\d{10})\b/.exec(text);
  return m ? Number(m[1]) : null;
}

interface UsageWindow {
  usedPercent: number;
  resetsAt: number | null;
}

/** When the account's exhausted window resets (epoch seconds), from the same
 *  endpoint the Usage pane reads. Null when it can't be read or no window is
 *  full; then nothing resumes on a timer and the pause waits for an account
 *  switch or a person. */
export async function limitResetFor(kind: "claude" | "codex", configDir: string | null): Promise<number | null> {
  try {
    const u = await (kind === "codex"
      ? invoke<{ session: UsageWindow | null; week: UsageWindow | null }>("codex_usage", { codexHome: configDir })
      : invoke<{ session: UsageWindow | null; week: UsageWindow | null }>("claude_usage", { configDir }));
    const full = [u.session, u.week].filter((w): w is UsageWindow => !!w && w.usedPercent >= 99 && !!w.resetsAt);
    return full.length ? Math.max(...full.map((w) => w.resetsAt!)) : null;
  } catch {
    return null;
  }
}

/** "15:40" today, or "Thu 15:40" further out. */
export function fmtResume(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? hm
    : `${d.toLocaleDateString([], { weekday: "short" })} ${hm}`;
}
