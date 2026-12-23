// The idle guard every script that opens the test build's window uses (perf/measure.mjs,
// inapp/*.mjs). Ported from octoshell-run/perf/perf.mjs. The test build's windows and its
// synthetic input must never land in front of the user while they work, so a run waits
// for IDLE_S seconds of HID idle before each launch, and stops (Back) as soon as they
// touch the machine. Importing this file starts nothing.
import { execFileSync } from "node:child_process";
import { kill, sleep } from "./client.mjs";

export const IDLE_S = Number(process.env.IDLE_S || 300);
const log = (m) => console.error(`${new Date().toISOString()} ${m}`);

export function hidIdleSeconds() {
  const m = execFileSync("ioreg", ["-c", "IOHIDSystem"]).toString().match(/"HIDIdleTime" = (\d+)/);
  if (!m) throw new Error("cannot read HIDIdleTime from ioreg");
  return Number(m[1]) / 1e9;
}

/** The person came back: whatever ran is abandoned and tried again later. */
export class Back extends Error {}
/** The waits for idle added up past the cap the caller set. */
export class WaitCap extends Error {}

/** True when the machine-pressure probe's last line starts with RED. The probe is opt-in:
 *  OCTOSHELL_PRESSURE_SCRIPT names it, and without it nothing is gated on pressure. Once named,
 *  it fails closed: a probe that is missing, errors or prints nothing counts as RED. */
export function pressureRed() {
  const script = process.env.OCTOSHELL_PRESSURE_SCRIPT;
  if (!script) return false;
  try {
    const out = execFileSync("sh", [script], { timeout: 20000 }).toString().trim().split("\n");
    const last = out[out.length - 1] ?? "";
    return !last || last.startsWith("RED");
  } catch { return true; }
}

let watching = false;
/** Milliseconds spent in waitIdleStretch so far, in this process. */
export const waited = { ms: 0 };

export const guard = () => { if (watching && hidIdleSeconds() < 4) throw new Back("user input"); };
export async function nap(ms) { const end = Date.now() + ms; while (Date.now() < end) { guard(); await sleep(Math.min(1000, end - Date.now())); } }

/** Wait for IDLE_S seconds of HID idle, then arm the guard. With `pressure`, also wait
 *  while the machine is RED. With `capMs`, throw WaitCap once the waits add up past it. */
export async function waitIdleStretch(why, { pressure = false, capMs = Infinity } = {}) {
  watching = false;
  log(`waiting for ${IDLE_S} s idle${pressure ? " and no RED pressure" : ""} (${why})`);
  for (;;) {
    const idle = hidIdleSeconds() >= IDLE_S;
    if (idle && !(pressure && pressureRed())) break;
    if (waited.ms > capMs) throw new WaitCap(`waited ${Math.round(waited.ms / 60000)} min for idle`);
    await sleep(15000);
    waited.ms += 15000;
  }
  log("idle, starting");
  watching = true;
}

/** Run `fn` once the machine is idle; on input, kill the app and try again. */
export async function phase(name, fn, opts = {}) {
  for (let attempt = 1; attempt <= 20; attempt++) {
    await waitIdleStretch(`${name} attempt ${attempt}`, opts);
    try { return await fn(); } catch (e) {
      kill();
      if (e instanceof Back) { log(`${name}: stopped, user input`); continue; }
      throw e;
    }
  }
  throw new Error(`${name}: gave up after 20 attempts`);
}
