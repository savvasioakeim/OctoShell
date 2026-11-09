// The model behind the Hooks and settings tab: a profile's config file as JSON,
// the hooks in it, and the edits the tab makes. Everything here is pure; the
// tab reads and writes the files through `profile_file_read` / `_write`
// (src-tauri/src/profile_settings.rs).

import type { AccountKind } from "./settingsStore";

export type HookConfig = Record<string, unknown>;
export interface HookGroup {
  matcher?: string;
  hooks: HookConfig[];
}
export type HooksMap = Record<string, HookGroup[]>;
export type ConfigRoot = Record<string, unknown>;

/** The file whose `hooks` key each CLI reads. Codex's has nothing else in it. */
export const MAIN_FILE: Record<AccountKind, string> = { claude: "settings.json", codex: "hooks.json" };
/** Where a hook turned off in OctoShell waits, in the same shape as `hooks`. */
export const DISABLED_FILE = "octoshell-disabled-hooks.json";

/** Top-level keys of Claude Code's settings schema, as of 2.1.299 plus the ones
 *  seen since. The list ages with the CLI, so a key outside it only gets a warning
 *  (`unknownKeys`): it may be a typo the CLI would drop silently, or a new setting. */
const CLAUDE_KEYS = `$schema apiKeyHelper proxyAuthHelper awsCredentialExport awsAuthRefresh gcpAuthRefresh
processWrapper policyHelper policyHelpers xaaIdp fileSuggestion respectGitignore breakReminder quietHours
cleanupPeriodDays desktopSessionCleanupPeriodDays syncClaudeAiSkills syncClaudeAiPlugins skillListingMaxDescChars
skillListingBudgetFraction wslInheritsWindowsSettings env attribution includeCoAuthoredBy includeGitInstructions
permissions model fallbackModel availableModels enforceAvailableModels availableModelsMatch deniedModels
modelOverrides modelPicker modelPricing enableAllProjectMcpServers enabledMcpjsonServers disabledMcpjsonServers
disableClaudeAiConnectors skillOverrides disableBundledSkills managedMcpServers allowedMcpServers deniedMcpServers
hooks worktree disableAllHooks disableAgentView disableRemoteControl disableWorkflows disableArtifact enableArtifact
enableWorkflows workflowSizeGuideline workflowKeywordTriggerEnabled disableSkillShellExecution defaultShell
bashEditDiffEnabled bashOutputMaxChars taskOutputMaxChars respondToBashCommands allowManagedHooksOnly
allowedHttpHookUrls httpHookAllowedEnvVars allowManagedPermissionRulesOnly allowManagedMcpServersOnly
allowAllClaudeAiMcps allowClaudeInChromeWithManagedMcp strictPluginOnlyCustomization statusLine prUrlTemplate
footerLinksRegexes subagentStatusLine enabledPlugins prependPlugins appendPlugins extraKnownMarketplaces
additionalMarketplaces strictKnownMarketplaces allowedMarketplaces blockedMarketplaces disableCommandPluginSources
disableSideloadFlags pluginSuggestionMarketplaces forceLoginMethod forceLoginGatewayUrl gatewayInternalNetworks
parentSettingsBehavior managedSourcesBehavior forceLoginOrgUUID allowedProviders forceRemoteSettingsRefresh
otelHeadersHelper outputStyle viewMode language skipWebFetchPreflight sandbox feedbackSurveyRate feedbackDrafts
spinnerTipsEnabled spinnerVerbs spinnerTipsOverride syntaxHighlightingDisabled maxProseWidth spellcheck
terminalTitleFromRename promptCacheTtl subagentPromptCacheTtl alwaysThinkingEnabled effortLevel maxEffortLevel
modelSettings ultracode autoCompactWindow advisorModel fastMode fastModePerSessionOptIn promptSuggestionEnabled
emojiCompletionEnabled awaySummaryEnabled showClearContextOnPlanAccept askUserQuestionTimeout dialogExpiry agent
modelProposedGoals companyAnnouncements pluginConfigs remote autoUpdatesChannel minimumVersion
requiredMinimumVersion requiredMaximumVersion plansDirectory tui voice channelsEnabled allowedChannelPlugins
prefersReducedMotion timeFormat timeZone doneMeansMerged totalTokensReminder totalTokensReminderBudget
totalTokensReminderAfterUserTurn autoMemoryEnabled autoMemoryDirectory autoDreamEnabled showThinkingSummaries
skipDangerousModePermissionPrompt skipWorkflowUsageWarning disableAutoMode remoteTools sshConfigs claudeMd
claudeMdExcludes pluginTrustMessage theme editorMode keybindingFlavor vimInsertModeRemaps verbose
preferredNotifChannel autoCompactEnabled precomputeCompactionEnabled idleCompaction switchModelsOnFlag
autoContinueAtUsageLimit autoScrollEnabled wheelScrollAccelerationEnabled fileCheckpointingEnabled
showTurnDuration showMessageTimestamps terminalProgressBarEnabled todoFeatureEnabled teammateMode
remoteControlAtStartup remoteControl isolatePeerMachines daemonColdStart crossSessionInbound autoUploadSessions
inputNeededNotifEnabled agentPushNotifEnabled autoMode voiceEnabled`.split(/\s+/);

