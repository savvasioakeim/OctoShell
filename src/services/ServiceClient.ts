// Frontend client for OctoShell's managed services (see src-tauri/src/service.rs).
// Thin typed wrapper around the `service_start`/`service_stop` commands plus the
// `service://ready|log|exit` event stream. A higher-level store/UI (Services
// panel, QA-mode "open server") builds on this.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface ServiceReady {
  id: string;
  port: number;
  url: string;
  /** Only on the first announcement; a later port refinement omits it. */
  pid?: number | null;
}
export interface ServiceLog {
  id: string;
  line: string;
}
export interface ServiceExit {
  id: string;
  code: number;
  /** Which run ended: a restart keeps the id. */
  pid: number;
}

/** Something else has the port a server needs. */
export interface PortBusy {
  port: number;
  /** Who has it: a server's folder, or a program and its PID. */
  by: string;
  /** What to stop to free it. Empty when it can't be stopped from here. */
  pids: number[];
  /** The project names no port, so this one is a guess. */
  guessed: boolean;
}
export interface StartError {
  message: string;
  busy?: PortBusy | null;
}
/** What the user agreed to about a busy port. */
export interface Consent {
  stop?: number[];
  anyway?: boolean;
}

/** Start a managed service. `id` is caller-chosen (one service per id; starting
 *  again replaces it). Returns the port OctoShell assigned (refined later via the
 *  `ready` event if the server reports a different one). `portHint` is the port it
 *  needs, if it needs one. Rejects with a `StartError`. */
export function startService(
  id: string,
  cwd: string,
  command: string,
  portHint?: number,
  consent: Consent = {},
): Promise<number> {
  return invoke<number>("service_start", {
    id,
    cwd,
    command,
    port: portHint ?? null,
    stop: consent.stop ?? [],
    anyway: consent.anyway ?? false,
  });
}

/** Stop (kill) a managed service by id. No-op if it isn't running. */
export function stopService(id: string): Promise<void> {
  return invoke("service_stop", { id });
}

export function onServiceReady(cb: (e: ServiceReady) => void): Promise<UnlistenFn> {
  return listen<ServiceReady>("service://ready", (e) => cb(e.payload));
}
export function onServiceLog(cb: (e: ServiceLog) => void): Promise<UnlistenFn> {
  return listen<ServiceLog>("service://log", (e) => cb(e.payload));
}
export function onServiceExit(cb: (e: ServiceExit) => void): Promise<UnlistenFn> {
  return listen<ServiceExit>("service://exit", (e) => cb(e.payload));
}
