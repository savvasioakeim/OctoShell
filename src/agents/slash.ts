// Slash commands for a Claude agent. The CLI only takes a command that starts the
// prompt, so one goes out exactly as typed, without the rules OctoShell puts in
// front of other messages. Pure, so scripts/tests/slash.test.mjs can run it.

/** `/review`, `/plugin:skill args`. A path like `/home/me` is not one. */
export function isCommand(prompt: string): boolean {
  return /^\/[A-Za-z][\w:.-]*(\s|$)/.test(prompt.trim());
}

/** The commands OctoShell knows by itself, in the order the list shows them. */
const KNOWN = new Map([
  ["context", "What fills the conversation"],
  ["usage", "How much of your plan is used"],
  ["recap", "Where the conversation stands"],
  ["compact", "Replace the conversation with a summary of it"],
  ["clear", "Start a new session"],
  ["model", "Show the model, or set it: /model opus"],
  ["login", "Sign in to this agent's account"],
]);

/** What the CLI's init event offers, without the commands that do nothing here:
 *  those for its own terminal screen, and those that change only the process of
 *  one turn, which the menus above the input do for good. */
export function offered(init: any): string[] | undefined {
  if (!Array.isArray(init?.slash_commands)) return undefined;
  const not = new Set(["effort", "fast", ...(Array.isArray(init.terminal_slash_commands) ? init.terminal_slash_commands : [])]);
  return init.slash_commands.filter((c: unknown) => typeof c === "string" && !c.startsWith("__") && !not.has(c));
}

/** The commands for what is typed so far, or none when it is not the start of
 *  one. `more` is what the CLI offered on this tab's last turn. */
export function matchCommands(typed: string, more: string[]): { name: string; what: string }[] {
  const want = typed.match(/^\/([\w:.-]*)$/)?.[1].toLowerCase();
  if (want === undefined) return [];
  const names = [...new Set([...KNOWN.keys(), ...more])];
  // 0 the name itself, 1 begins with it, 2 a word in it does (docs in x:docs).
  const rank = (n: string) => {
    const name = n.toLowerCase();
    if (name === want) return 0;
    if (name.startsWith(want)) return 1;
    return name.split(/[:._-]/).some((w) => w.startsWith(want)) ? 2 : 3;
  };
  return names
    .filter((n) => rank(n) < 3)
    .sort((a, b) => rank(a) - rank(b))
    .map((n) => ({ name: `/${n}`, what: KNOWN.get(n) ?? "" }));
}

/** `/compact`, with or without instructions for the summary. */
export function isCompact(prompt: string): boolean {
  return /^\/compact(\s|$)/.test(prompt.trim());
}

/** Commands that answer about the conversation and are no part of it. */
export function isReport(prompt: string): boolean {
  return /^\/(context|usage|cost|recap|model)$/.test(prompt.trim());
}

/** Upkeep of the conversation, as opposed to work with a result. */
export function isUpkeep(prompt: string): boolean {
  return isCompact(prompt) || isReport(prompt);
}

/** A CLI's command to run in a tab's terminal for the account its agent uses.
 *  Typed there by hand, `claude auth login` goes to whatever account the terminal
 *  has, which can be another one: the login succeeds and the agent still says it
 *  expired. The variable is set for this one command, so the terminal keeps its own. */
function forAccount(run: string, shell: string, windows: boolean, configDir: string | null, folder = "CLAUDE_CONFIG_DIR"): string {
  if (!windows) return configDir ? `env ${folder}='${configDir.replace(/'/g, `'\\''`)}' ${run}` : `env -u ${folder} ${run}`;
  const line = `set ${folder}=${configDir ?? ""}&&${run}`;
  if (shell === "powershell") return `cmd /c '${line.replace(/'/g, "''")}'`;
  return `${shell === "wsl" ? "cmd.exe" : "cmd"} /c "${line}"`;
}