const KNOWN_KEYS: Record<string, Set<string>> = {
  "settings.json": new Set(CLAUDE_KEYS),
  "hooks.json": new Set(["description", "hooks"]),
  [DISABLED_FILE]: new Set(["hooks"]),
};

/** Hook events each CLI runs. Claude Code 2.1.299's own list; Codex 0.162 is
 *  what `hooks/list` accepted when probed (it drops an unknown one silently,
 *  `Notification` included). */
export const HOOK_EVENTS: Record<AccountKind, string[]> = {
  claude: `PreToolUse PostToolUse PostToolUseFailure PostToolBatch Notification UserPromptSubmit UserPromptExpansion
SessionStart SessionEnd Stop StopFailure SubagentStart SubagentStop PreCompact PostCompact PreModelSwitch PostModelSwitch
PermissionRequest PermissionDenied Setup TeammateIdle TaskCreated TaskCompleted Elicitation ElicitationResult ConfigChange
WorktreeCreate WorktreeRemove InstructionsLoaded CwdChanged FileChanged DirectoryAdded MessageDisplay`.split(/\s+/),
  codex: `PreToolUse PermissionRequest PostToolUse PreCompact PostCompact SessionStart SessionEnd UserPromptSubmit
SubagentStart SubagentStop Stop Interrupt`.split(/\s+/),
};

type FieldType = "string" | "number" | "boolean" | "object" | "string[]" | readonly string[];
interface HookSpec {
  required: string[];
  fields: Record<string, FieldType>;
}

/** The fields of each hook type, from the CLIs' own schemas (Claude Code
 *  2.1.299's hook schemas; Codex 0.162's HookHandlerConfig, probed). Neither CLI
 *  complains about a field it doesn't know: Claude drops it and Codex ignores
 *  it, so a misspelt "command" would silently become a hook that never runs. */
const HOOK_SPECS: Record<AccountKind, Record<string, HookSpec>> = {
  claude: {
    command: {
      required: ["command"],
      fields: {
        command: "string", args: "string[]", if: "string", shell: ["bash", "powershell"], timeout: "number",
        onFailure: ["continue", "block"], statusMessage: "string", once: "boolean", async: "boolean",
        asyncRewake: "boolean", rewakeMessage: "string", rewakeSummary: "string", cloud: ["device", "skip"],
      },
    },
    prompt: {
      required: ["prompt"],
      fields: { prompt: "string", if: "string", timeout: "number", model: "string", continueOnBlock: "boolean", statusMessage: "string", once: "boolean" },
    },
    agent: {
      required: ["prompt"],
      fields: { prompt: "string", if: "string", timeout: "number", model: "string", statusMessage: "string", once: "boolean" },
    },
    http: {
      required: ["url"],
      fields: {
        url: "string", if: "string", timeout: "number", onFailure: ["continue", "block"], headers: "object",
        allowedEnvVars: "string[]", statusMessage: "string", once: "boolean", cloud: ["device", "skip"],
      },
    },
    mcp_tool: {
      required: ["server", "tool"],
      fields: { server: "string", tool: "string", input: "object", if: "string", timeout: "number", statusMessage: "string", once: "boolean" },
    },
  },
  codex: {
    command: {
      required: ["command"],
      fields: { command: "string", commandWindows: "string", timeout: "number", async: "boolean", statusMessage: "string", additionalContextLimit: "number" },
    },
    mcp_tool: {
      required: ["server", "tool"],
      fields: { server: "string", tool: "string", input: "object", timeout: "number", statusMessage: "string" },
    },
  },
};

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function fieldError(v: unknown, t: FieldType): string | null {
  if (Array.isArray(t)) return typeof v === "string" && t.includes(v) ? null : `has to be one of ${t.join(", ")}`;
  if (t === "string[]") return Array.isArray(v) && v.every((x) => typeof x === "string") ? null : "has to be a list of text";
  if (t === "object") return isObject(v) ? null : "has to be an object";
  if (t === "number") return typeof v === "number" && v > 0 ? null : "has to be a number above 0";
  return typeof v === t ? null : t === "string" ? "has to be text" : "has to be true or false";
}

