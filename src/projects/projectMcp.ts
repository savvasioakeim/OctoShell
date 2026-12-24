// The MCP servers a project's Claude agents go without. Each message starts the
// CLI anew, and it waits for its servers: a second or two that a project which
// never uses them need not pay.
//
// Kept for the repo, so its worktrees follow.

import { useEffect, useState, useSyncExternalStore } from "react";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { mainCheckout, normKey } from "./projectConfig";

interface ProjectMcp {
  /** What the last turn had. The config files don't name claude.ai connectors
   *  or what plugins bring. */
  seen: string[];
  off: string[];
}
type Store = Record<string, ProjectMcp>;
const NONE: ProjectMcp = { seen: [], off: [] };

let map = loadJSON<Store>(KEY.projectMcp, {});
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
};

/** The folder these are kept under: the repo's main checkout, or the folder itself. */
const home = async (cwd: string) => normKey((await mainCheckout(cwd).catch(() => null)) ?? cwd);

function put(key: string, next: ProjectMcp): void {
  if (JSON.stringify(next) === JSON.stringify(map[key] ?? NONE)) return;
  map = { ...map, [key]: next };
  if (!next.seen.length && !next.off.length) delete map[key];
  saveJSON(KEY.projectMcp, map);
  listeners.forEach((l) => l());
}

/** The names an agent in `cwd` is not to load. */
export async function mcpOff(cwd: string): Promise<string[]> {
  if (!Object.values(map).some((p) => p.off.length)) return [];
  return map[await home(cwd)]?.off ?? [];
}

export async function setMcpOff(cwd: string, name: string, off: boolean): Promise<void> {
  const key = await home(cwd);
  const now = map[key] ?? NONE;
  const rest = now.off.filter((n) => n !== name);
  put(key, { ...now, off: off ? [...rest, name].sort() : rest });
}

/** Note what a turn started with. */
export async function noteMcp(cwd: string, names: string[]): Promise<void> {
  const key = await home(cwd);
  put(key, { ...(map[key] ?? NONE), seen: [...names].sort() });
}

export function useProjectMcp(cwd: string): ProjectMcp {
  const all = useSyncExternalStore(subscribe, () => map);
  const [key, setKey] = useState(() => normKey(cwd));
  useEffect(() => {
    let live = true;
    void home(cwd).then((k) => { if (live) setKey(k); });
    return () => { live = false; };
  }, [cwd]);
  return all[key] ?? NONE;
}