export function loginCommand(shell: string, windows: boolean, configDir: string | null): string {
  return forAccount("claude auth login", shell, windows, configDir);
}

/** Sign in to Codex. Through npx, as its adapter brings a CLI of its own and there may be
 *  none installed. */
export function codexLoginCommand(shell: string, windows: boolean, configDir: string | null): string {
  return forAccount("npx -y @openai/codex@latest login", shell, windows, configDir, "CODEX_HOME");
}

/** Sign in to an MCP server. Null when its name can't go in a command line as it
 *  is: a project's `.mcp.json` names servers, and a repo you cloned is not to be
 *  trusted with your shell. */
export function mcpLoginCommand(name: string, shell: string, windows: boolean, configDir: string | null): string | null {
  if (!/^\w[\w .:@-]*$/.test(name)) return null;
  // Quotes inside quotes don't survive the way from WSL's shell to cmd.
  if (shell === "wsl" && name.includes(" ")) return null;
  return forAccount(`claude mcp login ${name.includes(" ") ? `"${name}"` : name}`, shell, windows, configDir);
}

/** Carry on an agent's conversation in the CLI's own screen. */
export function resumeCommand(session: string, shell: string, windows: boolean, configDir: string | null): string | null {
  return /^\w[\w-]*$/.test(session) ? forAccount(`claude --resume ${session}`, shell, windows, configDir) : null;
}

export interface McpServer {
  name: string;
  state: "failed" | "signed out";
  /** A claude.ai connector. Every account has some it never signed in to, which
   *  is no fault, so these alone don't call for attention. */
  connector: boolean;
}

/** The MCP servers this turn runs without, from the CLI's init event. */
export function mcpProblems(init: any): McpServer[] {
  if (!Array.isArray(init?.mcp_servers)) return [];
  return init.mcp_servers
    .filter((s: any) => typeof s?.name === "string" && (s.status === "failed" || s.status === "needs-auth"))
    .map((s: any) => ({ name: s.name, state: s.status === "failed" ? "failed" : "signed out", connector: s.source === "claudeai" }));
}

/** All the MCP servers the turn started with, OctoShell's own left out. */
export function mcpNames(init: any): string[] {
  if (!Array.isArray(init?.mcp_servers)) return [];
  return init.mcp_servers.map((s: any) => s?.name).filter((n: any) => typeof n === "string" && n !== "octo" && n !== "octo_services");
}

export interface ContextUsage {
  used: number;
  window: number;
  parts: { name: string; tokens: number; kind: string }[];
}

/** The `context_usage` that comes with `/context`. */
export function parseContextUsage(c: any): ContextUsage | undefined {
  if (typeof c?.total_tokens !== "number" || !(c.raw_max_tokens > 0)) return undefined;
  const parts = (Array.isArray(c.categories) ? c.categories : [])
    .filter((x: any) => typeof x?.name === "string" && typeof x.tokens === "number")
    .map((x: any) => ({ name: x.name, tokens: x.tokens, kind: String(x.kind ?? "used") }));
  return { used: c.total_tokens, window: c.raw_max_tokens, parts };
}

/** `/model opus`. The CLI would switch only the one process that reads it, and
 *  each turn here is a new one, so OctoShell sets its own model menu instead.
 *  Null when this is not such a command. */
export function pickModel(
  prompt: string,
  models: { label: string; value: string | null }[],
): { model: string | null; said: string } | { said: string } | null {
  const want = prompt.trim().match(/^\/model\s+(.+)$/)?.[1].trim();
  if (!want) return null;
  const m = models.find((x) => x.label.toLowerCase() === want.toLowerCase() || x.value === want.toLowerCase());
  if (!m) return { said: `There is no "${want}" in this agent's model menu. It has: ${models.map((x) => x.label).join(", ")}.` };
  return { model: m.value, said: `Model set to ${m.label}. The next message uses it.` };
}
