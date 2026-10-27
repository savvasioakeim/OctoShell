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
import { KEY, loadJSON, saveJSON } from "../util/persist";
import type { ProgressSteps } from "../settings/settingsStore";
import { captureOut } from "../util/capture";
import { fromFolder } from "./folderPath";
import { listWorktreesScript } from "../platform/shellScripts";

export interface ProjectScripts {
  /** Command that starts this project's dev server (used by QA / managed run). */
  dev?: string;
  /** Command that runs this project's test suite. */
  test?: string;
  /** Command that fills the project with test data. Manual testing runs it in
   *  the `<base>-testing` worktree after merging the ready PRs into it. */
  seed?: string;
  /** Claude agents here start with `--strict-mcp-config` and get only the MCP
   *  servers the project lists (its `.mcp.json` and its project-scoped config
   *  entries), not the user-wide ones. Off unless set. */
  strictMcp?: boolean;
  /** Folders outside the repo that Claude agents here also get, each passed as
   *  `--add-dir`, so skills kept in a folder above the repo still load. */
  addDirs?: string[];
  /** This project's task-steps protocol, over the global one in Settings,
   *  Agents. Unset follows the global setting. */
  progressSteps?: ProgressSteps;
}

/** Normalise a filesystem path into a stable map key (case- and slash-insensitive
 *  — Windows paths vary in both). */
function normKey(cwd: string): string {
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

  /** Set (or clear) one script for a project cwd. Empty string clears it. */
  set(cwd: string, field: "dev" | "test" | "seed", value: string): void {
    const v = value.trim();
    this.update(cwd, (entry) => {
      if (v) entry[field] = v;
      else delete entry[field];
    });
  }

  /** Turn strict MCP on or off for a project cwd. Off is the default, so it's
   *  stored only while on. */
  setStrictMcp(cwd: string, on: boolean): void {
    this.update(cwd, (entry) => {
      if (on) entry.strictMcp = true;
      else delete entry.strictMcp;
    });
  }

  /** Set the extra folders for a project cwd, one per line. Blank lines are
   *  dropped; an empty list clears it. */
  setAddDirs(cwd: string, text: string): void {
    const dirs = text.split("\n").map((d) => d.trim()).filter(Boolean);
    this.update(cwd, (entry) => {
      if (dirs.length) entry.addDirs = dirs;
      else delete entry.addDirs;
    });
  }

  /** Give a project its own progress steps mode, or null to follow the global
   *  setting again. */
  setProgressSteps(cwd: string, mode: ProgressSteps | null): void {
    this.update(cwd, (entry) => {
      if (mode) entry.progressSteps = mode;
      else delete entry.progressSteps;
    });
  }

  private update(cwd: string, edit: (entry: ProjectScripts) => void): void {
    if (!cwd) return;
    const k = normKey(cwd);
    const next: Store = { ...this.map };
    const entry: ProjectScripts = { ...next[k] };
    edit(entry);
    if (Object.keys(entry).length) next[k] = entry;
    else delete next[k];
    this.map = next;
    saveJSON(KEY.projectScripts, this.map);
    this.listeners.forEach((l) => l());
  }
}

export const projectConfigStore = new ProjectConfigStore();

/** React hook: the scripts configured for one project cwd (re-renders on change). */
export function useProjectScripts(cwd: string): ProjectScripts {
  const map = useSyncExternalStore(projectConfigStore.subscribe, projectConfigStore.getSnapshot);
  return cwd ? map[normKey(cwd)] ?? {} : {};
}

/** The Tests command for a folder: its own, else the one set on its repo's
 *  main checkout, so a worktree runs what the project has. Empty when neither
 *  has one. */
export async function testCommandFor(cwd: string): Promise<string> {
  const own = projectConfigStore.get(cwd).test?.trim();
  if (own) return own;
  const list = await captureOut(cwd, listWorktreesScript()).catch(() => "");
  const main = list.match(/^worktree (.+)$/m)?.[1]?.trim();
  return main ? (projectConfigStore.get(main).test ?? "").trim() : "";
}

/** Main checkouts already found, by folder. Only a hit is kept, so a folder
 *  that becomes a repo later is looked up again. */
const mainCheckouts = new Map<string, string>();

/** The extra folders a Claude agent in `cwd` gets: the folder's own, else the
 *  ones set on its repo's main checkout, so a worktree gets what the project
 *  has. Empty when neither has any. */
export async function addDirsFor(cwd: string): Promise<string[]> {
  const own = projectConfigStore.get(cwd).addDirs;
  if (own?.length || !cwd) return own ?? [];
  let main = mainCheckouts.get(cwd);
  if (!main) {
    const list = await captureOut(cwd, listWorktreesScript()).catch(() => "");
    main = list.match(/^worktree (.+)$/m)?.[1]?.trim() ?? "";
    if (main) mainCheckouts.set(cwd, main);
  }
  return main ? (projectConfigStore.get(main).addDirs ?? []).map((d) => fromFolder(d, main)) : [];
}
