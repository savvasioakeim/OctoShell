import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { HoverHint } from "../ai/HoverHint";
import { Icon } from "../ui/icons";
import { useDismiss } from "../util/useDismiss";
import { ProfileSelect, Section, Select } from "./SettingsPage";
import { accountKind, useSettings, type AccountKind, type Profile } from "./settingsStore";
import {
  DISABLED_FILE,
  MAIN_FILE,
  addHook,
  backupStamp,
  flattenHooks,
  guardConfirmation,
  guardLosses,
  hasHook,
  hookName,
  isGuard,
  lineDiff,
  looksSecret,
  maskCommand,
  maskText,
  parseRoot,
  printRoot,
  removeHook,
  replaceHook,
  unknownKeys,
  validateConfig,
  type ConfigRoot,
  type HookEntry,
} from "./profileConfig";

interface ProfileFile {
  path: string;
  text: string | null;
}

/** One hook as the tab lists it, from the CLI's own listing or the turned-off file. */
interface HookRow {
  event: string;
  matcher: string;
  command: string;
  type: string;
  source: string;
  /** The stored entry, on rows the tab can change (the profile's own file). */
  entry?: HookEntry;
}

interface EventInfo {
  name: string;
  supportsMatcher: boolean;
}

/** Codex's hook events, as `hooks/list` in Codex 0.162 names them back. Only the
 *  tool events take a matcher. */
const CODEX_EVENTS: EventInfo[] = [
  "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact", "SessionStart",
  "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
].map((name) => ({ name, supportsMatcher: ["PreToolUse", "PermissionRequest", "PostToolUse"].includes(name) }));

/** What OctoShell itself adds to every Claude agent run (agent.rs): rules and
 *  flags, no hooks. Shown so the list is complete; each has its own switch. */
const OCTOSHELL_ADDS: { name: string; what: string }[] = [
  {
    name: "Approval prompt",
    what: "--permission-prompt-tool mcp__octo__approve. A tool call that needs your OK asks in the OctoShell tab. Approvals on or Auto-Approve on the tab decides how often.",
  },
  {
    name: "Ask first",
    what: "With approvals on: permissions.ask for Bash, Edit, Write, NotebookEdit, MultiEdit and AskUserQuestion. With Auto-Approve: only AskUserQuestion asks.",
  },
  {
    name: "OctoShell's own tools",
    what: "permissions.allow for mcp__octo_services, so starting or listing a dev server through OctoShell never asks.",
  },
  {
    name: "Protected folders (macOS)",
    what: "permissions.deny for reads of ~/Library/Containers, Mail, Messages, Safari, Cookies, Music, Pictures and Movies. Workspace & git has the switch.",
  },
  { name: "Skills you turned off", what: "skillOverrides, from Skills." },
  {
    name: "MCP servers",
    what: "--mcp-config with OctoShell's own two servers and the profile's. The per-tab MCP pick and a project's strict setting narrow it with --strict-mcp-config.",
  },
  { name: "Extra folders", what: "--add-dir for each folder a project lists, from Project scripts." },
  {
    name: "Markers for your hooks",
    what: "OCTOSHELL_AGENT=1 and CLAUDE_NOTIFICATIONS_SKIP=1 in the environment, so your own hooks can tell an OctoShell run from a terminal one.",
  },
];

/** A hover tip on a "?" mark. The text is also the mark's label, so it reads out
 *  without hovering. */
function Tip({ text }: { text: string }) {
  return (
    <HoverHint hint={text}>
      <span
        tabIndex={0}
        role="note"
        aria-label={text}
        className="inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-edge text-xs text-muted hover:text-gray-200"
      >
        ?
      </span>
    </HoverHint>
  );
}

function Labelled({ label, tip, children }: { label: string; tip: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="flex items-center gap-1.5 text-xs text-muted">
        {label}
        <Tip text={tip} />
      </span>
      {children}
    </div>
  );
}

const INPUT =
  "rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent";

const BUTTON = "rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge disabled:opacity-40";
const PRIMARY = "rounded-lg bg-accent/20 px-3 py-1.5 text-sm text-accent transition-colors hover:bg-accent/30 disabled:opacity-40";

function readFile(kind: AccountKind, configDir: string | null, name: string) {
  return invoke<ProfileFile>("profile_file_read", { kind, configDir, name });
}

// ───────────────────────────── listings ─────────────────────────────

interface ClaudeListing {
  hooks: {
    event: string;
    matcher: string;
    source: string;
    sourceLabel: string;
    pluginName?: string;
    type: string;
    commandText: string;
    editable?: { matcher: string; config: Record<string, unknown> };
  }[];
  eventCatalog: EventInfo[];
}

function claudeRows(l: ClaudeListing): HookRow[] {
  return l.hooks.map((h) => ({
    event: h.event,
    matcher: h.matcher,
    command: h.commandText,
    type: h.type,
    source: h.source === "userSettings" ? "settings.json" : h.source === "pluginHook" ? `plugin ${h.pluginName ?? ""}`.trim() : h.sourceLabel,
    entry: h.source === "userSettings" && h.editable ? { matcher: h.editable.matcher, config: h.editable.config } : undefined,
  }));
}

