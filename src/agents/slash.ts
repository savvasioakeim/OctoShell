// Slash commands for a Claude agent. The CLI only takes a command that starts the
// prompt, so one goes out exactly as typed, without the rules OctoShell puts in
// front of other messages. Pure, so scripts/tests/slash.test.mjs can run it.

/** `/review`, `/plugin:skill args`. A path like `/home/me` is not one. */
export function isCommand(prompt: string): boolean {
  return /^\/[A-Za-z][\w:.-]*(\s|$)/.test(prompt.trim());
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

/** Sign in to the account an agent uses. Typed by hand in the terminal,
 *  `claude auth login` goes to whatever account that terminal has, which can be
 *  another one: the login succeeds and the agent still says it expired. The
 *  variable is set for this one command, so the terminal keeps its own. */
export function loginCommand(shell: string, windows: boolean, configDir: string | null): string {
  const login = "claude auth login";
  if (!windows) return configDir ? `env CLAUDE_CONFIG_DIR='${configDir.replace(/'/g, `'\\''`)}' ${login}` : `env -u CLAUDE_CONFIG_DIR ${login}`;
  const line = `set CLAUDE_CONFIG_DIR=${configDir ?? ""}&&${login}`;
  if (shell === "powershell") return `cmd /c '${line.replace(/'/g, "''")}'`;
  return `${shell === "wsl" ? "cmd.exe" : "cmd"} /c "${line}"`;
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