/** What's wrong with `hooks` for `kind`, or null. Anything exactly as it already
 *  is on disk passes (an event, a group's extra key, a whole hook), so a file a
 *  newer CLI wrote never locks the editor. */
function hooksError(hooks: unknown, kind: AccountKind, onDisk: ConfigRoot, liveEvents: readonly string[]): string | null {
  if (hooks === undefined) return null;
  if (!isObject(hooks)) return "hooks: has to be an object of events.";
  const disk = isObject(onDisk.hooks) ? onDisk.hooks : {};
  for (const [event, groups] of Object.entries(hooks)) {
    const diskGroups = Array.isArray(disk[event]) ? (disk[event] as unknown[]) : null;
    if (!HOOK_EVENTS[kind].includes(event) && !liveEvents.includes(event) && !diskGroups) return `hooks.${event}: no such hook event, so it would never run.`;
    if (!Array.isArray(groups)) return `hooks.${event}: has to be a list of groups.`;
    const diskHooks = new Set((diskGroups ?? []).flatMap((g) => (isObject(g) && Array.isArray(g.hooks) ? g.hooks.map(canon) : [])));
    const diskGroupKeys = new Set((diskGroups ?? []).flatMap((g) => (isObject(g) ? Object.keys(g) : [])));
    for (const [gi, group] of groups.entries()) {
      const at = `hooks.${event}[${gi}]`;
      if (!isObject(group)) return `${at}: has to be an object with matcher and hooks.`;
      const extra = Object.keys(group).find((k) => k !== "matcher" && k !== "hooks" && !diskGroupKeys.has(k));
      if (extra) return `${at}: unknown field "${extra}". The CLI would ignore it.`;
      if (group.matcher !== undefined && typeof group.matcher !== "string") return `${at}.matcher: has to be text.`;
      if (!Array.isArray(group.hooks)) return `${at}.hooks: has to be a list of hooks.`;
      for (const [hi, hook] of group.hooks.entries()) {
        const where = `${at}.hooks[${hi}]`;
        if (diskHooks.has(canon(hook))) continue;
        if (!isObject(hook)) return `${where}: has to be an object.`;
        const spec = typeof hook.type === "string" ? HOOK_SPECS[kind][hook.type] : undefined;
        if (!spec) {
          const types = Object.keys(HOOK_SPECS[kind]).join(", ");
          return `${where}.type: has to be one of ${types}${kind === "codex" ? " (Codex skips prompt and agent hooks)" : ""}.`;
        }
        for (const [k, v] of Object.entries(hook)) {
          if (k === "type") continue;
          const t = spec.fields[k];
          if (!t) return `${where}: unknown field "${k}" for a ${hook.type} hook. The CLI would ignore it.`;
          const bad = fieldError(v, t);
          if (bad) return `${where}.${k}: ${bad}.`;
        }
        const missing = spec.required.find((k) => !(k in hook));
        if (missing) return `${where}: a ${hook.type} hook needs "${missing}".`;
      }
    }
  }
  return null;
}

/** Top-level keys in `text` that neither the known list nor the file on disk has.
 *  For a warning: see CLAUDE_KEYS. Empty if the text doesn't parse. */
export function unknownKeys(file: string, text: string, onDisk: string | null): string[] {
  const root = parseRoot(text);
  const disk = parseRoot(onDisk);
  const known = KNOWN_KEYS[file] ?? new Set<string>();
  return Object.keys(root).filter((k) => !known.has(k) && !(k in disk));
}

/** Why `text` can't be saved as `file` of a `kind` profile, or null when it can.
 *  `hooks` is checked down to each hook's fields, and `env` takes any variable
 *  name with a plain value. `liveEvents` is what the installed CLI lists, on top
 *  of the known events. For Codex, whose file holds only hooks, a key it would
 *  ignore is refused; for Claude it's only warned about (`unknownKeys`). */