interface CodexListing {
  data: {
    hooks: {
      key: string;
      eventName: string;
      handlerType: string;
      command: string | null;
      matcher: string | null;
      sourcePath: string;
      source: string;
      pluginId: string | null;
    }[];
  }[];
}

/** Codex rows. A row from the profile's hooks.json finds its stored entry by the
 *  group and hook index at the end of its key (`…/hooks.json:pre_tool_use:0:1`). */
function codexRows(l: CodexListing, main: ProfileFile): HookRow[] {
  const root = parseRoot(main.text);
  const hooks = (root.hooks ?? {}) as Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]>;
  return (l.data[0]?.hooks ?? []).map((h) => {
    const event = h.eventName.charAt(0).toUpperCase() + h.eventName.slice(1);
    let entry: HookEntry | undefined;
    const at = h.sourcePath === main.path ? /:(\d+):(\d+)$/.exec(h.key) : null;
    if (at) {
      const group = hooks[event]?.[Number(at[1])];
      const config = group?.hooks?.[Number(at[2])];
      if (group && config) entry = { matcher: group.matcher ?? "", config };
    }
    return {
      event,
      matcher: h.matcher ?? "",
      command: h.command ?? "",
      type: h.handlerType,
      source: h.sourcePath === main.path ? "hooks.json" : h.pluginId ? `plugin ${h.pluginId}` : h.sourcePath.split(/[\\/]/).pop() || h.source,
      entry,
    };
  });
}

// ───────────────────────────── saving ─────────────────────────────

type Op =
  | { kind: "add"; event: string; entry: HookEntry }
  | { kind: "edit"; event: string; from: HookEntry; to: HookEntry }
  | { kind: "disable"; event: string; entry: HookEntry }
  | { kind: "enable"; event: string; entry: HookEntry }
  | { kind: "settings"; patch: (root: ConfigRoot) => ConfigRoot }
  | { kind: "raw"; text: string; base: string | null };

interface FileWrite {
  profileName: string;
  configDir: string | null;
  name: string;
  path: string;
  before: string | null;
  after: string;
}

interface PendingSave {
  title: string;
  stamp: string;
  writes: FileWrite[];
  skipped: string[];
  guard: { word: string; heading: string; warnings: string[] } | null;
}

/** The writes `op` makes to one profile, or why it makes none there. */
async function planFor(kind: AccountKind, target: { name: string; configDir: string | null }, op: Op, isSelected: boolean) {
  const mainName = MAIN_FILE[kind];
  const main = await readFile(kind, target.configDir, mainName);
  const writes: FileWrite[] = [];
  const put = (file: ProfileFile, name: string, after: string) => {
    if (after !== file.text) writes.push({ profileName: target.name, configDir: target.configDir, name, path: file.path, before: file.text, after });
  };
  if (op.kind === "raw") {
    if (main.text !== op.base) throw new Error(`${mainName} changed on disk after you opened it here. Reload and make the change again.`);
    put(main, mainName, op.text);
    return { path: main.path, writes, skipped: null as string | null };
  }
  // A file that doesn't parse would read as {} and the save would drop the rest
  // of it, so only the raw editor may touch it until it's fixed.
  if (main.text !== null && validateConfig(mainName, main.text, main.text, kind, [])) {
    throw new Error(`${main.path} isn't valid JSON right now. Fix it under Advanced first.`);
  }
  const root = parseRoot(main.text);
  if (op.kind === "settings") {
    put(main, mainName, printRoot(op.patch(root)));
  } else if (op.kind === "add") {
    if (!isSelected && hasHook(root, op.event, op.entry)) return { path: main.path, writes, skipped: `${target.name} already has this hook.` };
    put(main, mainName, printRoot(addHook(root, op.event, op.entry)));
  } else if (op.kind === "edit") {
    const next = replaceHook(root, op.event, op.from, op.to);
    if (!next) return { path: main.path, writes, skipped: `${target.name} doesn't have this hook, so it stays as it is there.` };
    put(main, mainName, printRoot(next));
  } else {
    const parked = await readFile(kind, target.configDir, DISABLED_FILE);
    // Same as the main file: one that doesn't parse would read as {} and the save
    // would drop every hook waiting in it.
    if (parked.text !== null && validateConfig(DISABLED_FILE, parked.text, parked.text, kind, [])) {
      throw new Error(`${parked.path} isn't valid JSON right now. Fix it by hand first; a copy of it may sit beside it as a backup.`);
    }
    const parkedRoot = parseRoot(parked.text);
    const [fromFile, fromRoot, toFile, toName, toRoot] =
      op.kind === "disable"
        ? [main, root, parked, DISABLED_FILE, parkedRoot]
        : [parked, parkedRoot, main, mainName, root];
    const removed = removeHook(fromRoot, op.event, op.entry);
    if (!removed) return { path: main.path, writes, skipped: `${target.name} doesn't have this hook, so it stays as it is there.` };
    // The copy lands before the original goes, so a failed second write leaves
    // the hook in both files rather than in neither.
    put(toFile, toName, printRoot(addHook(toRoot, op.event, op.entry)));
    put(fromFile, fromFile === main ? mainName : DISABLED_FILE, printRoot(removed));
  }
  return { path: main.path, writes, skipped: null as string | null };
}

