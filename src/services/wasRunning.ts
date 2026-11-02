// The dev servers that were running when OctoShell closed, so the next launch
// can offer to start them again. Pure: no value imports, so node tests load it.

export interface WasRunning {
  kind: "service" | "shell";
  /** The tab whose shell ran it (shell only). */
  tabId?: string;
  name: string;
  cwd: string;
  command: string;
  port?: number;
  startedBy?: string;
}

/** Same rule as serviceStore: case-insensitive, forward slashes, no trailing slash. */
function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Live managed services, then server-looking commands still running in a
 *  shell. One command in one folder counts once, as the service. */
export function collectRunning(
  services: { name: string; cwd: string; command: string; status: string; port?: number; startedBy?: string }[],
  shells: { tabId: string; name: string; cwd: string; running: string | null }[],
  isServer: (command: string) => boolean,
): WasRunning[] {
  const out: WasRunning[] = [];
  const seen = new Set<string>();
  const key = (cwd: string, command: string) => `${norm(cwd)}\n${command.trim()}`;
  for (const s of services) {
    if (s.status === "exited") continue;
    const k = key(s.cwd, s.command);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      kind: "service",
      name: s.name,
      cwd: s.cwd,
      command: s.command,
      ...(s.port !== undefined ? { port: s.port } : {}),
      ...(s.startedBy ? { startedBy: s.startedBy } : {}),
    });
  }
  for (const t of shells) {
    const c = t.running?.trim();
    if (!c || !isServer(c)) continue;
    const k = key(t.cwd, c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: "shell", tabId: t.tabId, name: t.name, cwd: t.cwd, command: c });
  }
  return out;
}

/** What launch does with the list. Nothing starts unless the setting says restart. */
export function onRelaunch(choice: "ask" | "restart" | "stop", list: WasRunning[]): "prompt" | "restart" | "none" {
  if (!list.length || choice === "stop") return "none";
  return choice === "restart" ? "restart" : "prompt";
}