export function validateConfig(file: string, text: string, onDisk: string | null, kind: AccountKind, liveEvents: readonly string[] = []): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return `Not valid JSON: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (!isObject(parsed)) return "The file has to be one JSON object, in { }.";
  const disk = parseRoot(onDisk);
  const unknown = file === "settings.json" ? [] : unknownKeys(file, text, onDisk);
  if (unknown.length) return `Unknown key${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. The CLI would ignore ${unknown.length > 1 ? "them" : "it"}.`;
  const hooks = hooksError(parsed.hooks, kind, disk, liveEvents);
  if (hooks) return hooks;
  if (file === "settings.json" && parsed.env !== undefined) {
    if (!isObject(parsed.env)) return "env: has to be an object of NAME: value.";
    const bad = Object.entries(parsed.env).find(([, v]) => v === null || typeof v === "object");
    if (bad) return `env.${bad[0]}: a value has to be text, not ${bad[1] === null ? "null" : "a list or object"}.`;
  }
  return null;
}

/** The file's JSON, or {} for a missing or unreadable one. */
export function parseRoot(text: string | null): ConfigRoot {
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Two-space JSON with a final newline, which is how Claude Code writes the file,
 *  so a save only changes the lines it means to. */
export function printRoot(root: ConfigRoot): string {
  return JSON.stringify(root, null, 2) + "\n";
}

function hooksOf(root: ConfigRoot): HooksMap {
  const h = root.hooks;
  return h && typeof h === "object" && !Array.isArray(h) ? (h as HooksMap) : {};
}

/** Key-order-independent JSON, to match a stored hook against the one listed. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** A hook as stored: its group's matcher ("" for none) and the hook object. */
export interface HookEntry {
  matcher: string;
  config: HookConfig;
}

function clone(root: ConfigRoot): ConfigRoot {
  return JSON.parse(JSON.stringify(root));
}

/** Where `entry` sits under `event`, or null. */
function locate(root: ConfigRoot, event: string, entry: HookEntry): [number, number] | null {
  const groups = hooksOf(root)[event] ?? [];
  const want = canon(entry.config);
  for (let g = 0; g < groups.length; g++) {
    if ((groups[g].matcher ?? "") !== entry.matcher) continue;
    const i = (groups[g].hooks ?? []).findIndex((h) => canon(h) === want);
    if (i >= 0) return [g, i];
  }
  return null;
}

export function hasHook(root: ConfigRoot, event: string, entry: HookEntry): boolean {
  return locate(root, event, entry) !== null;
}

/** `root` with `entry` added under `event`, into the group with the same matcher
 *  when there is one. */
export function addHook(root: ConfigRoot, event: string, entry: HookEntry): ConfigRoot {
  const next = clone(root);
  const hooks = hooksOf(next);
  next.hooks = hooks;
  const groups = (hooks[event] ??= []);
  const group = groups.find((g) => (g.matcher ?? "") === entry.matcher);
  if (group) group.hooks = [...(group.hooks ?? []), entry.config];
  else groups.push(entry.matcher ? { matcher: entry.matcher, hooks: [entry.config] } : { hooks: [entry.config] });
  return next;
}

/** `root` without `entry`, dropping a group or event it leaves empty. Null when
 *  the hook isn't there. */
export function removeHook(root: ConfigRoot, event: string, entry: HookEntry): ConfigRoot | null {
  const at = locate(root, event, entry);
  if (!at) return null;
  const next = clone(root);
  const hooks = hooksOf(next);
  const groups = hooks[event];
  groups[at[0]].hooks.splice(at[1], 1);
  if (groups[at[0]].hooks.length === 0) groups.splice(at[0], 1);
  if (groups.length === 0) delete hooks[event];
  return next;
}

/** `root` with `entry` changed to `to`: in place when the matcher stays, so the
 *  order the hooks run in stays too. Null when the hook isn't there. */
export function replaceHook(root: ConfigRoot, event: string, entry: HookEntry, to: HookEntry): ConfigRoot | null {
  const at = locate(root, event, entry);
  if (!at) return null;
  if (to.matcher !== entry.matcher) {
    const removed = removeHook(root, event, entry);
    return removed && addHook(removed, event, to);
  }
  const next = clone(root);
  hooksOf(next)[event][at[0]].hooks[at[1]] = to.config;
  return next;
}

/** Every hook in `root`, flattened, for the "Turned off" list. */
export function flattenHooks(root: ConfigRoot): { event: string; entry: HookEntry }[] {
  const out: { event: string; entry: HookEntry }[] = [];
  for (const [event, groups] of Object.entries(hooksOf(root)))
    for (const g of Array.isArray(groups) ? groups : [])
      for (const config of Array.isArray(g?.hooks) ? g.hooks : []) out.push({ event, entry: { matcher: g.matcher ?? "", config } });
  return out;
}

// ───────────────────────────── guards ─────────────────────────────

/** Hook events whose hooks can stop a tool call or answer a permission ask. */
const GUARD_EVENTS = new Set(["PreToolUse", "PermissionRequest"]);

/** A hook that keeps an agent from doing something: any PreToolUse or
 *  PermissionRequest hook (they can block or decide a tool call, whatever
 *  they're called), plus anything else with
 *  "guard" in its command on another event. */
export function isGuard(command: string, event?: string): boolean {
  return (event !== undefined && GUARD_EVENTS.has(event)) || /guard/i.test(command);
}

/** The script a command runs, without folder or extension ("commit-guard"). The
 *  word to type to turn a guard off or change it. */
export function scriptName(command: string): string {
  const m = command.match(/([^\s"'/\\]+)\.(?:sh|py|js|cjs|mjs|ts|rb)\b/);
  return m ? m[1] : "guard";
}

/** A short name for a hook in a button: its script, or the command itself. */
export function hookName(command: string): string {
  const m = command.match(/([^\s"'/\\]+)\.(?:sh|py|js|cjs|mjs|ts|rb)\b/);
  if (m) return m[1];
  const c = command.trim();
  return c.length > 40 ? `${c.slice(0, 39)}…` : c;
}

/** What stops being checked while a guard is off or changed. */
export function guardWarning(command: string, matcher: string): string {
  const name = scriptName(command);
  if (!matcher) return `${name} can block what it checks. While it's off or broken, nothing runs that check.`;
  return `${name} checks ${matcher.split("|").join(", ")} calls and can block them. While it's off or broken, those calls go through without its check.`;
}