function DiffView({ before, after }: { before: string | null; after: string }) {
  // Credentials are hidden in both texts before the diff, never line by line.
  const lines = useMemo(() => lineDiff(maskText(before ?? ""), maskText(after)), [before, after]);
  return (
    <pre className="max-h-72 overflow-auto rounded-lg border border-edge bg-well p-2 font-mono text-xs leading-relaxed">
      {lines.map((l, i) => (
        <div
          key={i}
          className={
            l.kind === "+" ? "bg-emerald-500/10 text-emerald-300" : l.kind === "-" ? "bg-red-500/10 text-red-300" : "text-muted"
          }
        >
          {`${l.kind} ${l.text}`}
        </div>
      ))}
    </pre>
  );
}

/** The diff of every file a save touches, the backup each gets, and for a guard
 *  the typed word. Nothing is written until Save. */
function SaveDialog({
  pending,
  busy,
  onSave,
  onCancel,
}: {
  pending: PendingSave;
  busy: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  // Escape or a click on the backdrop cancels, and focus stays in the dialog,
  // starting on the safe answer (or the word to type).
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, box, onCancel, { trap: true });
  const blocked = !!pending.guard && typed.trim() !== pending.guard.word;
  // A column: the title and any guard warning on top, the diffs scrolling in
  // the middle, and Cancel and Save always in view at the bottom, however long
  // the diffs are. Strings are single text nodes so a test can match them whole.
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" onClick={onCancel}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={pending.title}
        className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl border border-edge bg-panel shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 space-y-3 px-5 pt-5">
          <h3 className="text-sm font-semibold text-gray-100">{pending.title}</h3>
          {pending.guard && (
            <div className="space-y-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3">
              <p className="text-xs font-medium text-red-200">{pending.guard.heading}</p>
              {pending.guard.warnings.map((w) => (
                <p key={w} className="text-xs leading-relaxed text-red-200">
                  {w}
                </p>
              ))}
              <label className="flex flex-col gap-1 text-xs text-red-200">
                {`Type ${pending.guard.word} to confirm`}
                <input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  aria-label={`Type ${pending.guard.word} to confirm`}
                  data-autofocus
                  spellCheck={false}
                  className={`${INPUT} font-mono`}
                />
              </label>
            </div>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5">
          {pending.writes.length === 0 && <p className="mt-3 text-xs text-muted">Nothing changes, so there's nothing to save.</p>}
          {pending.writes.map((w) => (
            <div key={w.path} className="mt-3 space-y-1">
              <div className="break-all font-mono text-xs text-gray-200">{`${w.profileName}: ${w.path}`}</div>
              <div className="text-xs text-muted">
                {w.before === null
                  ? "A new file, so there's nothing to back up."
                  : `The current file is copied to ${w.name}.bak-octoshell-${pending.stamp} first.`}
              </div>
              <DiffView before={w.before} after={w.after} />
            </div>
          ))}
          {pending.skipped.map((s) => (
            <p key={s} className="mt-2 text-xs text-muted">
              {s}
            </p>
          ))}
        </div>
        <div className="flex shrink-0 justify-end gap-2 border-t border-edge/60 px-5 py-3">
          <button onClick={onCancel} data-autofocus={pending.guard ? undefined : true} className={BUTTON}>
            Cancel
          </button>
          <button onClick={onSave} disabled={busy || blocked || pending.writes.length === 0} className={PRIMARY}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────── hook form ─────────────────────────────

const HOOK_TIPS = {
  event: "When the hook runs: before a tool call, after one, when a prompt is sent, when the agent stops, and so on. The wrong event means the hook runs at the wrong moment or never.",
  matcher:
    "Which tools the hook runs for: a tool name, or several joined with |, like Bash or Edit|Write. Empty means every tool. A typo means the hook never runs, and nothing says so.",
  command:
    "The shell command that runs. It gets the event as JSON on stdin. A path that doesn't exist makes every matching call show a hook error, and a guard that can't run blocks nothing.",
  timeout: "Seconds before the hook is stopped. Empty uses the CLI's default. Too short and a slow hook is cut off before it answers.",
};

function HookForm({
  events,
  row,
  onSubmit,
  onCancel,
}: {
  events: EventInfo[];
  row: HookRow | null;
  onSubmit: (event: string, entry: HookEntry) => void;
  onCancel: () => void;
}) {
  const [event, setEvent] = useState(row?.event ?? events[0]?.name ?? "PreToolUse");
  const [matcher, setMatcher] = useState(row?.entry?.matcher ?? "");
  const [command, setCommand] = useState(String(row?.entry?.config.command ?? ""));
  const [timeout, setTimeoutText] = useState(row?.entry?.config.timeout != null ? String(row.entry.config.timeout) : "");
  const takesMatcher = events.find((e) => e.name === event)?.supportsMatcher ?? true;
  const timeoutBad = timeout.trim() !== "" && !(Number(timeout) > 0);
  const submit = () => {
    const config: Record<string, unknown> = { ...(row?.entry?.config ?? { type: "command" }), command: command.trim() };
    if (timeout.trim()) config.timeout = Number(timeout);
    else delete config.timeout;
    onSubmit(event, { matcher: takesMatcher ? matcher.trim() : (row?.entry?.matcher ?? ""), config });
  };
  return (
    <div className="space-y-3 rounded-lg border border-accent/30 bg-accent/[0.05] p-3">
      <div className="text-sm font-medium text-gray-100">{row ? "Edit hook" : "Add a hook"}</div>
      <div className="grid grid-cols-2 gap-3">
        <Labelled label="Event" tip={HOOK_TIPS.event}>
          {row ? (
            <span className="py-1.5 text-sm text-gray-200">{event}</span>
          ) : (
            <Select value={event} onChange={setEvent} options={events.map((e) => ({ label: e.name, value: e.name }))} />
          )}
        </Labelled>
        <Labelled label="Matcher" tip={HOOK_TIPS.matcher}>
          <input
            value={takesMatcher ? matcher : ""}
            disabled={!takesMatcher}
            onChange={(e) => setMatcher(e.target.value)}
            aria-label="Matcher"
            placeholder={takesMatcher ? "Every tool" : "This event takes no matcher"}
            className={`${INPUT} font-mono disabled:opacity-50`}
          />
        </Labelled>
      </div>
      <Labelled label="Command" tip={HOOK_TIPS.command}>
        <input
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          aria-label="Command"
          spellCheck={false}
          placeholder='sh "$HOME/hooks/check.sh"'
          className={`${INPUT} font-mono`}
        />
      </Labelled>
      <Labelled label="Timeout (seconds)" tip={HOOK_TIPS.timeout}>
        <input value={timeout} onChange={(e) => setTimeoutText(e.target.value)} aria-label="Timeout (seconds)" className={`${INPUT} w-32`} />
      </Labelled>
      {timeoutBad && <p className="text-xs text-red-300">The timeout has to be a number of seconds above 0.</p>}
      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className={BUTTON}>
          Cancel
        </button>
        <button onClick={submit} disabled={!command.trim() || timeoutBad} className={PRIMARY}>
          Review and save
        </button>
      </div>
    </div>
  );
}

// ───────────────────────────── curated settings ─────────────────────────────

interface Curated {
  model: string;
  effortLevel: string;
  autoCompactEnabled: string;
  idleCompaction: string;
  awaySummaryEnabled: string;
  crossSessionInbound: string;
  env: [string, string][];
}

const BOOL_KEYS = ["autoCompactEnabled", "awaySummaryEnabled"] as const;

function curatedFrom(root: ConfigRoot): Curated {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const bool = (v: unknown) => (typeof v === "boolean" ? String(v) : "");
  const env = root.env && typeof root.env === "object" && !Array.isArray(root.env) ? (root.env as Record<string, unknown>) : {};
  return {
    model: str(root.model),
    effortLevel: str(root.effortLevel),
    autoCompactEnabled: bool(root.autoCompactEnabled),
    idleCompaction: root.idleCompaction === false ? "false" : "",
    awaySummaryEnabled: bool(root.awaySummaryEnabled),
    crossSessionInbound: str(root.crossSessionInbound),
    env: Object.entries(env).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
  };
}

/** A patch that sets only the fields changed from `was`, so saving one field
 *  never rewrites another (or another profile's). */
function curatedPatch(was: Curated, now: Curated): (root: ConfigRoot) => ConfigRoot {
  return (root) => {
    const next: ConfigRoot = JSON.parse(JSON.stringify(root));
    const set = (key: string, v: unknown) => {
      if (v === undefined) delete next[key];
      else next[key] = v;
    };
    if (now.model !== was.model) set("model", now.model.trim() || undefined);
    if (now.effortLevel !== was.effortLevel) set("effortLevel", now.effortLevel || undefined);
    for (const k of BOOL_KEYS) if (now[k] !== was[k]) set(k, now[k] === "" ? undefined : now[k] === "true");
    if (now.idleCompaction !== was.idleCompaction) set("idleCompaction", now.idleCompaction === "false" ? false : undefined);
    if (now.crossSessionInbound !== was.crossSessionInbound) set("crossSessionInbound", now.crossSessionInbound || undefined);
    // Only the variables that changed, so another profile's own ones stay.
    const before = new Map(was.env.map(([k, v]) => [k.trim(), v]));
    const after = new Map(now.env.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]));
    const gone = [...before.keys()].filter((k) => !after.has(k));
    const changed = [...after].filter(([k, v]) => before.get(k) !== v);
    if (gone.length || changed.length) {
      const had = next.env && typeof next.env === "object" && !Array.isArray(next.env);
      const env = { ...(had ? (next.env as Record<string, unknown>) : {}) };
      for (const k of gone) delete env[k];
      for (const [k, v] of changed) env[k] = v;
      set("env", Object.keys(env).length || had ? env : undefined);
    }
    return next;
  };
}

const SETTING_TIPS = {
  model:
    "The model a new session starts on: an alias like opus, sonnet or haiku, or a full id like claude-opus-5-5. A tab's model pill overrides it. A name the CLI doesn't know makes new sessions fail on their first message.",
  effortLevel:
    "How hard the model thinks by default. Higher is slower and uses more of your plan. A tab's effort pill overrides it. Claude Code ignores any value other than these four.",
  autoCompactEnabled:
    "Compacts the conversation when the context window fills. Off, a long session stops with a context full error instead of carrying on.",
  idleCompaction:
    "Off stops Claude Code, and OctoShell's own idle compaction, from compacting a long session while it sits idle. Not set allows it. Off means the first message after an hour away rereads the whole context at full price.",
  awaySummaryEnabled:
    "The short recap Claude Code writes when you come back to a session after 5 minutes or more away. Off, there's no recap; nothing else changes. OctoShell's While you were away card has its own switch.",
  crossSessionInbound:
    "What happens when another of your Claude sessions sends this one a message. Deliver lets Claude act on it, Hold parks it until you look, Refuse turns it away. Not set delivers only between sessions with the same permission mode. Refuse stops agent to agent messaging on this profile.",
  env: "Environment variables every Claude Code session on this profile gets, its tools and hooks included. A wrong value here (a broken PATH, a stray API key) breaks every session on the profile.",
};

function CuratedSettings({ root, onSave }: { root: ConfigRoot; onSave: (patch: (root: ConfigRoot) => ConfigRoot) => void }) {
  const initial = useMemo(() => curatedFrom(root), [root]);
  const [c, setC] = useState(initial);
  useEffect(() => setC(initial), [initial]);
  const set = (p: Partial<Curated>) => setC((x) => ({ ...x, ...p }));
  const changed = JSON.stringify(c) !== JSON.stringify(initial);
  const tri = (onLabel: string) => [
    { label: "Not set", value: "" },
    { label: onLabel, value: "true" },
    { label: "Off", value: "false" },
  ];
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Labelled label="Model" tip={SETTING_TIPS.model}>
          <input value={c.model} onChange={(e) => set({ model: e.target.value })} aria-label="Model" placeholder="Not set" className={`${INPUT} font-mono`} />
        </Labelled>
        <Labelled label="Effort" tip={SETTING_TIPS.effortLevel}>
          <Select
            value={c.effortLevel}
            onChange={(v) => set({ effortLevel: v })}
            options={[{ label: "Not set", value: "" }, ...["low", "medium", "high", "xhigh"].map((v) => ({ label: v, value: v }))]}
          />
        </Labelled>
        <Labelled label="Auto-compact" tip={SETTING_TIPS.autoCompactEnabled}>
          <Select value={c.autoCompactEnabled} onChange={(v) => set({ autoCompactEnabled: v })} options={tri("On")} />
        </Labelled>
        <Labelled label="Idle compaction" tip={SETTING_TIPS.idleCompaction}>
          <Select
            value={c.idleCompaction}
            onChange={(v) => set({ idleCompaction: v })}
            options={[
              { label: "Not set (allowed)", value: "" },
              { label: "Off", value: "false" },
            ]}
          />
        </Labelled>
        <Labelled label="Recaps" tip={SETTING_TIPS.awaySummaryEnabled}>
          <Select value={c.awaySummaryEnabled} onChange={(v) => set({ awaySummaryEnabled: v })} options={tri("On")} />
        </Labelled>
        <Labelled label="Messages from other sessions" tip={SETTING_TIPS.crossSessionInbound}>
          <Select
            value={c.crossSessionInbound}
            onChange={(v) => set({ crossSessionInbound: v })}
            options={[
              { label: "Not set (same permission mode)", value: "" },
              { label: "Deliver", value: "accept" },
              { label: "Hold for my review", value: "hold" },
              { label: "Refuse", value: "refuse" },
            ]}
          />
        </Labelled>
      </div>
      <Labelled label="Environment variables" tip={SETTING_TIPS.env}>
        <div className="space-y-1.5">
          {c.env.map(([k, v], i) => (
            <div key={i} className="flex gap-2">
              <input
                value={k}
                onChange={(e) => set({ env: c.env.map((p, j) => (j === i ? [e.target.value, p[1]] : p)) })}
                aria-label={`Variable ${i + 1} name`}
                placeholder="NAME"
                spellCheck={false}
                className={`${INPUT} w-56 font-mono`}
              />
              <input
                value={v}
                onChange={(e) => set({ env: c.env.map((p, j) => (j === i ? [p[0], e.target.value] : p)) })}
                aria-label={`Variable ${i + 1} value`}
                type={looksSecret(k, v) ? "password" : "text"}
                placeholder="value"
                spellCheck={false}
                className={`${INPUT} min-w-0 flex-1 font-mono`}
              />
              <button onClick={() => set({ env: c.env.filter((_, j) => j !== i) })} aria-label={`Remove variable ${i + 1}`} className={BUTTON}>
                <Icon name="x" className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <button onClick={() => set({ env: [...c.env, ["", ""]] })} className={BUTTON}>
            Add variable
          </button>
        </div>
      </Labelled>
      <div className="flex justify-end gap-2">
        <button onClick={() => setC(initial)} disabled={!changed} className={BUTTON}>
          Undo changes
        </button>
        <button onClick={() => onSave(curatedPatch(initial, c))} disabled={!changed} className={PRIMARY}>
          Review and save settings
        </button>
      </div>
    </div>
  );
}

function RawEditor({ file, name, kind, events, onSave }: { file: ProfileFile; name: string; kind: AccountKind; events: string[]; onSave: (text: string) => void }) {
  const [text, setText] = useState(file.text ?? "{}\n");
  useEffect(() => setText(file.text ?? "{}\n"), [file]);
  const error = validateConfig(name, text, file.text, kind, events);
  const unknown = error ? [] : unknownKeys(name, text, file.text);
  return (
    <div className="space-y-2">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
        aria-label={`${name} as JSON`}
        className="min-h-[280px] w-full resize-y rounded-sm border border-edge bg-well px-2 py-1.5 font-mono text-xs leading-relaxed text-gray-100 outline-hidden focus:border-accent"
      />
      {error ? (
        <p className="text-xs text-red-300">{`Can't save. ${error}`}</p>
      ) : unknown.length ? (
        <p className="text-xs text-amber-300">{`Not a key OctoShell knows: ${unknown.join(", ")}. It may be a typo the CLI would ignore, or newer than this list. You can still save it.`}</p>
      ) : (
        <p className="text-xs text-muted">Valid JSON, every key known.</p>
      )}
      <p className="text-xs text-muted">
        Raw edits only go to the selected profile, even with the other profile ticked above. This shows the file as it is, tokens
        included; the diff and the Settings fields hide them.
      </p>
      <div className="flex justify-end gap-2">
        <button onClick={() => setText(file.text ?? "{}\n")} disabled={text === (file.text ?? "{}\n")} className={BUTTON}>
          Undo changes
        </button>
        <button onClick={() => onSave(text)} disabled={!!error || text === file.text} className={PRIMARY}>
          Review and save {name}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────────── the tab ─────────────────────────────

export function HooksSettingsTab() {
  const { profiles, agent } = useSettings();
  const [profileId, setProfileId] = useState<string | null>(agent.profileId);
  const profile = profiles.find((p) => p.id === profileId) ?? null;
  const kind: AccountKind = profile ? accountKind(profile) : "claude";
  const configDir = profile?.configDir ?? null;
  const mainName = MAIN_FILE[kind];
  const others = profiles.filter((p) => p.id !== profileId && accountKind(p) === kind);
  const [also, setAlso] = useState<string[]>([]);

  const [main, setMain] = useState<ProfileFile | null>(null);
  const [parked, setParked] = useState<ProfileFile | null>(null);
  const [rows, setRows] = useState<HookRow[] | null>(null);
  const [events, setEvents] = useState<EventInfo[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [form, setForm] = useState<{ row: HookRow | null } | null>(null);
  const [pending, setPending] = useState<PendingSave | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [gen, setGen] = useState(0);
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => setAlso([]), [profileId]);

  useEffect(() => {
    let live = true;
    setMain(null);
    setParked(null);
    setRows(null);
    setEvents(kind === "codex" ? CODEX_EVENTS : []);
    setErr(null);
    setListErr(null);
    (async () => {
      try {
        const [m, p] = await Promise.all([readFile(kind, configDir, mainName), readFile(kind, configDir, DISABLED_FILE)]);
        if (!live) return;
        setMain(m);
        setParked(p);
        try {
          if (kind === "claude") {
            const l = await invoke<ClaudeListing>("claude_hooks_listing", { configDir });
            if (!live) return;
            setRows(claudeRows(l));
            setEvents(l.eventCatalog);
          } else {
            const l = await invoke<CodexListing>("codex_hooks_listing", { codexHome: configDir });
            if (!live) return;
            setRows(codexRows(l, m));
          }
        } catch (e) {
          if (live) setListErr(String(e));
        }
      } catch (e) {
        if (live) setErr(String(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [kind, configDir, mainName, gen]);

  const reload = useCallback(() => setGen((g) => g + 1), []);

  const review = async (title: string, op: Op) => {
    setNotice(null);
    try {
      const targets: { name: string; configDir: string | null; selected: boolean }[] = [
        { name: profile?.name ?? "Default (home)", configDir, selected: true },
        ...(op.kind === "raw" ? [] : others.filter((o) => also.includes(o.id)).map((o: Profile) => ({ name: o.name, configDir: o.configDir, selected: false }))),
      ];
      const writes: FileWrite[] = [];
      const skipped: string[] = [];
      const seen = new Set<string>();
      for (const t of targets) {
        const r = await planFor(kind, t, op, t.selected);
        // Two profiles on one folder (Default and a profile on ~/.claude) are one file.
        if (seen.has(r.path)) continue;
        seen.add(r.path);
        writes.push(...r.writes);
        if (r.skipped) skipped.push(r.skipped);
      }
      // Every file a save writes is checked as the CLI would read it, whichever
      // path built it (form, settings, raw, another profile).
      for (const w of writes) {
        const bad = validateConfig(w.name, w.after, w.before, kind, events.map((e) => e.name));
        if (bad) throw new Error(`${w.profileName}: ${w.name}: ${bad}`);
      }
      // The typed word follows from what the writes take away, not from which
      // button was pressed, so a raw edit that drops a guard asks too.
      const guard = guardConfirmation(writes.filter((w) => w.name === mainName).map((w) => guardLosses(w.before, w.after)));
      setPending({ title, stamp: backupStamp(), writes, skipped, guard });
    } catch (e) {
      setNotice(`Couldn't prepare the change: ${e instanceof Error ? e.message : e}`);
    }
  };

  const save = async () => {
    if (!pending) return;
    setBusy(true);
    const done: string[] = [];
    try {
      for (const w of pending.writes) {
        const r = await invoke<{ path: string; backup: string | null }>("profile_file_write", {
          kind,
          configDir: w.configDir,
          name: w.name,
          text: w.after,
          expected: w.before,
          stamp: pending.stamp,
        });
        done.push(r.backup ? `${r.path} (backup ${r.backup})` : `${r.path} (new file)`);
      }
      setNotice(`Saved ${done.join(", ")}.`);
      setPending(null);
      setForm(null);
    } catch (e) {
      setNotice(`${done.length ? `Saved ${done.join(", ")}, then stopped. ` : ""}Couldn't save: ${e}`);
      setPending(null);
    } finally {
      setBusy(false);
      reload();
    }
  };

  const root = useMemo(() => parseRoot(main?.text ?? null), [main]);
  const parkedRows: HookRow[] = useMemo(
    () =>
      flattenHooks(parseRoot(parked?.text ?? null)).map(({ event, entry }) => ({
        event,
        matcher: entry.matcher,
        command: String(entry.config.command ?? entry.config.prompt ?? entry.config.url ?? ""),
        type: String(entry.config.type ?? "command"),
        source: DISABLED_FILE,
        entry,
      })),
    [parked],
  );
  const cli = kind === "claude" ? "Claude Code (get_hooks_listing)" : "Codex (hooks/list)";

  // While the save dialog is open the page under it is hidden from the
  // accessibility tree, as a modal should be.
  return (
    <>
      <div className="space-y-4" aria-hidden={pending ? true : undefined}>
        <Section
          title="Profile"
          desc="The hooks and main settings of one profile, read from its own files. Every save shows the change first and keeps a copy of the old file beside it (the last 20 per file)."
        >
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted">Profile</span>
              <ProfileSelect provider={kind === "codex" ? "acp-codex" : "claude"} profiles={profiles} value={profileId} onChange={setProfileId} />
            </div>
            {main && <p className="text-xs text-muted">{`Editing ${main.path}${main.text === null ? " (no file yet)" : ""}.`}</p>}
            {others.length === 1 && (
              <label className="flex items-center gap-2 text-xs text-gray-200">
                <input
                  type="checkbox"
                  checked={also.includes(others[0].id)}
                  onChange={(e) => setAlso(e.target.checked ? [others[0].id] : [])}
                  aria-label={`Also apply to the other profile (${others[0].name})`}
                  className="accent-accent"
                />
                {`Also apply to the other profile (${others[0].name})`}
              </label>
            )}
            {others.length > 1 &&
              others.map((o) => (
                <label key={o.id} className="flex items-center gap-2 text-xs text-gray-200">
                  <input
                    type="checkbox"
                    checked={also.includes(o.id)}
                    onChange={(e) => setAlso((a) => (e.target.checked ? [...a, o.id] : a.filter((x) => x !== o.id)))}
                    aria-label={`Also apply to ${o.name}`}
                    className="accent-accent"
                  />
                  {`Also apply to ${o.name}`}
                </label>
              ))}
            {notice && <p className="rounded-lg border border-edge bg-well px-2.5 py-1.5 text-xs text-gray-200">{notice}</p>}
            {err && <p className="text-xs text-red-300">{`Couldn't read the profile's files: ${err}`}</p>}
          </div>
        </Section>

        <Section title="Hooks" desc={`Every hook ${cli} lists for this profile. Hooks from this profile's ${mainName} can be changed here; plugin hooks change with their plugin.`}>
          <div className="space-y-2">
            {root.disableAllHooks === true && (
              <p className="text-xs text-red-300">{`disableAllHooks is on in ${mainName}, so none of these hooks run.`}</p>
            )}
            {parked?.text != null && validateConfig(DISABLED_FILE, parked.text, parked.text, kind, []) && (
              <p className="text-xs text-red-300">{`${parked.path} isn't valid JSON, so the hooks turned off in it don't show here.`}</p>
            )}
            {listErr && <p className="text-xs text-red-300">{`Couldn't list the hooks: ${listErr}`}</p>}
            {!listErr && rows === null && <p className="text-xs text-muted">{`Asking ${cli} for the hooks…`}</p>}
            {rows && (
              <p className="text-xs text-muted">
                {`${rows.length} ${rows.length === 1 ? "hook" : "hooks"} listed by ${cli}.`}
              </p>
            )}
            {rows?.map((r, i) => {
              const guard = isGuard(r.command, r.event);
              return (
                <div key={i} className="flex items-start gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-medium text-gray-100">{r.event}</span>
                      {r.matcher && <span className="font-mono text-accent">{r.matcher}</span>}
                      {guard && <span className="rounded-sm bg-red-500/15 px-1.5 py-0.5 text-xs text-red-300">guard</span>}
                    </div>
                    <div className="truncate font-mono text-xs text-muted" title={maskCommand(r.command)}>
                      {maskCommand(r.command)}
                    </div>
                  </div>
                  <span className="mt-0.5 shrink-0 rounded-sm bg-well px-1.5 py-0.5 text-xs text-muted">{r.source}</span>
                  {r.entry && r.type === "command" && (
                    <button onClick={() => setForm({ row: r })} aria-label={`Edit ${hookName(r.command)} (${r.event})`} className="shrink-0 text-xs text-muted hover:text-accent">
                      Edit
                    </button>
                  )}
                  {r.entry && (
                    <button
                      onClick={() =>
                        review(`Turn off this ${r.event} hook`, { kind: "disable", event: r.event, entry: r.entry! })
                      }
                      aria-label={`Turn off ${hookName(r.command)} (${r.event})`}
                      className="shrink-0 text-xs text-muted hover:text-red-300"
                    >
                      Turn off
                    </button>
                  )}
                </div>
              );
            })}
            {parkedRows.length > 0 && (
              <div className="space-y-1 pt-2">
                <div className="text-xs text-muted">Turned off in OctoShell</div>
                {parkedRows.map((r, i) => (
                  <div key={i} className="flex items-start gap-2 rounded-sm border border-dashed border-edge px-2 py-1.5 text-sm opacity-80">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs">
                        <span className="font-medium text-gray-200 line-through">{r.event}</span>
                        {r.matcher && <span className="font-mono text-muted">{r.matcher}</span>}
                      </div>
                      <div className="truncate font-mono text-xs text-muted" title={maskCommand(r.command)}>
                        {maskCommand(r.command)}
                      </div>
                    </div>
                    <button
                      onClick={() => review(`Turn this ${r.event} hook back on`, { kind: "enable", event: r.event, entry: r.entry! })}
                      aria-label={`Turn on ${hookName(r.command)} (${r.event})`}
                      className="shrink-0 text-xs text-muted hover:text-accent"
                    >
                      Turn on
                    </button>
                  </div>
                ))}
              </div>
            )}
            {form ? (
              <HookForm
                key={form.row ? `${form.row.event}:${form.row.command}` : "new"}
                events={events}
                row={form.row}
                onCancel={() => setForm(null)}
                onSubmit={(event, entry) =>
                  form.row?.entry
                    ? review(`Change this ${event} hook`, { kind: "edit", event, from: form.row.entry, to: entry })
                    : review(`Add a ${event} hook`, { kind: "add", event, entry })
                }
              />
            ) : (
              <button onClick={() => setForm({ row: null })} disabled={!main || events.length === 0} className={BUTTON}>
                Add a hook
              </button>
            )}
          </div>
        </Section>

        {kind === "claude" ? (
          main && (
            <Section title="Settings" desc={`The settings in ${mainName} that matter most to an agent tab. Not set leaves the choice to Claude Code.`}>
              <CuratedSettings root={root} onSave={(patch) => review("Save settings", { kind: "settings", patch })} />
            </Section>
          )
        ) : (
          <Section title="Settings" desc="Codex keeps its settings in config.toml, which this tab doesn't edit.">
            <p className="text-xs text-muted">Its hooks are in hooks.json, listed above.</p>
          </Section>
        )}

        <Section title="Added by OctoShell" desc="What OctoShell adds to each agent run on top of the profile. It adds no hooks of its own; these are rules and flags, each with its own switch elsewhere in Settings.">
          {kind === "claude" ? (
            <div className="space-y-1">
              {OCTOSHELL_ADDS.map((a) => (
                <div key={a.name} className="rounded-sm border border-edge px-2 py-1.5">
                  <div className="text-xs font-medium text-gray-100">{a.name}</div>
                  <div className="text-xs leading-relaxed text-muted">{a.what}</div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted">Nothing in Codex's files. OctoShell passes the model and effort you pick, answers Codex's approval requests in the tab, and adds no hooks.</p>
          )}
        </Section>

        {main && (
          <div className="rounded-lg border border-edge px-3 py-2">
            <button onClick={() => setAdvanced((a) => !a)} aria-expanded={advanced} className="flex w-full items-center gap-1.5 text-left text-sm text-gray-200">
              <Icon name="chevron-down" className={`h-3.5 w-3.5 text-muted transition-transform ${advanced ? "rotate-180" : ""}`} />
              Advanced: edit {mainName} as JSON
            </button>
            {advanced && (
              <div className="mt-3">
                <RawEditor file={main} name={mainName} kind={kind} events={events.map((e) => e.name)} onSave={(text) => review(`Save ${mainName}`, { kind: "raw", text, base: main.text })} />
              </div>
            )}
          </div>
        )}
      </div>
      {pending && <SaveDialog pending={pending} busy={busy} onSave={save} onCancel={() => setPending(null)} />}
    </>
  );
}
