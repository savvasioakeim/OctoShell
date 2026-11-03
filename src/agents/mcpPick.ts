// Which MCP servers an agent tab runs (Settings → MCP servers for agents, and
// the tab's MCP chip). Pure, so node tests load it.
//
// A server is a process or two per agent (Slack about 90 MB, Blender about
// 60 MB), started with the session whether it's used or not. So a tab starts
// with only what it needs, and an agent asks for the rest when its work does.

export type StartWith = "octo" | "all" | "list";
export type OnRequest = "ask" | "allow";

export interface McpPolicy {
  /** New tabs start with only OctoShell's own tools, everything configured, or `list`. */
  startWith: StartWith;
  list: string[];
  /** When an agent asks for a server it doesn't have: ask you, or load it. */
  onRequest: OnRequest;
}

/** The lightest: only OctoShell's own tools, and ask before loading more. */
export const LIGHTEST: McpPolicy = { startWith: "octo", list: [], onRequest: "ask" };

/** The policy as stored. An install from before this setting keeps what it
 *  had (every configured server), so nothing changes under anyone's feet. */
export function readMcpPolicy(raw: Partial<McpPolicy> | undefined, existingInstall: boolean): McpPolicy {
  const base: McpPolicy = existingInstall ? { ...LIGHTEST, startWith: "all" } : LIGHTEST;
  if (!raw || typeof raw !== "object") return base;
  return {
    startWith: raw.startWith === "octo" || raw.startWith === "all" || raw.startWith === "list" ? raw.startWith : base.startWith,
    list: Array.isArray(raw.list) ? raw.list.filter((n): n is string => typeof n === "string") : base.list,
    onRequest: raw.onRequest === "allow" || raw.onRequest === "ask" ? raw.onRequest : base.onRequest,
  };
}

/** The servers a tab runs: its own pick, else the policy's start. Null means
 *  everything configured (the CLI loads its whole config, as before). */
export function tabServers(policy: McpPolicy, picked: string[] | null): string[] | null {
  if (picked) return picked;
  if (policy.startWith === "all") return null;
  return policy.startWith === "list" ? [...policy.list] : [];
}

/** The pick after switching `name` on or off. From "everything", switching one
 *  off leaves every other configured server on. */
export function toggled(current: string[] | null, catalog: string[], name: string, on: boolean): string[] {
  const base = current ?? catalog;
  const without = base.filter((n) => n !== name);
  return on ? [...without, name] : without;
}

/** Whether `name` runs in a tab running `current`. */
export function runs(current: string[] | null, name: string): boolean {
  return current === null || current.includes(name);
}