/** The text a hook runs, whatever its type: the command, prompt, URL or tool. */
export function hookText(config: HookConfig): string {
  const c = config.command ?? config.prompt ?? config.url ?? (config.server ? `${config.server} ${config.tool ?? ""}` : "");
  return String(c ?? "").trim();
}

/** What a save takes away from what guards: each guard hook in `before` that
 *  isn't in `after` unchanged (turned off, removed or edited), and whether it
 *  newly sets `disableAllHooks`, which stops every hook, guards included. */
export function guardLosses(before: string | null, after: string): { lost: { event: string; entry: HookEntry }[]; allOff: boolean } {
  const was = parseRoot(before);
  const now = parseRoot(after);
  const lost = flattenHooks(was).filter(({ event, entry }) => isGuard(hookText(entry.config), event) && !hasHook(now, event, entry));
  return { lost, allOff: now.disableAllHooks === true && was.disableAllHooks !== true };
}

/** The typed word and the warnings for what a save stops guarding, or null when
 *  it touches no guard. One guard: its script's name. More, or every hook: a
 *  phrase, so nobody types one name and turns off three. */
export function guardConfirmation(losses: { lost: { event: string; entry: HookEntry }[]; allOff: boolean }[]): { word: string; heading: string; warnings: string[] } | null {
  const lost = losses.flatMap((l) => l.lost);
  const allOff = losses.some((l) => l.allOff);
  if (!lost.length && !allOff) return null;
  const warnings = [
    ...(allOff
      ? ["disableAllHooks stops every hook on the profile, plugin hooks and guards included, and the status line. While it's on, nothing is checked."]
      : []),
    ...lost.map(({ entry }) => guardWarning(hookText(entry.config), entry.matcher)),
  ].filter((w, i, all) => all.indexOf(w) === i);
  const names = [...new Set(lost.map(({ entry }) => scriptName(hookText(entry.config))))];
  const word = allOff ? "turn off all hooks" : names.length === 1 ? names[0] : "turn off guards";
  const heading = allOff
    ? "This save turns off every hook."
    : names.length === 1
      ? "This save turns off or changes a guard."
      : "This save turns off or changes guards.";
  return { word, heading, warnings };
}

// ───────────────────────────── secrets ─────────────────────────────

/** An environment variable or header name that usually holds a credential
 *  (CLAUDE_CODE_OAUTH_TOKEN, OPENAI_KEY, DB_PASS, x-api-key, Authorization).
 *  Settings keys such as apiKeyHelper hold a path, so only UPPER_CASE names,
 *  hyphenated header names and Authorization count. Hiding one too many only
 *  costs a look at the file. */
