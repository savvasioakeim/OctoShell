// Per-project script overrides. OctoShell otherwise GUESSES a project's dev-server
// command (the orchestrator's QA blocks default to "npm run dev", and service.rs
// repairs it against package.json) — which picks the wrong script for repos whose
// dev server lives under a different name (e.g. ridebly-be, whose server is under
// `start`). This lets the user pin the exact commands per project, removing the
// guess entirely.
//
// Keyed by the project's working directory (normalised). v1 is per-cwd: a worktree
// and its base repo are separate entries — fine, since you configure the project
// you actually run QA against. Persisted to localStorage; shared app-wide as a
// module singleton and exposed to React via useSyncExternalStore.

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { KEY, loadJSON, saveJSON } from "../util/persist";

export interface ProjectScripts {
  /** Command that starts this project's dev server (used by QA / managed run). */
  dev?: string;
  /** Command that runs this project's test suite. */
  test?: string;
  /** Folders its Claude agents may also use, one per line. A worktree without
   *  its own gets its repo's. */
  folders?: string;
}

/** A folder from that list, and whether it is there now. */
export interface AgentFolder {
  name: string;
  path: string;
  found: boolean;
}

/** Look up a list of folders, one per line, written for a project. */
export async function resolveFolders(cwd: string, text: string): Promise<AgentFolder[]> {
  const names = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return names.length ? invoke<AgentFolder[]>("resolve_folders", { cwd, names }) : [];
}

/** Normalise a filesystem path into a stable map key (case- and slash-insensitive
 *  — Windows paths vary in both). */
export function normKey(cwd: string): string {
  return cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

type Store = Record<string, ProjectScripts>;

class ProjectConfigStore {
  private map: Store = loadJSON<Store>(KEY.projectScripts, {});
  private listeners = new Set<() => void>();

  getSnapshot = (): Store => this.map;
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  /** The configured scripts for a project cwd (empty object if none set). */
  get(cwd: string): ProjectScripts {
    if (!cwd) return {};
    return this.map[normKey(cwd)] ?? {};
  }

  /** Set (or clear) one field for a project cwd. Empty string clears it. */
  set(cwd: string, field: keyof ProjectScripts, value: string): void {
    if (!cwd) return;
    const k = normKey(cwd);
    const next: Store = { ...this.map };
    const entry: ProjectScripts = { ...next[k] };
    const v = value.trim();
    if (v) entry[field] = v;
    else delete entry[field];
    if (Object.keys(entry).length) next[k] = entry;
    else delete next[k];
    this.map = next;
    saveJSON(KEY.projectScripts, this.map);
    this.listeners.forEach((l) => l());
  }
}

export const projectConfigStore = new ProjectConfigStore();

/** The repo a folder belongs to: for a worktree, the checkout it was made from. */
export function mainCheckout(cwd: string): Promise<string | null> {
  return invoke<string | null>("main_checkout", { cwd });
}

/** The extra folders for an agent that works in `cwd`. One that is gone is left
 *  out: it should not cost the turn. */
export async function agentFolders(cwd: string): Promise<string[]> {
  if (!Object.values(projectConfigStore.getSnapshot()).some((p) => p.folders)) return [];
  let from = cwd;
  let text = projectConfigStore.get(cwd).folders;
  if (!text) {
    from = (await mainCheckout(cwd)) ?? "";
    text = projectConfigStore.get(from).folders;
  }
  return (await resolveFolders(from, text ?? "")).filter((f) => f.found).map((f) => f.path);
}

/** React hook: the scripts configured for one project cwd (re-renders on change). */
export function useProjectScripts(cwd: string): ProjectScripts {
  const map = useSyncExternalStore(projectConfigStore.subscribe, projectConfigStore.getSnapshot);
  return cwd ? map[normKey(cwd)] ?? {} : {};
}
