import test from "node:test";
import assert from "node:assert/strict";
import { parseUsageReport } from "../../src/agents/planLimits.ts";
import { codexLoginCommand, isCommand, isReport, isUpkeep, loginCommand, matchCommands, mcpLoginCommand, mcpNames, mcpProblems, offered, parseContextUsage, resumeCommand, pickModel } from "../../src/agents/slash.ts";

test("a command starts the message, and a path is not one", () => {
  for (const yes of ["/review", " /plugin:skill-1 now", "/context"]) assert.ok(isCommand(yes), yes);
  for (const no of ["/home/me/file", "run /review", "/ hi", "//x", "/1", ""]) assert.ok(!isCommand(no), no);
});

test("reports are upkeep, work is not", () => {
  for (const yes of ["/context", "/usage ", "/cost", "/recap", "/model"]) assert.ok(isReport(yes) && isUpkeep(yes), yes);
  assert.ok(isUpkeep("/compact keep the API") && !isReport("/compact"));
  for (const no of ["/review", "/contexts", "/model opus", "/recap this file"]) assert.ok(!isReport(no) && !isUpkeep(no), no);
});

test("/model takes a name from the menu", () => {
  const models = [{ label: "Default", value: null }, { label: "Opus", value: "opus" }];
  assert.equal(pickModel("/model OPUS", models).model, "opus");
  assert.equal(pickModel("/model default", models).model, null);
  const unknown = pickModel("/model gpt", models);
  assert.ok(!("model" in unknown) && unknown.said.includes("Default, Opus"));
  assert.equal(pickModel("/model", models), null);
  assert.equal(pickModel("/models x", models), null);
});

test("/context and /usage data, copied from CLI 2.1.357", () => {
  const c = parseContextUsage({ total_tokens: 61698, raw_max_tokens: 400000, categories: [{ id: "skills", name: "Skills", tokens: 6291, kind: "used" }, { name: 1 }] });
  assert.deepEqual(c, { used: 61698, window: 400000, parts: [{ name: "Skills", tokens: 6291, kind: "used" }] });
  assert.equal(parseContextUsage(undefined), undefined);
  assert.equal(parseContextUsage({ total_tokens: 5, raw_max_tokens: 0 }), undefined);
  const limits = [{ kind: "session", percent: 3, resets_at: "2026-12-24T01:20:00+00:00" }, { kind: "weekly_all", percent: 5, resets_at: null }];
  assert.deepEqual(parseUsageReport({ rate_limits: { limits } }), { session: { used: 3, resetsAt: Date.UTC(2026, 11, 24, 1, 20) / 1000 }, week: { used: 5, resetsAt: null } });
  assert.equal(parseUsageReport(undefined), null);
});

test("the login command names the agent's account, and only for itself", () => {
  assert.equal(loginCommand("powershell", true, "C:\\Users\\O'Neil x\\.claude-2"), "cmd /c 'set CLAUDE_CONFIG_DIR=C:\\Users\\O''Neil x\\.claude-2&&claude auth login'");
  assert.equal(loginCommand("cmd", true, null), 'cmd /c "set CLAUDE_CONFIG_DIR=&&claude auth login"');
  assert.equal(loginCommand("zsh", false, "/Users/o'n/.c"), "env CLAUDE_CONFIG_DIR='/Users/o'\\''n/.c' claude auth login");
  assert.equal(loginCommand("zsh", false, null), "env -u CLAUDE_CONFIG_DIR claude auth login");
});

test("the list holds what works here, the exact name first", () => {
  assert.deepEqual(offered({ slash_commands: ["ping", "color", "effort", "__x", 3], terminal_slash_commands: ["color"] }), ["ping"]);
  assert.equal(offered({}), undefined);
  const names = (t, more = []) => matchCommands(t, more).map((c) => c.name);
  assert.equal(names("/").length, 7);
  assert.deepEqual(names("/CO", ["compact", "code"]), ["/context", "/compact", "/code"]);
  assert.deepEqual(names("/run", ["rerun", "run-skill", "run"]), ["/run", "/run-skill"]);
  assert.deepEqual(names("/docs", ["a:docs"]), ["/a:docs"]);
  for (const no of ["", "hi", "/a b", "/a/b", " /", "/zzz"]) assert.deepEqual(names(no), [], no);
  assert.equal(matchCommands("/constructor", ["constructor"])[0].what, "");
});

test("MCP servers a turn goes on without, copied from CLI 2.1.357", () => {
  const init = { mcp_servers: [{ name: "a", status: "connected", source: "user" }, { name: "b", status: "failed", source: "user" }, { name: "claude.ai Gmail", status: "needs-auth", source: "claudeai" }] };
  assert.deepEqual(mcpProblems(init), [{ name: "b", state: "failed", connector: false }, { name: "claude.ai Gmail", state: "signed out", connector: true }]);
  assert.deepEqual(mcpProblems({}), []);
  assert.deepEqual(mcpNames({ mcp_servers: [{ name: "a" }, { name: "octo_services" }, { name: "octo" }, {}] }), ["a"]);
  assert.deepEqual(mcpNames({}), []);
});

test("a server's name can't bring a command along", () => {
  assert.equal(mcpLoginCommand("claude.ai Gmail", "powershell", true, null), `cmd /c 'set CLAUDE_CONFIG_DIR=&&claude mcp login "claude.ai Gmail"'`);
  assert.equal(mcpLoginCommand("docs", "zsh", false, null), "env -u CLAUDE_CONFIG_DIR claude mcp login docs");
  for (const bad of ["a&calc", 'a"b', "a'b", "a;b", "$(x)", "`x`", "a|b", "a%PATH%", "-x", "a\nb", ""]) assert.equal(mcpLoginCommand(bad, "powershell", true, null), null, bad);
  assert.equal(mcpLoginCommand("a b", "wsl", true, null), null);
});

test("a conversation opens in the terminal for the agent's own account", () => {
  assert.equal(resumeCommand("ab-12", "powershell", true, null), "cmd /c 'set CLAUDE_CONFIG_DIR=&&claude --resume ab-12'");
  assert.equal(resumeCommand("ab-12", "zsh", false, "/a b"), "env CLAUDE_CONFIG_DIR='/a b' claude --resume ab-12");
  assert.equal(resumeCommand("x;y", "zsh", false, null), null);
});

test("signing in to Codex reaches the account's own folder", () => {
  assert.equal(codexLoginCommand("powershell", true, "C:\\x\\.codex-2"), "cmd /c 'set CODEX_HOME=C:\\x\\.codex-2&&npx -y @openai/codex@latest login'");
  assert.equal(codexLoginCommand("zsh", false, null), "env -u CODEX_HOME npx -y @openai/codex@latest login");
});