const SECRET_NAME =
  /^[A-Z0-9_]*(TOKEN|SECRET|PASS|_KEY|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)[A-Z0-9_]*$|^[Aa]uthorization$|^[A-Za-z0-9]+(-[A-Za-z0-9]+)*-(token|secret|key|auth|authorization)$/i;
const UPPER_OR_HEADER = /^[A-Z0-9_]+$|^[Aa]uthorization$|-/;
/** A value that looks like a credential whatever it's called, on its own or
 *  inside a longer string (a command, a URL with a password in it). */
const SECRET_VALUE = /(?:^|[\s="':])(sk[-_]|ghp_|gho_|github_pat_|xox[abpors]-|AKIA|eyJ[A-Za-z0-9_-]{10})|:\/\/[^/\s:@]+:[^/\s@]+@/;

export function looksSecret(name: string, value: string): boolean {
  return (SECRET_NAME.test(name) && UPPER_OR_HEADER.test(name)) || SECRET_VALUE.test(value);
}

/** A hook's command for the list: hidden whole if it carries a credential. */
export function maskCommand(command: string): string {
  return looksSecret("", command) ? `(hidden, ${command.length} characters, it holds a credential)` : command;
}

/** A short fingerprint of a hidden value (FNV-1a, 4 hex digits), so a diff
 *  still tells an old token from a new one of the same length without showing
 *  either. */
function fingerprint(v: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v.charCodeAt(i), 0x01000193);
  return ((h >>> 0) & 0xffff).toString(16).padStart(4, "0");
}

/** A file's text for the screen, with every credential value hidden. It reads
 *  the whole document's JSON tokens, so the layout doesn't matter: a compact
 *  one-line file, a key with its value on the next line, several pairs on a line
 *  and a token in a list are all covered. A value goes when its key looks like
 *  a credential (a string or a bare number) or when the string itself does.
 *  Keys are never hidden. Only what's drawn changes: the file is saved as
 *  written, and the diff is taken between the two masked texts, so it lines up
 *  with the real one. */
export function maskText(text: string): string {
  let out = "";
  let last = 0;
  let key: string | null = null; // the key whose ":" came last, so the next token is its value
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"|-?\d[\d.eE+-]*/g)) {
    const at = m.index ?? 0;
    const between = text.slice(last, at);
    const end = at + m[0].length;
    const isString = m[1] !== undefined;
    const isKey = isString && /^\s*:/.test(text.slice(end));
    const name = key !== null && /^\s*:\s*$/.test(between) ? key : "";
    const value = isString ? m[1] : m[0];
    const hide = !isKey && value !== "" && (isString ? looksSecret(name, value) : name !== "" && looksSecret(name, ""));
    out += between + (hide ? `"(hidden, ${value.length} characters, #${fingerprint(value)})"` : m[0]);
    key = isKey ? m[1] : null;
    last = end;
  }
  return out + text.slice(last);
}

// ───────────────────────────── diff ─────────────────────────────

export interface DiffLine {
  kind: " " | "+" | "-";
  text: string;
}

/** A line diff of `a` to `b` (longest common subsequence), cut to the changed
 *  lines plus `context` lines around each. Settings files are a few hundred lines,
 *  so the quadratic table is fine. A gap between hunks is a line of kind " " and
 *  text "…". */
export function lineDiff(a: string, b: string, context = 3): DiffLine[] {
  const x = a ? a.replace(/\n$/, "").split("\n") : [];
  const y = b ? b.replace(/\n$/, "").split("\n") : [];
  const n = x.length;
  const m = y.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const all: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      all.push({ kind: " ", text: x[i++] });
      j++;
    } else if (i < n && (j >= m || lcs[i + 1][j] >= lcs[i][j + 1])) all.push({ kind: "-", text: x[i++] });
    else all.push({ kind: "+", text: y[j++] });
  }
  const keep = all.map(() => false);
  all.forEach((l, k) => {
    if (l.kind === " ") return;
    for (let c = Math.max(0, k - context); c <= Math.min(all.length - 1, k + context); c++) keep[c] = true;
  });
  const out: DiffLine[] = [];
  all.forEach((l, k) => {
    if (keep[k]) out.push(l);
    else if (k > 0 && keep[k - 1]) out.push({ kind: " ", text: "…" });
  });
  return out;
}

/** Local time as the backup suffix: `20261014-153012`. */
export function backupStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
