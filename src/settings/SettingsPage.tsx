import { createContext, isValidElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { SmartDispatchSection } from "./SmartDispatchSection";
import { HooksSettingsTab } from "./HooksSettingsTab";
import { KeyboardSection } from "./KeyboardSection";
import { MemorySection } from "./MemorySection";
import { useDismiss } from "../util/useDismiss";
import { ContextStrategySection } from "./ContextStrategySection";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import QRCode from "qrcode";
import { EXPIRY_CHOICES, fmtCountdown, mobileStore, useMobile } from "../mobile/mobileStore";
import { modStore, useMods } from "../mods/modStore";
import { PERMISSION_LABELS } from "../mods/modTypes";
import { exportWorkspace, importWorkspace, peekWorkspace, type Snapshot } from "../util/workspaceTransfer";
import { WhisperPanel } from "../voice/WhisperPanel";
import { Icon, type IconName } from "../ui/icons";
import {
  modelsFor,
  settingsStore,
  useSettings,
  type AutoCleanMode,
  type DefaultShell,
  type OllamaSettings,
  type Profile,
  type ColumnId,
  FONT_SIZE_DEFAULT,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  type NotifyScope,
  type ProgressSteps,
  type SttEngine,
  type TraceSpeed,
} from "./settingsStore";
import { PROVIDERS, supportsProfile, type AgentProvider } from "../agents/providers";
import { modelLabelFor } from "../agents/modelLabel";
import { readCliContext } from "../agents/contextStrategy";
import { accountKind, accountKindFor, defaultPhonePort, profilesFor, type AccountKind, type SystemSettings } from "./settingsStore";
import { DONE_EVENTS, NOTIFY_EVENTS, type NotifyAction, type NotifyEventId } from "../notifications/events";
import { BUNDLED_SOUNDS, playSound, systemSounds, type SystemSound } from "../notifications/sounds";
import { useOllamaModels, ollamaModelOptions, refreshOllamaModels } from "../agents/ollamaModels";
import { strategyStore, useStrategy } from "../strategy/strategyStore";
import type { StrategyRole } from "../strategy/roles";
import { vacuumDb, type VacuumResult } from "../util/db";
import { useMemoryStats } from "../memory/memoryStore";
import { addDirsFor, projectConfigStore, useProjectScripts } from "../projects/projectConfig";
import { effectiveShell, hasModKey, isMac, isWindows, platform } from "../platform/platform";
import { updateStore, useUpdate } from "../updates/updateStore";
import { RELEASES } from "../updates/changelog";
import { THEMES } from "../util/theme";
import { usePlacePart } from "../util/usePlacePart";
import { DEFAULT_GUARD, readGuard, thresholds, type GuardSettings } from "../agents/machineGuard";
import { readMcpPolicy, type McpPolicy } from "../agents/mcpPick";

type TabId =
  | "accounts"
  | "review"
  | "local"
  | "roles"
  | "skills"
  | "hooks"
  | "memory"
  | "scripts"
  | "workspace"
  | "appearance"
  | "keyboard"
  | "notifications"
  | "system";
const TABS: { id: TabId; label: string }[] = [
  { id: "accounts", label: "Accounts & models" },
  { id: "review", label: "Review & QA" },
  { id: "local", label: "Local models" },
  { id: "roles", label: "Strategy roles" },
  { id: "skills", label: "Skills" },
  { id: "hooks", label: "Hooks & settings" },
  { id: "memory", label: "Memory" },
  { id: "scripts", label: "Project scripts" },
  { id: "workspace", label: "Workspace & git" },
  { id: "appearance", label: "Appearance" },
  { id: "keyboard", label: "Shortcuts" },
  { id: "notifications", label: "Notifications" },
  { id: "system", label: "System" },
];
/** The sections, for the command palette's "open a section" rows. */
export const SETTINGS_TABS: readonly { id: string; label: string }[] = TABS;
/** The nav draws a line after these. */
const LINE_AFTER: TabId[] = ["memory", "workspace"];
/** Section ids from before the sections were regrouped, still accepted. */
const OLD_TAB_IDS: Record<string, TabId> = { ai: "accounts", projects: "scripts" };

function tabFrom(id?: string): TabId {
  if (!id) return "accounts";
  if (OLD_TAB_IDS[id]) return OLD_TAB_IDS[id];
  return TABS.some((t) => t.id === id) ? (id as TabId) : "accounts";
}

/** Sections search can't look inside without opening them (they read from disk
 *  or are one long list of their own), so search knows them by these words. */
const OPAQUE_TABS: Partial<Record<TabId, string>> = {
  hooks: "hooks guards commit-guard settings.json hooks.json turn off disableAllHooks environment variables auto-compact recaps profile backup",
  keyboard: "keyboard shortcuts keys hotkeys bindings",
  memory: "memory memories claude memories memory.md workspace memory forget",
};

/** Lets a card open another section ("See and manage memories"). */
const GoToTab = createContext<(tab: TabId) => void>(() => {});

/** While Settings is being searched: the query in lower case, and whether the
 *  section's own name matched (then every card in it shows). Null otherwise. */
const SearchCtx = createContext<{ q: string; all: boolean } | null>(null);

/** Every string a card shows or carries as a label, gathered from the elements
 *  it was given, without rendering anything. Components inside it count by
 *  their props (a ToggleRow's label and desc, a Select's options). */
function textOf(node: ReactNode, out: string[] = []): string[] {
  if (node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const n of node) textOf(n as ReactNode, out);
    return out;
  }
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    for (const k of ["label", "title", "placeholder", "desc", "more", "searchText"]) {
      const v = props[k];
      if (typeof v === "string") out.push(v);
      else if (k === "desc" || k === "more") textOf(v as ReactNode, out);
    }
    if (Array.isArray(props.options)) {
      for (const o of props.options as { label?: unknown }[]) if (typeof o?.label === "string") out.push(o.label);
    }
    textOf(props.children as ReactNode, out);
  }
  return out;
}

function matches(q: string, nodes: ReactNode[]): boolean {
  return textOf(nodes).join("\n").toLowerCase().includes(q);
}

/** Whether a card shows: always, unless a search is on and none of its words
 *  hold the query. */
function cardShown(search: { q: string; all: boolean } | null, words: ReactNode[]): boolean {
  return !search || search.all || matches(search.q, words);
}

/** A card description longer than about a line: its first sentence, and the
 *  rest for the "How this works" fold. */
function splitDesc(desc: ReactNode): [ReactNode, ReactNode] {
  if (typeof desc !== "string" || desc.length <= 120) return [desc, null];
  const m = /^(.+?[.!?])\s+(?=[A-Z"'“‘])/s.exec(desc);
  return m ? [m[1], desc.slice(m[0].length)] : [desc, null];
}

/** "How this works": the rest of a description, closed until asked for. */
function HowItWorks({ children, defaultOpen = false }: { children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <>
      {" "}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-0.5 rounded-sm text-accent transition-colors hover:text-gray-100"
      >
        How this works
        <Icon name="chevron-down" className={`h-3 w-3 transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && <span className="mt-1 block">{children}</span>}
    </>
  );
}

/** A description with its fold, opened by itself when a search matched the
 *  folded part. */
function Desc({ desc, more }: { desc: ReactNode; more?: ReactNode }) {
  const search = useContext(SearchCtx);
  const [first, rest] = more !== undefined ? [desc, more] : splitDesc(desc);
  const open = !!search && !!rest && matches(search.q, [rest]);
  return (
    <>
      {first}
      {rest ? <HowItWorks key={open ? "open" : "shut"} defaultOpen={open}>{rest}</HowItWorks> : null}
    </>
  );
}

/** A link to another section, inside a card. */
function TabLink({ to, children }: { to: TabId; children: ReactNode }) {
  const go = useContext(GoToTab);
  return (
    <button
      type="button"
      onClick={() => go(to)}
      className="inline-flex items-center gap-1 rounded-sm text-xs text-accent transition-colors hover:text-gray-100"
    >
      {children}
      <Icon name="arrow-right" className="h-3 w-3" />
    </button>
  );
}

/** The running version, read once when Settings shows it. The update store
 *  only learns it during a check, so without this "Version" stayed blank and
 *  the changelog never said which release you're on. */
let appVersionRead: Promise<string | null> | null = null;
function useAppVersion(): string | null {
  const u = useUpdate();
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (u.current) return;
    let live = true;
    appVersionRead ??= getVersion().catch(() => null);
    void appVersionRead.then((v) => live && setVersion(v));
    return () => {
      live = false;
    };
  }, [u.current]);
  return u.current ?? version;
}

/** An open project, passed in so the Project Scripts tab can list them. */
export interface SettingsProject {
  id: string;
  name: string;
  cwd: string;
  /** Set when this project is a worktree nested under that parent project. */
  parentId?: string;
}

/** How many of the front chat's projects took the profile, and how many run an agent that
 *  can't use it and were left alone. */
export interface ApplyProfileResult {
  applied: number;
  skipped: number;
}

/** What each column is called in the layout picker, and the order the picker
 *  offers them in. The ids are the stored ones (see ColumnOrder). */
const COLUMN_LABELS: { id: ColumnId; label: string }[] = [
  { id: "projects", label: "Projects" },
  { id: "work", label: "Terminal & feed" },
  { id: "orchestrator", label: "Orchestrator" },
];

const POSITIONS = ["First (left)", "Second (middle)", "Third (right)"];

const PROGRESS_OPTIONS: { label: string; value: ProgressSteps }[] = [
  { label: "Always", value: "always" },
  { label: "Only for bigger tasks", value: "bigger" },
  { label: "Off", value: "off" },
];

const PROGRESS_DESC: Record<ProgressSteps, string> = {
  always:
    "Every task starts with a plan of 3 to 7 steps that fills the progress bar over the feed, a one-line errand included.",
  bigger:
    "An errand of 1 to 3 obvious actions, like a question or a one-line edit, runs without steps. Anything bigger gets the plan and the bar.",
  off: "Agents get no steps to follow and no progress bar shows.",
};

/** Monospace fonts offered for the terminal/feed ("" = the app's theme default). */
/** Monospace families worth offering, in rough order of how likely a developer
 *  is to want them. The list is filtered against what the machine actually has
 *  before it is shown: a family we cannot render is worse than useless in a
 *  picker, because choosing it silently changes nothing. Nerd Font builds are
 *  listed separately because they install under their own family name, so a
 *  machine with FiraCode Nerd Font has no "Fira Code" to match. */
const FONT_CANDIDATES: string[] = [
  "JetBrains Mono",
  "JetBrainsMono Nerd Font",
  "Cascadia Code",
  "Cascadia Mono",
  "Consolas",
  "Fira Code",
  "FiraCode Nerd Font",
  "IBM Plex Mono",
  "Source Code Pro",
  "SauceCodePro Nerd Font",
  "Hack",
  "Hack Nerd Font",
  "Iosevka",
  "MesloLGS NF",
  "Geist Mono",
  "Victor Mono",
  "Monaspace Neon",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
  "Menlo",
  "SF Mono",
  "Courier New",
  "Lucida Console",
];

/** The candidates this machine can render. JetBrains Mono ships with the app,
 *  so it is always offered whatever the check says. A family the user already
 *  chose stays in the list too, marked, so an unavailable saved value does not
 *  quietly turn into something else when the settings page opens. */
function availableFonts(chosen: string): { label: string; value: string }[] {
  const has = (family: string) => {
    try {
      return document.fonts.check(`12px "${family}"`);
    } catch {
      return true; // no FontFaceSet: offer everything rather than nothing
    }
  };
  const out = [{ label: "Theme default (JetBrains Mono)", value: "" }];
  for (const family of FONT_CANDIDATES) {
    if (family === "JetBrains Mono" || has(family)) out.push({ label: family, value: family });
  }
  if (chosen && !out.some((o) => o.value === chosen)) {
    out.push({ label: `${chosen} (not installed)`, value: chosen });
  }
  return out;
}

/**
 * Full-page application settings, organised into tabs: the per-surface AI
 * defaults & profiles, the Git/worktree automation, the look & feel, and storage
 * maintenance. Everything reads/writes the shared {@link settingsStore}.
 */
export function SettingsPage({
  onClose,
  onSandboxLogin,
  onShowOnboarding,
  initialTab,
  focusProjectCwd,
  projects = [],
  onApplyProfileToAll,
}: {
  onClose: () => void;
  onSandboxLogin: () => void;
  onShowOnboarding: () => void;
  initialTab?: string;
  focusProjectCwd?: string;
  projects?: SettingsProject[];
  /** Push the default profile onto every project that is already open and can
   *  use it, and say how many took it and how many were skipped. Without it the
   *  default only reaches projects created from here on, which reads as the
   *  setting not working. */
  onApplyProfileToAll?: (profileId: string | null) => ApplyProfileResult;
}) {
  const [tab, setTab] = useState<TabId>(() => tabFrom(initialTab));
  usePlacePart({ overlay: "settings", settingsTab: tab });
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const search = useRef<HTMLInputElement>(null);
  const go = useCallback((t: TabId) => {
    setQuery("");
    setTab(t);
  }, []);
  // Escape closes Settings, unless a dialog inside it (a confirmation, the model
  // catalog) is on top, or a control already used the key.
  const page = useRef<HTMLDivElement>(null);
  useDismiss(true, page, onClose, { outside: false });

  // ⌘F (Ctrl+F) goes to the search box while Settings is open, unless a
  // dialog inside it has the keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!hasModKey(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      if (page.current?.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const body = (t: TabId, searching: boolean) => {
    switch (t) {
      case "accounts":
        return <AiTab projects={projects} onApplyProfileToAll={onApplyProfileToAll} />;
      case "review":
        return <ReviewTab />;
      case "local":
        return <LocalLlmTab />;
      case "roles":
        return <StrategyRolesTab />;
      case "skills":
        return <SkillsTab projects={projects} />;
      case "hooks":
        return <HooksSettingsTab />;
      case "memory":
        return <MemorySection />;
      case "scripts":
        return <ProjectScriptsTab projects={projects} focusCwd={searching ? undefined : focusProjectCwd} />;
      case "workspace":
        return <WorkspaceTab />;
      case "appearance":
        return <AppearanceTab />;
      case "keyboard":
        return <KeyboardSection />;
      case "notifications":
        return <NotificationsTab />;
      case "system":
        return <SystemTab onSandboxLogin={onSandboxLogin} onShowOnboarding={onShowOnboarding} />;
    }
  };

  return (
    <div ref={page} className="flex h-full flex-col bg-well text-gray-100">
      <div className="flex items-center justify-between px-4 py-3">
        <h1 className="text-lg font-semibold text-gray-100">Settings</h1>
        <button
          onClick={onClose}
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-sm text-muted transition-colors hover:bg-edge hover:text-gray-200"
        >
          <Icon name="x" className="h-4 w-4" /> Close
        </button>
      </div>

      <div className="flex flex-1 gap-2 overflow-hidden px-2 pb-2">
        {/* Vertical tab rail — its own panel. */}
        <nav className="flex w-52 shrink-0 flex-col gap-1 overflow-y-auto rounded-xl border border-edge bg-panel p-2">
          <div className="relative mb-1">
            <Icon name="search" className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <input
              ref={search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Escape clears a search first; an empty box lets it close Settings.
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
              type="search"
              spellCheck={false}
              aria-label="Search settings"
              placeholder="Search settings"
              className="w-full rounded-lg border border-edge bg-well py-1.5 pl-7 pr-12 text-xs text-gray-100 outline-hidden transition-colors placeholder:text-muted hover:border-accent/40 focus:border-accent [&::-webkit-search-cancel-button]:hidden"
            />
            <kbd className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 rounded-sm border border-edge bg-card px-1 font-mono text-[10px] text-muted">
              {isMac() ? "⌘F" : "Ctrl F"}
            </kbd>
          </div>
          {TABS.map((t) => {
            const active = !q && tab === t.id;
            return (
              <div key={t.id} className="contents">
                <button
                  onClick={() => go(t.id)}
                  aria-current={active ? "page" : undefined}
                  className={`rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                    active ? "bg-edge" : "text-muted hover:bg-edge/50 hover:text-gray-200"
                  }`}
                >
                  <span className={active ? "text-grad font-semibold" : undefined}>{t.label}</span>
                </button>
                {LINE_AFTER.includes(t.id) && <hr className="mx-1 my-1 border-edge" />}
              </div>
            );
          })}
        </nav>

        {/* Content — one panel; sections are nested cards inside it. */}
        <div className="flex-1 overflow-y-auto rounded-xl border border-edge bg-panel p-4">
          <GoToTab.Provider value={go}>
            <div className="mx-auto max-w-2xl space-y-3">
              {q ? (
                // Every section renders, and each card hides itself unless its
                // own words hold the query. A section shows only when one of its
                // cards did ([data-card]), so nothing is indexed or stored.
                <>
                  {TABS.map((t) => {
                    const all = t.label.toLowerCase().includes(q);
                    const words = OPAQUE_TABS[t.id];
                    if (words !== undefined) {
                      return all || words.includes(q) ? (
                        <div key={t.id} data-card className="space-y-2">
                          <ResultHead label={t.label} onOpen={() => go(t.id)} />
                          <p className="px-1 text-xs text-muted">Open {t.label} to see what it holds.</p>
                        </div>
                      ) : null;
                    }
                    return (
                      <div key={t.id} className="hidden space-y-3 has-[[data-card]]:block">
                        <ResultHead label={t.label} onOpen={() => go(t.id)} />
                        <SearchCtx.Provider value={{ q, all }}>{body(t.id, true)}</SearchCtx.Provider>
                      </div>
                    );
                  })}
                  <p className="px-1 text-sm text-muted [:has([data-card])>&]:hidden">
                    No setting matches “{query.trim()}”. Escape clears the search.
                  </p>
                </>
              ) : (
                body(tab, false)
              )}
            </div>
          </GoToTab.Provider>
        </div>
      </div>
    </div>
  );
}

/** A section's name over its search results; it opens the section. */
function ResultHead({ label, onOpen }: { label: string; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex items-center gap-1.5 rounded-sm px-1 text-xs font-semibold text-muted transition-colors hover:text-gray-200"
    >
      {label}
      <Icon name="arrow-right" className="h-3 w-3" />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Tab 1: Accounts & models
// ---------------------------------------------------------------------------
function AiTab({
  projects,
  onApplyProfileToAll,
}: {
  projects: SettingsProject[];
  onApplyProfileToAll?: (profileId: string | null) => ApplyProfileResult;
}) {
  const [applied, setApplied] = useState<ApplyProfileResult | null>(null);
  const { profiles, agent, orchestrator, globalRules, spendLimitUsd, questionTimeoutMin, orchestratorReadonly, progressSteps } =
    useSettings();

  const addProfile = async (kind: AccountKind) => {
    const dir = await open({
      directory: true,
      title: kind === "codex" ? "Pick a Codex home (CODEX_HOME)" : "Pick a Claude profile folder (CLAUDE_CONFIG_DIR)",
    });
    if (typeof dir !== "string") return;
    const name = dir.split(/[\\/]/).filter(Boolean).pop() || "profile";
    settingsStore.addProfile(name, dir, kind);
  };

  return (
    <>
      <Section
        title="Accounts"
        desc="Each account is a config folder with its own login. Agents, the orchestrator and the review agent pick one per provider: Claude runs with CLAUDE_CONFIG_DIR, Codex with CODEX_HOME. 'Auto may use' decides whether automatic dispatch can choose that account; switch it off for one you want to save."
      >
        {(["claude", "codex"] as const).map((kind) => {
          const list = profiles.filter((p) => accountKind(p) === kind);
          return (
            <div key={kind} className="mb-3 last:mb-0">
              <div className="mb-1.5 flex items-center gap-2 text-[11px] uppercase tracking-wider text-muted">
                <span>{kind === "claude" ? "Claude" : "Codex"}</span>
                <span className="normal-case tracking-normal text-muted">
                  {kind === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"}
                </span>
              </div>
              <div className="space-y-1.5">
                {list.length === 0 && (
                  <p className="text-xs text-muted">None yet. Add the account's folder.</p>
                )}
                {list.map((p) => (
                  <div key={p.id} className="flex items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm">
                    <span className="font-medium">{p.name}</span>
                    <span className="flex-1 truncate text-xs text-muted" title={p.configDir}>{p.configDir}</span>
                    <span className="flex shrink-0 items-center gap-2 text-[11px] text-muted" title="Automatic dispatch may pick this account">
                      Auto may use
                      <Toggle
                        checked={p.autoAllowed !== false}
                        onChange={(v) => settingsStore.setProfile(p.id, { autoAllowed: v })}
                        ariaLabel={`Auto may use ${p.name}`}
                      />
                    </span>
                    <button
                      onClick={() => settingsStore.removeProfile(p.id)}
                      title="Remove this account from OctoShell (the folder is not touched)"
                      className="text-muted hover:text-red-300"
                    >
                      <Icon name="trash-2" className="h-4 w-4" />
                    </button>
                  </div>
                ))}
                <button
                  onClick={() => void addProfile(kind)}
                  className="inline-flex items-center gap-1.5 rounded-sm border border-edge px-3 py-1 text-xs text-gray-200 hover:bg-edge"
                >
                  <Icon name="plus" className="h-3.5 w-3.5" /> Add {kind === "claude" ? "Claude" : "Codex"} account…
                </button>
              </div>
            </div>
          );
        })}
      </Section>

      <Section title="Agents" desc="What a new agent starts with. Open projects keep their own.">
        <div className="grid grid-cols-3 gap-3">
          <Field label="Provider">
            <Select
              value={agent.provider}
              // Reset the model on a provider switch: a claude alias ("opus") is
              // meaningless to gemini/ollama and vice-versa (mirrors the orchestrator).
              onChange={(v) => settingsStore.setAgentDefaults({ provider: v as AgentProvider, model: null })}
              options={PROVIDERS.map((p) => ({ label: p.label, value: p.value }))}
            />
          </Field>
          <Field label="Model">
            <ModelSelect
              provider={agent.provider}
              value={agent.model}
              configDir={profileDir(profiles, agent.profileId)}
              onChange={(v) => settingsStore.setAgentDefaults({ model: v })}
            />
          </Field>
          <Field label="Profile">
            {supportsProfile(agent.provider) ? (
              <ProfileSelect
                provider={agent.provider}
                profiles={profilesFor(profiles, agent.provider)}
                value={agent.profileId}
                onChange={(v) => settingsStore.setAgentDefaults({ profileId: v })}
              />
            ) : (
              <p className="px-1 pt-1.5 text-xs text-muted">No account for this provider.</p>
            )}
          </Field>
        </div>
        {onApplyProfileToAll && projects.length > 0 ? (
          <div className="mt-3 flex items-center gap-3">
            <button
              onClick={() => {
                setApplied(onApplyProfileToAll(agent.profileId));
                setTimeout(() => setApplied(null), 5000);
              }}
              className="rounded-lg border border-edge px-3 py-1.5 text-xs text-gray-200 transition-colors hover:bg-edge"
            >
              Apply this profile to all projects in this chat
            </button>
            <span className="text-xs text-muted">
              {applied
                ? `Applied to ${applied.applied} ${applied.applied === 1 ? "project" : "projects"}. Skipped ${
                    applied.skipped === 0
                      ? "none"
                      : `${applied.skipped} that ${applied.skipped === 1 ? "runs" : "run"} another kind of agent`
                  }.`
                : "Otherwise the profile above only applies to projects opened from now on."}
            </span>
          </div>
        ) : null}
        <div className="mt-3">
          <ToggleRow
            label="Ask before running commands"
            desc="New agents ask you before each Bash, Edit and Write call. Turn it off and they run with --dangerously-skip-permissions, which is faster and means an agent can run any command in that project without asking. Each project keeps whichever setting you last gave it. Gemini agents never ask, and neither does a Claude agent in the Docker sandbox (System)."
            checked={agent.approval}
            onChange={(v) => settingsStore.setAgentDefaults({ approval: v })}
          />
        </div>
        <details className="mt-3 rounded-lg border border-edge px-3 py-2">
          <summary className="cursor-pointer text-sm text-gray-200">Advanced: progress steps</summary>
          <div className="mt-3 space-y-2">
            <Field label="Progress steps">
              <Select
                ariaLabel="Progress steps"
                value={progressSteps}
                onChange={(v) => settingsStore.setProgressSteps(v as ProgressSteps)}
                options={PROGRESS_OPTIONS}
              />
            </Field>
            <p className="text-xs leading-relaxed text-muted">{PROGRESS_DESC[progressSteps]}</p>
            <p className="text-xs leading-relaxed text-muted">
              For Claude and Codex agents in every project. A project can have its own in Project scripts. Applies from
              the next message.
            </p>
          </div>
        </details>
      </Section>

      <SmartDispatchSection />

      <ContextStrategySection />

      <Section title="Orchestrator" desc="What the Workspace Assistant runs with.">
        <div className="grid grid-cols-3 gap-3">
          <Field label="Provider">
            <Select
              value={orchestrator.provider}
              onChange={(v) =>
                // Reset the model: a claude alias ("opus") is meaningless to gemini
                // and vice-versa, so fall back to each provider's "Default".
                settingsStore.setOrchestratorDefaults({ provider: v as AgentProvider, model: null })
              }
              // Every provider can back the orchestrator: claude/gemini via their
              // CLIs, acp-ollama via Ollama's HTTP chat, and the other ACP adapters
              // via a one-shot ACP turn (acp_oneshot). The orchestrator only needs
              // text back, so no tools/streaming are required.
              options={PROVIDERS.map((p) => ({ label: p.label, value: p.value }))}
            />
          </Field>
          <Field label="Model">
            <ModelSelect
              provider={orchestrator.provider}
              value={orchestrator.model}
              configDir={profileDir(profiles, orchestrator.profileId)}
              onChange={(v) => settingsStore.setOrchestratorDefaults({ model: v })}
            />
          </Field>
          {supportsProfile(orchestrator.provider) ? (
            <Field label="Profile">
              <ProfileSelect
                provider={orchestrator.provider}
                profiles={profilesFor(profiles, orchestrator.provider)}
                value={orchestrator.profileId}
                onChange={(v) => settingsStore.setOrchestratorDefaults({ profileId: v })}
              />
            </Field>
          ) : (
            <Field label="Profile">
              <p className="px-1 pt-1.5 text-xs text-muted">
                No account for this provider.
              </p>
            </Field>
          )}
        </div>
        <div className="mt-3">
          <ToggleRow
            label="Read-only inspection"
            desc="Let the orchestrator run read-only commands (git status/log/diff, git worktree list, gh pr view, ls/cat/rg…) and read files, so it verifies reality instead of guessing. It can never write code or run other commands; only dispatched agents do that."
            checked={orchestratorReadonly}
            onChange={(v) => settingsStore.setOrchestratorReadonly(v)}
          />
        </div>
      </Section>

      <OrchestratorMcpSection cwds={projects.map((p) => p.cwd)} />
      <AgentMcpSection cwds={projects.map((p) => p.cwd)} />

      <WorkspaceMemoryCard />

      <Section
        title="Global rules"
        desc="Added to every agent’s and the orchestrator’s instructions. Edits reach new agent sessions only."
        more="An agent gets them once, in front of the first message of its session, so a session already running keeps the rules it started with. The orchestrator gets them on every turn. They are separate from any CLAUDE.md."
      >
        <textarea
          value={globalRules}
          onChange={(e) => settingsStore.setGlobalRules(e.target.value)}
          aria-label="Global rules"
          placeholder="No global rules. Agents get only their own instructions."
          className="min-h-[120px] w-full resize-y rounded-sm border border-edge bg-well px-2 py-1.5 text-sm leading-relaxed text-gray-100 outline-hidden focus:border-accent"
        />
      </Section>

      <Section
        title="When an agent asks and nobody answers"
        desc="An agent that asks you something pauses until you answer, and costs nothing while it waits. Leave it waiting so you find the question when you're back, or let the agent go with its best guess after a while (it says what it assumed)."
      >
        <div className="flex items-center gap-3">
          <select
            value={questionTimeoutMin == null ? "wait" : "guess"}
            onChange={(e) => settingsStore.setQuestionTimeout(e.target.value === "wait" ? null : 30)}
            className="rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
          >
            <option value="wait">Wait for me</option>
            <option value="guess">Go with its best guess after…</option>
          </select>
          {questionTimeoutMin != null && (
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                step={5}
                value={questionTimeoutMin}
                onChange={(e) => settingsStore.setQuestionTimeout(Math.max(1, Number(e.target.value) || 1))}
                className="w-20 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
              />
              <span className="text-sm text-muted">minutes</span>
            </div>
          )}
        </div>
      </Section>

      <Section
        title="Token spend limit (safety brake)"
        desc="Cost limit ($) per session. When exceeded, OctoShell stops the orchestrator + agents. Only applies with per-token billing (API key); on a subscription no cost is reported."
      >
        <div className="flex items-center gap-3">
          <Toggle
            checked={spendLimitUsd != null}
            onChange={(on) => settingsStore.setSpendLimit(on ? 5 : null)}
            ariaLabel="Token spend limit"
          />
          {spendLimitUsd != null && (
            <div className="flex items-center gap-1">
              <span className="text-sm text-muted">$</span>
              <input
                type="number"
                min={0.5}
                step={0.5}
                value={spendLimitUsd}
                onChange={(e) => settingsStore.setSpendLimit(Math.max(0, Number(e.target.value) || 0))}
                className="w-24 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
              />
              <span className="text-sm text-muted">/ session</span>
            </div>
          )}
        </div>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab: Review & QA, what checks an agent's work before it reaches you
// ---------------------------------------------------------------------------
function ReviewTab() {
  const { profiles, reviewAgent, workspace } = useSettings();
  return (
    <>
      <Section
        title="Review agent"
        desc="An automated agent that reviews a coding agent's diff (with the orchestrator's task context) before it's offered for QA. It runs when a dispatched task makes a new commit or opens a PR, reads that diff, and doesn't run the tests again. Findings appear in the project's Review view; the orchestrator only offers QA once all reviews pass."
      >
        <ToggleRow
          label="Use a review agent"
          desc="When on, a dispatched task that makes a new commit or opens a PR gets a review before QA. A task that commits nothing gets none. Off = straight to QA as before."
          checked={reviewAgent.enabled}
          onChange={(v) => settingsStore.setReviewAgent({ enabled: v })}
        />
        <div className="mt-2 space-y-2">
          <ToggleRow
            label="Done gate"
            desc="When an agent ends its turn on STATUS: DONE, OctoShell runs the project's Tests command (Project scripts) in its folder. The done counts only if it passes. Until then there's no review and no finished banner. If it fails, the agent's tab and the orchestrator get the output, and you get a failure banner. A project with no Tests command has no gate."
            checked={reviewAgent.doneGate}
            onChange={(v) => settingsStore.setReviewAgent({ doneGate: v })}
          />
          <ToggleRow
            label="Auto-QA"
            desc={'After "Merge ready PRs for testing", an agent on the provider and model below turns each PR\'s points into checks a script can prove: HTTP status, page text, API responses, exit codes. OctoShell runs every check itself and ticks only the points that pass, with the command and its output as proof. Anything about looks, feel or taste stays unticked and says "Needs your eyes". It never marks a PR tested: your tick on the last box, or Accept, does that. With the Done gate on, the Tests command runs first, and if it fails nothing is checked.'}
            checked={reviewAgent.autoQa}
            onChange={(v) => settingsStore.setReviewAgent({ autoQa: v })}
          />
        </div>
        {(reviewAgent.enabled || reviewAgent.autoQa) && (
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label="Provider">
              <Select
                value={reviewAgent.provider}
                onChange={(v) => settingsStore.setReviewAgent({ provider: v as AgentProvider, model: null })}
                options={PROVIDERS.map((p) => ({ label: p.label, value: p.value }))}
              />
            </Field>
            <Field label="Model">
              <ModelSelect
                provider={reviewAgent.provider}
                value={reviewAgent.model}
                configDir={profileDir(profiles, reviewAgent.profileId)}
                onChange={(v) => settingsStore.setReviewAgent({ model: v })}
              />
            </Field>
            {supportsProfile(reviewAgent.provider) && (
              <Field label="Profile">
                <ProfileSelect
                  provider={reviewAgent.provider}
                  profiles={profilesFor(profiles, reviewAgent.provider)}
                  value={reviewAgent.profileId}
                  onChange={(v) => settingsStore.setReviewAgent({ profileId: v })}
                />
              </Field>
            )}
          </div>
        )}
      </Section>

      <Section
        title="Manual testing"
        desc={'Right-click a project and pick "Merge ready PRs for testing" to merge every open PR that isn\'t a draft into a <branch>-testing branch in its own worktree and open the QA window with a tab per PR. Ticking every box in a tab marks that PR manually tested.'}
      >
        <ToggleRow
          label="Allow automatic merge after manual testing"
          desc="When the last box in a PR's tab is ticked, merge the PR on GitHub with a merge commit, only if its head is still the commit you tested. Off: OctoShell marks the PR tested and you merge it yourself."
          checked={workspace.manualTestAutoMerge}
          onChange={(v) => settingsStore.setWorkspace({ manualTestAutoMerge: v })}
        />
        <p className="mt-2 text-xs text-muted">
          Tests and Seed test data are set per project. <TabLink to="scripts">Project scripts</TabLink>
        </p>
      </Section>
    </>
  );
}

interface McpServer {
  name: string;
  transport: string;
}

/** Lists the MCP servers from the orchestrator's Claude config and lets the user
 *  tick which ones it may use. Only the ticked servers' tools are pre-approved;
 *  file/Bash tools are never granted, and nothing selected = pure planner.
 *  `cwds` (the open projects) surfaces project-scoped servers too — the backend
 *  resolves them the way the CLI does, nearest directory first. */
function OrchestratorMcpSection({ cwds }: { cwds: string[] }) {
  const { profiles, orchestrator, orchestratorMcp } = useSettings();
  const configDir = profiles.find((p) => p.id === orchestrator.profileId)?.configDir ?? null;
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Servers offered by enabled mods. They are listed here, not auto-enabled: a
  // mod can put a server in front of you, never tick the box for you.
  // useMods() is the subscription: the list itself comes from the store (which
  // applies the enabled/disabled filter), and `mods` is what tells us to recompute
  // when a mod is toggled or reloaded.
  const mods = useMods();
  const modServers = useMemo(() => Object.keys(modStore.mcpServers()), [mods]);

  useEffect(() => {
    let live = true;
    setServers(null);
    setErr(null);
    invoke<McpServer[]>("list_mcp_servers", { configDir, cwds })
      .then((s) => live && setServers(s))
      .catch((e) => live && setErr(String(e)));
    return () => {
      live = false;
    };
    // `cwds` is rebuilt on every render of the parent; key the effect on its
    // content so a new array with the same projects doesn't refetch forever.
  }, [configDir, cwds.join("\u0000")]);

  return (
    <Section
      title="Orchestrator MCP access"
      desc="Which of your configured MCP servers the orchestrator may use. Only the servers switched on have their tools enabled (and pre-approved); it can never edit files or run shell commands through this. Leave all off for a pure planner. Applies to the Claude/Gemini orchestrator transport."
    >
      {err && <p className="text-xs text-red-300">Couldn't read MCP config: {err}</p>}
      {!err && servers === null && <p className="text-xs text-muted">Loading MCP servers…</p>}
      {!err && servers?.length === 0 && modServers.length === 0 && (
        <p className="text-xs text-muted">
          No MCP servers found in this profile's Claude config ({configDir ? configDir : "~/.claude.json"}).
        </p>
      )}
      {servers && servers.length > 0 && (
        <div className="space-y-1">
          {servers.map((s) => {
            const checked = orchestratorMcp.includes(s.name);
            return (
              <div
                key={s.name}
                className="flex items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm transition-colors hover:border-accent/40"
              >
                <span className="font-medium">{s.name}</span>
                <span className="ml-auto rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">
                  {s.transport}
                </span>
                <Toggle
                  checked={checked}
                  onChange={(v) => settingsStore.setOrchestratorMcp(s.name, v)}
                  ariaLabel={`Orchestrator may use ${s.name}`}
                />
              </div>
            );
          })}
        </div>
      )}
      {modServers.length > 0 && (
        <div className="mt-2 space-y-1">
          <p className="text-[11px] uppercase tracking-wider text-muted">From mods</p>
          {modServers.map((name) => {
            const shadowed = servers?.some((s) => s.name === name) ?? false;
            return (
              <div
                key={name}
                className="flex items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm transition-colors hover:border-accent/40"
              >
                <span className="font-medium">{name}</span>
                {shadowed && (
                  <span className="text-[10px] text-amber-300/90" title="Your own config already defines this name, and it wins.">
                    shadowed by your config
                  </span>
                )}
                <span className="ml-auto rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">mod</span>
                <Toggle
                  checked={orchestratorMcp.includes(name)}
                  disabled={shadowed}
                  onChange={(v) => settingsStore.setOrchestratorMcp(name, v)}
                  ariaLabel={`Orchestrator may use ${name}`}
                />
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

/** Which MCP servers agent tabs start with, and whether an agent may start
 *  more by itself (agents/mcpPick.ts). Each tab can change its own from its
 *  MCP chip. */
function AgentMcpSection({ cwds }: { cwds: string[] }) {
  const { profiles, agent, system } = useSettings();
  const policy = readMcpPolicy(system.agentMcp, false);
  const set = (patch: Partial<McpPolicy>) => settingsStore.setSystem({ agentMcp: { ...policy, ...patch } });
  const configDir = profiles.find((p) => p.id === agent.profileId)?.configDir ?? null;
  const [servers, setServers] = useState<McpServer[] | null>(null);
  useEffect(() => {
    if (policy.startWith !== "list") return;
    let live = true;
    invoke<McpServer[]>("list_mcp_servers", { configDir, cwds })
      .then((s) => live && setServers(s))
      .catch(() => live && setServers([]));
    return () => {
      live = false;
    };
  }, [policy.startWith, configDir, cwds.join("\u0000")]);
  return (
    <Section
      title="MCP servers for agents"
      desc="Each MCP server is a process or two per agent (Slack about 90 MB, Blender about 60 MB), started with the session whether it's used or not. A tab can switch its own on or off from the MCP chip in its status row, and an agent can ask for one when its task needs it."
    >
      <div className="flex flex-wrap gap-4">
        <Field label="New agent tabs start with">
          <Select
            value={policy.startWith}
            onChange={(v) => set({ startWith: v as McpPolicy["startWith"] })}
            options={[
              { value: "octo", label: "Only OctoShell's own tools (lightest)" },
              { value: "all", label: "Every server I have configured" },
              { value: "list", label: "Only the servers I pick" },
            ]}
          />
        </Field>
        <Field label="When an agent asks for a server" hint="Ask: the request shows as a card in the agent's tab and the server starts only when you allow it. Auto: the server starts right away and the agent carries on.">
          <Select
            value={policy.onRequest}
            onChange={(v) => set({ onRequest: v as McpPolicy["onRequest"] })}
            options={[
              { value: "ask", label: "Ask (default)" },
              { value: "allow", label: "Auto" },
            ]}
          />
        </Field>
      </div>
      {policy.startWith === "list" && (
        <div className="mt-3 space-y-1">
          {servers === null && <p className="text-xs text-muted">Loading MCP servers…</p>}
          {servers?.length === 0 && <p className="text-xs text-muted">No MCP servers found in this profile's Claude config.</p>}
          {servers?.map((sv) => (
            <div key={sv.name} className="flex items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm">
              <span className="font-medium">{sv.name}</span>
              <span className="ml-auto rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">{sv.transport}</span>
              <Toggle
                checked={policy.list.includes(sv.name)}
                onChange={(v) => set({ list: v ? [...policy.list.filter((n) => n !== sv.name), sv.name] : policy.list.filter((n) => n !== sv.name) })}
                ariaLabel={`New agent tabs start with ${sv.name}`}
              />
            </div>
          ))}
          <p className="text-[11px] leading-relaxed text-muted">
            Servers from a project's own .mcp.json are offered in that project's tabs.
          </p>
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Tab 2 — Local LLM (Ollama)
// ---------------------------------------------------------------------------
type Conn =
  | { state: "idle" }
  | { state: "testing" }
  | { state: "ok"; version: string }
  | { state: "err"; msg: string };

/** Connection · downloader · which model each role runs · advanced knobs for local models. */
function LocalLlmTab() {
  const { ollama, orchestrator, agent, reviewAgent } = useSettings();
  const [conn, setConn] = useState<Conn>({ state: "idle" });
  const [models, setModels] = useState<string[]>([]);
  const [pullTag, setPullTag] = useState("");
  const [browse, setBrowse] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [pull, setPull] = useState<{ active: boolean; pct: number; status: string; icon?: IconName }>({
    active: false,
    pct: -1,
    status: "",
  });

  const refreshModels = async (baseUrl: string) => {
    try {
      setModels(await invoke<string[]>("ollama_tags", { baseUrl }));
    } catch {
      setModels([]);
    }
  };

  const test = async () => {
    setConn({ state: "testing" });
    try {
      const version = await invoke<string>("ollama_version", { baseUrl: ollama.baseUrl });
      setConn({ state: "ok", version });
      void refreshModels(ollama.baseUrl);
    } catch (e) {
      setConn({ state: "err", msg: String(e) });
      setModels([]);
    }
  };

  // Auto-probe on first open. (baseUrl-only dep so re-testing on every keystroke is
  // avoided; the explicit Test button covers manual edits.)
  useEffect(() => {
    void test();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live pull-progress from the backend's `ollama://pull` NDJSON stream.
  useEffect(() => {
    const un = listen<{ model: string; status: string; percent: number }>("ollama://pull", (e) => {
      setPull((p) => (p.active ? { active: true, pct: e.payload.percent, status: e.payload.status } : p));
    });
    return () => {
      void un.then((f) => f());
    };
  }, []);

  const runPull = async (raw: string) => {
    const tag = raw.trim();
    if (!tag || pull.active) return;
    setBrowse(false);
    setPull({ active: true, pct: -1, status: `starting ${tag}…` });
    try {
      await invoke("ollama_pull", { baseUrl: ollama.baseUrl, model: tag });
      setPull({ active: false, pct: 100, status: `pulled ${tag}`, icon: "circle-check" });
      setPullTag("");
      void refreshModels(ollama.baseUrl);
      void refreshOllamaModels(); // keep the shared list (InputBar, selects) in sync
    } catch (e) {
      setPull({ active: false, pct: -1, status: String(e), icon: "circle-x" });
    }
  };

  const deleteModel = async (tag: string) => {
    setConfirmDelete(null);
    try {
      await invoke("ollama_delete", { baseUrl: ollama.baseUrl, model: tag });
      setPull({ active: false, pct: -1, status: `deleted ${tag}`, icon: "trash-2" });
      void refreshModels(ollama.baseUrl);
      void refreshOllamaModels();
    } catch (e) {
      setPull({ active: false, pct: -1, status: String(e), icon: "circle-x" });
    }
  };

  return (
    <>
      <Section
        title="Ollama connection"
        desc="OctoShell drives local models through Ollama (via OpenCode's ACP server), at no token cost. Point this at your running daemon."
      >
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Ollama base URL">
            <input
              value={ollama.baseUrl}
              onChange={(e) => settingsStore.setOllama({ baseUrl: e.target.value })}
              placeholder="http://localhost:11434"
              className="w-64 rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
            />
          </Field>
          <button
            onClick={() => void test()}
            disabled={conn.state === "testing"}
            className="btn-grad rounded-lg px-3 py-1.5 text-sm font-medium"
          >
            {conn.state === "testing" ? "Testing…" : "Test connection"}
          </button>
          <ConnBadge conn={conn} />
        </div>
      </Section>

      <Section
        title="Local models"
        desc="Models already pulled to this machine, plus a downloader to grab any tag from the Ollama library directly from here."
      >
        <div className="mb-3">
          <div className="mb-1.5 text-[11px] uppercase tracking-wider text-muted">Installed</div>
          {conn.state !== "ok" ? (
            <p className="text-xs text-muted">Connect to Ollama to list local models.</p>
          ) : models.length === 0 ? (
            <p className="text-xs text-muted">No models pulled yet. Download one below.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {models.map((m) => (
                <span
                  key={m}
                  className="group flex items-center gap-1.5 rounded-full border border-edge bg-well py-1 pl-2.5 pr-1.5 font-mono text-[11px] text-gray-300"
                >
                  {m}
                  <button
                    onClick={() => setConfirmDelete(m)}
                    disabled={pull.active}
                    title={`Delete ${m}`}
                    className="rounded-full px-1 text-muted transition-colors hover:bg-red-500/20 hover:text-red-300 disabled:opacity-40"
                  >
                    <Icon name="trash-2" className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <Field label="Pull a model tag">
            <input
              value={pullTag}
              onChange={(e) => setPullTag(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void runPull(pullTag)}
              placeholder="qwen2.5-coder:7b"
              className="w-64 rounded-lg border border-edge bg-well px-2.5 py-1.5 font-mono text-sm text-gray-100 outline-hidden focus:border-accent"
            />
          </Field>
          <button
            onClick={() => void runPull(pullTag)}
            disabled={pull.active || !pullTag.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-1.5 text-sm text-amber-300 hover:bg-amber-500/30 disabled:opacity-60"
          >
            {pull.active ? "Pulling…" : <><Icon name="download" className="h-4 w-4" /> Pull model</>}
          </button>
          <button
            onClick={() => setBrowse(true)}
            disabled={pull.active}
            className="rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge disabled:opacity-60"
          >
            Browse models
          </button>
        </div>

        {(pull.active || pull.status) && (
          <div className="mt-3">
            <div className="mb-1 flex items-center justify-between text-[11px] text-muted">
              <span className="flex min-w-0 items-center gap-1">
                {pull.icon && <Icon name={pull.icon} className="h-3 w-3" />}
                <span className="truncate">{pull.status || "Pulling…"}</span>
              </span>
              {pull.pct >= 0 && <span className="tabular-nums text-amber-300">{pull.pct}%</span>}
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
              <div
                className={`h-full rounded-full bg-amber-400 transition-all ${
                  pull.active && pull.pct < 0 ? "w-1/3 animate-pulse" : ""
                }`}
                style={pull.pct >= 0 ? { width: `${pull.pct}%` } : undefined}
              />
            </div>
          </div>
        )}
      </Section>

      <Section
        title="Agent assignment"
        desc="Which model each role runs. To move a role onto a local model, pick Local · Ollama (ACP) as its provider where the role is set."
      >
        <div className="space-y-2">
          <RoleLine label="Orchestrator" provider={orchestrator.provider} model={orchestrator.model} to="accounts" where="Accounts & models" />
          <RoleLine label="Coding agents" provider={agent.provider} model={agent.model} to="accounts" where="Accounts & models" />
          <RoleLine label="Reviewer agent" provider={reviewAgent.provider} model={reviewAgent.model} to="review" where="Review & QA" />
          <p className="rounded-lg border border-edge bg-well px-3 py-2 text-xs leading-relaxed text-muted">
            <Icon name="lightbulb" className="mr-1 inline-block align-[-0.125em] h-3.5 w-3.5" />Tip: give the Reviewer agent a pedantic local model (e.g. <span className="font-mono text-gray-300">qwen2.5-coder:14b</span>)
            to scan for regressions offline at no token cost. Small models
            (&lt;7B) often lack reliable tool-calling, so prefer Qwen2.5-Coder ≥7B for agentic work.
          </p>
        </div>
      </Section>

      <AdvancedLocal ollama={ollama} />

      {browse && (
        <ModelCatalog
          installed={models}
          onPull={(tag) => void runPull(tag)}
          onDelete={(tag) => setConfirmDelete(tag)}
          onClose={() => setBrowse(false)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title="Delete local model?"
          message={
            <>
              This permanently removes <span className="font-mono text-gray-200">{confirmDelete}</span> from
              this machine and frees its disk space. You can pull it again later, but that re-downloads it.
            </>
          }
          confirmLabel="Delete"
          danger
          onConfirm={() => void deleteModel(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </>
  );
}

/** A themed yes/no confirmation modal (replaces the native confirm()). */
function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, box, onCancel, { trap: true });
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" onClick={onCancel}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-sm rounded-xl border border-edge bg-panel p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-semibold text-gray-100">{title}</h3>
        <p className="mt-2 text-xs leading-relaxed text-muted">{message}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onCancel}
            data-autofocus
            className="rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            className={`rounded-lg px-3 py-1.5 text-sm transition-colors ${
              danger
                ? "bg-red-500/20 text-red-300 hover:bg-red-500/30"
                : "bg-accent/20 text-accent hover:bg-accent/30"
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** A curated catalog of popular Ollama models for the Browse modal. Ollama has no
 *  official "list the whole library" API, so this is a hand-picked shortlist
 *  (coding-first) — the free-text Pull box still handles any other tag. */
const MODEL_CATALOG: { tag: string; desc: string; size: string; tools: boolean }[] = [
  { tag: "qwen2.5-coder:7b", desc: "Strong agentic coder, the best all-round local pick", size: "4.7 GB", tools: true },
  { tag: "qwen2.5-coder:14b", desc: "Sharper reasoning; great for the reviewer", size: "9.0 GB", tools: true },
  { tag: "qwen2.5-coder:32b", desc: "Top local coding quality (needs a big GPU)", size: "20 GB", tools: true },
  { tag: "qwen2.5-coder:3b", desc: "Light coder for modest machines", size: "1.9 GB", tools: true },
  { tag: "deepseek-coder-v2:16b", desc: "MoE coder, fast for its quality", size: "8.9 GB", tools: true },
  { tag: "llama3.1:8b", desc: "General-purpose, reliable tool-calling", size: "4.7 GB", tools: true },
  { tag: "mistral:7b", desc: "Fast general model with tool support", size: "4.1 GB", tools: true },
  { tag: "gemma3:12b", desc: "Google Gemma 3, a capable general model", size: "8.1 GB", tools: false },
  { tag: "gemma3:4b", desc: "Small Gemma 3, for chat and orchestration only", size: "3.3 GB", tools: false },
  { tag: "phi4:14b", desc: "Microsoft Phi-4, strong reasoning", size: "9.1 GB", tools: false },
];

/** Browse modal. Two sources, so it's neither stale nor metadata-poor:
 *   • Recommended — the curated {@link MODEL_CATALOG} (hand-picked, carries the
 *     tools/no-tools + size hints that matter for agentic work).
 *   • Live library — fetched at open from ollama.com/library (families, popular
 *     first), with a filter box. Fresh, but names only; pulling a family gets its
 *     `:latest`. Falls back gracefully when the live fetch fails. */
function ModelCatalog({
  installed,
  onPull,
  onDelete,
  onClose,
}: {
  installed: string[];
  onPull: (tag: string) => void;
  onDelete: (tag: string) => void;
  onClose: () => void;
}) {
  const [lib, setLib] = useState<string[] | null>(null);
  const [libErr, setLibErr] = useState(false);
  const [filter, setFilter] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, box, onClose, { trap: true });

  useEffect(() => {
    let alive = true;
    invoke<string[]>("ollama_library")
      .then((l) => alive && setLib(l))
      .catch(() => alive && setLibErr(true));
    return () => {
      alive = false;
    };
  }, []);

  const hasTag = (tag: string) => installed.includes(tag);
  const hasFamily = (name: string) => installed.some((t) => t.split(":")[0] === name);
  // The concrete installed tag for a family (to delete): the first match.
  const familyTag = (name: string) => installed.find((t) => t.split(":")[0] === name) ?? name;
  const DeleteBtn = ({ tag }: { tag: string }) => (
    <button
      onClick={() => onDelete(tag)}
      title={`Delete ${tag}`}
      className="shrink-0 rounded-md px-2 py-0.5 text-xs text-muted transition-colors hover:bg-red-500/20 hover:text-red-300"
    >
      <Icon name="trash-2" className="h-3.5 w-3.5" />
    </button>
  );
  const q = filter.trim().toLowerCase();
  const families = (lib ?? []).filter((n) => !q || n.includes(q)).slice().sort();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label="Browse models"
        className="flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-edge px-4 py-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-100"><Icon name="package-search" className="h-4 w-4" /> Browse models</h3>
            <p className="text-[11px] text-muted">Recommended picks + the live Ollama library.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-muted hover:text-gray-200">
            <Icon name="x" className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {/* Recommended (curated, with tools/size guidance) */}
          <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
            Recommended for OctoShell
          </div>
          {MODEL_CATALOG.map((m) => (
            <div key={m.tag} className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-edge/40">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-sm text-gray-100">{m.tag}</span>
                  <span className="text-[10px] text-muted">{m.size}</span>
                  <span
                    className={`rounded-sm px-1.5 py-0.5 text-[9px] uppercase tracking-wide ${
                      m.tools ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"
                    }`}
                  >
                    {m.tools ? "tools" : "no tools"}
                  </span>
                </div>
                <div className="truncate text-xs text-muted">{m.desc}</div>
              </div>
              {hasTag(m.tag) ? (
                <div className="flex shrink-0 items-center gap-1">
                  <span className="inline-flex items-center gap-1 text-xs text-emerald-300"><Icon name="circle-check" className="h-3.5 w-3.5" /> Installed</span>
                  <DeleteBtn tag={m.tag} />
                </div>
              ) : (
                <button
                  onClick={() => onPull(m.tag)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-amber-500/20 px-3 py-1 text-xs text-amber-300 hover:bg-amber-500/30"
                >
                  <Icon name="download" className="h-3.5 w-3.5" /> Pull
                </button>
              )}
            </div>
          ))}

          {/* Live library */}
          <div className="mt-3 flex items-center justify-between px-2 pb-1 pt-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted">
              Ollama library {lib && `(${lib.length})`}
            </span>
            {lib && (
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="filter…"
                className="w-32 rounded-sm border border-edge bg-well px-2 py-0.5 text-xs text-gray-100 outline-hidden focus:border-accent"
              />
            )}
          </div>
          {libErr ? (
            <p className="px-3 py-2 text-xs text-muted">
              Couldn’t load the live library (offline or the page changed). Recommended list still works, and
              you can type any tag in the Pull box.
            </p>
          ) : lib === null ? (
            <p className="px-3 py-2 text-xs text-muted">Loading the live library…</p>
          ) : (
            families.map((name) => (
              <div key={name} className="flex items-center gap-3 rounded-lg px-3 py-1.5 hover:bg-edge/40">
                <span className="min-w-0 flex-1 truncate font-mono text-sm text-gray-200">
                  {name}
                  <span className="ml-1.5 text-[10px] text-muted">:latest</span>
                </span>
                {hasFamily(name) ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <span className="text-xs text-emerald-300"><Icon name="circle-check" className="h-3.5 w-3.5" /></span>
                    <DeleteBtn tag={familyTag(name)} />
                  </div>
                ) : (
                  <button
                    onClick={() => onPull(name)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-edge px-2.5 py-0.5 text-xs text-gray-200 hover:bg-edge"
                  >
                    <Icon name="download" className="h-3.5 w-3.5" /> Pull
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function ConnBadge({ conn }: { conn: Conn }) {
  if (conn.state === "ok") {
    return (
      <span className="flex items-center gap-1.5 text-xs text-emerald-300">
        <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_6px_2px] shadow-emerald-400/50" />
        Ollama active{conn.version && ` (v${conn.version})`}
      </span>
    );
  }
  if (conn.state === "err") {
    return (
      <span className="flex items-center gap-1.5 text-xs text-red-300/90">
        <span className="h-2 w-2 rounded-full bg-red-400/70" />
        Not detected. Is Ollama running?
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted">
      <span className="h-2 w-2 rounded-full bg-edge" />
      {conn.state === "testing" ? "Checking…" : "Not tested"}
    </span>
  );
}

/** One role and what it runs, read-only: the pickers live where the role is
 *  set, so the two pages can't disagree. */
function RoleLine({
  label,
  provider,
  model,
  to,
  where,
}: {
  label: string;
  provider: AgentProvider;
  model: string | null;
  to: TabId;
  where: string;
}) {
  const isLocal = provider === "acp-ollama";
  const providerLabel = PROVIDERS.find((p) => p.value === provider)?.label ?? provider;
  const modelLabel = model ? (modelLabelFor(modelsFor(provider), model) ?? model.replace(/^ollama\//, "")) : "Default";
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-edge px-3 py-2">
      <span className="w-28 shrink-0 text-sm font-medium text-gray-100">{label}</span>
      <span className={`min-w-0 flex-1 truncate text-xs ${isLocal ? "text-amber-300" : "text-gray-300"}`}>
        {providerLabel} · {modelLabel}
      </span>
      <TabLink to={to}>Change in {where}</TabLink>
    </div>
  );
}

/** Expandable advanced accordion: context window + temperature for local runs. */
function AdvancedLocal({ ollama }: { ollama: OllamaSettings }) {
  const search = useContext(SearchCtx);
  const [open, setOpen] = useState(!!search);
  if (!cardShown(search, ["Advanced: context and sampling", "Context window", "Temperature", "local model Ollama"])) return null;
  return (
    <section data-card className="overflow-hidden rounded-xl border border-edge bg-card">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left transition-colors hover:bg-edge/30"
      >
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-100">
          <span className="h-3.5 w-0.5 rounded-full bg-accent/70" />
          Advanced: context and sampling
        </h2>
        <Icon name="chevron-down" className={`h-4 w-4 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="space-y-5 border-t border-edge/60 p-4">
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-muted">Context window</span>
              <span className="tabular-nums text-xs text-gray-300">
                {ollama.contextWindow.toLocaleString()} tokens
              </span>
            </div>
            <input
              type="range"
              min={2048}
              max={131072}
              step={2048}
              value={ollama.contextWindow}
              onChange={(e) => settingsStore.setOllama({ contextWindow: Number(e.target.value) })}
              className="w-full accent-accent"
            />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-muted">Temperature</span>
              <span className="tabular-nums text-xs text-gray-300">{ollama.temperature.toFixed(2)}</span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={ollama.temperature}
              onChange={(e) => settingsStore.setOllama({ temperature: Number(e.target.value) })}
              className="w-full accent-accent"
            />
            <p className="mt-1 text-[11px] text-muted">
              Lower is stricter and more repeatable (good for review and refactors). Higher is more creative.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Tab 3 — Workspace & Git
// ---------------------------------------------------------------------------
function WorkspaceTab() {
  const { workspace } = useSettings();
  const set = (patch: Parameters<typeof settingsStore.setWorkspace>[0]) => settingsStore.setWorkspace(patch);

  return (
    <>
      <Section title="Worktrees" desc="How the orchestrator isolates and cleans up work.">
        <div className="space-y-3">
          <ToggleRow
            label="Orchestrator creates worktrees"
            desc="Each task runs in its own git worktree (isolated/parallel) instead of the project’s own agent."
            checked={workspace.orchestratorWorktrees}
            onChange={(v) => set({ orchestratorWorktrees: v })}
          />
          <ToggleRow
            label="Auto-copy .env* into new worktrees"
            desc="Copies .env / .env.local etc. (untracked secrets) so the app runs inside the worktree."
            checked={workspace.copyEnv}
            onChange={(v) => set({ copyEnv: v })}
          />
          <ToggleRow
            label="Copy dependencies into new worktrees"
            desc="Copies the base repo's installed deps (node_modules, vendor, …) so the worktree's dev server / tests run without a reinstall. A git worktree never inherits these."
            checked={workspace.copyDeps}
            onChange={(v) => set({ copyDeps: v })}
          />
          <ToggleRow
            label="Never stop a server OctoShell didn't start"
            desc="If the project's port is already held by a process OctoShell doesn't manage (your own dev server, a worktree's twin), start on the next free port and say so in the log. Off: the newest start wins and the other process is stopped."
            checked={workspace.keepForeignServers}
            onChange={(v) => set({ keepForeignServers: v })}
          />
          {platform().os === "macos" && (
            <ToggleRow
              label="Keep agents out of macOS protected folders"
              desc="macOS treats OctoShell as responsible for every shell and agent it runs, so an agent that reads another app's data, Mail, Music or Pictures makes the system show a permission prompt with OctoShell's name on it, one per folder. On: agents are told those folders are off limits. Off: they may read anything and you answer the prompts. Your projects in Desktop, Documents and Downloads are never restricted."
              checked={workspace.guardProtectedFolders}
              onChange={(v) => set({ guardProtectedFolders: v })}
            />
          )}
          <Field label="Where to put new worktrees">
            <input
              value={workspace.worktreeRoot}
              onChange={(e) => set({ worktreeRoot: e.target.value })}
              spellCheck={false}
              placeholder=".octoshell/worktrees"
              className="w-full rounded-sm border border-edge bg-well px-2 py-1 font-mono text-xs text-gray-100 outline-hidden focus:border-accent"
            />
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              Relative to the repository root. <code>{"{repo}"}</code> stands for the repo's folder
              name, so <code>../{"{repo}"}--wt</code> keeps worktrees out of the working tree
              entirely, in a sibling folder. Leave empty for the default,{" "}
              <code>.octoshell/worktrees</code>. Existing worktrees stay where they are.
            </p>
          </Field>
          <Field label="Run in every new worktree">
            <input
              value={workspace.postWorktreeCommand}
              onChange={(e) => set({ postWorktreeCommand: e.target.value })}
              spellCheck={false}
              placeholder="(nothing)"
              className="w-full rounded-sm border border-edge bg-well px-2 py-1 font-mono text-xs text-gray-100 outline-hidden focus:border-accent"
            />
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              Runs once in a freshly-created worktree, after the .env and dependency copies, and
              when a worktree made outside OctoShell is opened from the sidebar.{" "}
              <code>{"{path}"}</code> stands for the worktree's folder. If it fails, the worktree is
              still created and the error goes to the console.
            </p>
          </Field>
          <TrackedPortsField ports={workspace.trackedPorts} onChange={(v) => set({ trackedPorts: v })} />
          <Field label="Auto-clean: when a task's worktree closes">
            <Select
              value={workspace.autoClean}
              onChange={(v) => set({ autoClean: v as AutoCleanMode })}
              options={[
                { label: "Never (manual)", value: "off" },
                { label: "After review approve", value: "onApprove" },
                { label: "After PR merge/close", value: "onMerge" },
              ]}
            />
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              A worktree you close but keep on disk loses the framework caches git ignores (.next,
              .nuxt, .svelte-kit, .turbo, .vite, .parcel-cache, .angular). The next build makes them
              again. Other build output stays.
            </p>
          </Field>
          <Field label="Base branch for new worktrees">
            <input
              value={workspace.baseBranch}
              onChange={(e) => set({ baseBranch: e.target.value })}
              placeholder="(default: main worktree HEAD, e.g. main/dev)"
              className="rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
            />
          </Field>
        </div>
      </Section>
      <Section title="Terminal" desc="Which shell the native PTY spawns.">
        <Field label="Default shell">
          <Select
            value={effectiveShell(workspace.defaultShell).id}
            onChange={(v) => set({ defaultShell: v as DefaultShell })}
            options={platform().shells.map((s) => ({
              label: s.available ? s.label : `${s.label} (not installed)`,
              value: s.id,
            }))}
          />
        </Field>
        {!effectiveShell(workspace.defaultShell).semantic && (
          <p className="mt-2 text-xs text-amber-300/80">
            <Icon name="triangle-alert" className="mr-1 inline-block align-[-0.125em] h-3.5 w-3.5" />Per-command blocks & exit codes need a shell OctoShell integrates with (
            {platform().shells.filter((s) => s.semantic).map((s) => s.label).join(", ")}). In{" "}
            {effectiveShell(workspace.defaultShell).label} the terminal works, but without semantic
            command parsing. Applies to new terminals.
          </p>
        )}
      </Section>
    </>
  );
}


// ---------------------------------------------------------------------------
// Tab 4 — Notifications
// ---------------------------------------------------------------------------
const NOTIFY_ACTIONS: { value: NotifyAction; label: string }[] = [
  { value: "none", label: "Nothing" },
  { value: "sound", label: "Sound" },
  { value: "banner", label: "Banner" },
  { value: "both", label: "Sound + banner" },
];

function NotificationsTab() {
  const { notifications } = useSettings();
  const [sysSounds, setSysSounds] = useState<SystemSound[]>([]);
  const [previewErr, setPreviewErr] = useState<string | null>(null);

  useEffect(() => {
    void systemSounds().then(setSysSounds);
  }, []);

  const soundOptions = useMemo(
    () => [
      ...BUNDLED_SOUNDS.map((s) => ({ value: s.id, label: s.label })),
      ...sysSounds.map((s) => ({ value: `system:${s.label}`, label: `System · ${s.label}` })),
      { value: "custom", label: "Custom file…" },
      { value: "none", label: "No sound" },
    ],
    [sysSounds],
  );

  const preview = async (id: NotifyEventId) => {
    const cfg = notifications.events[id];
    setPreviewErr(null);
    try {
      await playSound(cfg.sound, notifications.volume, cfg.customSoundPath);
    } catch (e) {
      setPreviewErr(String(e instanceof Error ? e.message : e));
    }
  };

  const pickCustom = async (id: NotifyEventId) => {
    const file = await open({
      title: "Pick a sound file",
      filters: [{ name: "Audio", extensions: ["wav", "aiff", "aif", "mp3", "m4a", "ogg", "flac"] }],
    });
    if (typeof file !== "string") return;
    settingsStore.setNotifyEvent(id, { sound: "custom", customSoundPath: file });
  };

  const groups = ["Needs you", "Progress"] as const;
  const search = useContext(SearchCtx);
  const [advanced, setAdvanced] = useState(!!search);
  const advancedShown = cardShown(search, [
    "Advanced: each event",
    "Banners for what is on screen",
    "Recaps",
    "While you were away",
    "even when on screen",
    "sound",
    ...NOTIFY_EVENTS.flatMap((e) => [e.label, e.desc]),
  ]);

  return (
    <>
      <Section
        title="Desktop notifications"
        desc="OctoShell tells you when something needs you: a question, an approval, an agent that fell over, a tab that finished while you were looking elsewhere. Each one fires once per turn per tab, and clicking the banner opens that tab."
      >
        <div className="space-y-3">
          <Field label="Notify me about">
            <Select
              value={notifications.scope}
              onChange={(v) => settingsStore.setNotifyScope(v as NotifyScope)}
              options={[
                { label: "Everything", value: "all" },
                { label: "Agents only", value: "agents" },
                { label: "Orchestrator only", value: "orchestrator" },
                { label: "Nothing", value: "off" },
              ]}
            />
          </Field>
          <p className="text-[11px] leading-relaxed text-muted">
            Agents means every dispatched agent, each one finishing and each approval it waits on. Orchestrator means
            the turn in the sidebar landing, which on a fanned-out run is one ping instead of five, and it is also what
            the dot on the taskbar icon follows.
          </p>
          <ToggleRow
            label="Mute everything"
            desc="No banners, no sounds and no phone push, whatever the scope and the rows under Advanced say. The dot on the taskbar icon still shows."
            checked={notifications.muted}
            onChange={(v) => settingsStore.setNotifications({ muted: v })}
          />
          <Field label={`Volume: ${notifications.volume}%`}>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={100}
                value={notifications.volume}
                onChange={(e) => settingsStore.setNotifications({ volume: Number(e.target.value) })}
                className="flex-1 accent-accent"
              />
              <button
                onClick={() => void playSound("bundled:notification", notifications.volume)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border border-edge px-2 py-1 text-xs text-gray-200 hover:bg-edge"
              >
                <Icon name="play" className="h-3.5 w-3.5" /> Test
              </button>
            </div>
          </Field>
        </div>
        {previewErr && <p className="mt-2 text-xs text-red-300">{previewErr}</p>}
      </Section>

      {advancedShown && (
        <section data-card className="overflow-hidden rounded-xl border border-edge bg-card">
          <button
            onClick={() => setAdvanced((o) => !o)}
            aria-expanded={advanced}
            className="flex w-full items-center justify-between px-4 py-2.5 text-left transition-colors hover:bg-edge/30"
          >
            <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-100">
              <span className="h-3.5 w-0.5 rounded-full bg-accent/70" />
              Advanced: each event
            </h2>
            <Icon name="chevron-down" className={`h-4 w-4 text-muted transition-transform ${advanced ? "rotate-180" : ""}`} />
          </button>
          {advanced && (
            <div className="space-y-5 border-t border-edge/60 p-4">
              <ToggleRow
                label="Banners for what is on screen"
                desc="Applies to rows with 'Even when on screen' on. Off: while you are looking at the tab an event is about, it only plays its sound."
                checked={notifications.bannerWhenFocused}
                onChange={(v) => settingsStore.setNotifications({ bannerWhenFocused: v })}
              />
              <ToggleRow
                label="Recaps"
                desc="Come back after 15 minutes away and a 'While you were away' card lists, per tab, the turns that finished, what waits on you, what failed and how long it worked. Each tab that did real work adds a one line recap. A turn that ran over 5 minutes gets a recap under it too. Each recap is one small model call."
                checked={notifications.recaps}
                onChange={(v) => settingsStore.setNotifications({ recaps: v })}
              />
              {groups.map((group) => (
                <div key={group}>
                  <h3 className="text-[11px] uppercase tracking-wider text-muted">
                    {group === "Needs you" ? "Events that need you" : "Progress events"}
                  </h3>
                  <p className="mt-0.5 mb-2 text-[11px] leading-relaxed text-muted">
                    {group === "Needs you"
                      ? "Nothing moves until you act on these, so they get a banner and a sound by default."
                      : "Things worth knowing that block nobody. A finished turn only shows when its tab is out of sight."}
                  </p>
                  <div className="space-y-2">
                    {NOTIFY_EVENTS.filter((e) => e.group === group).map((e) => {
                      const cfg = notifications.events[e.id];
                      const silent = cfg.action === "none";
                      const done = DONE_EVENTS.includes(e.id);
                      return (
                        <div key={e.id} className="rounded-lg border border-edge bg-well/40 p-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-semibold text-gray-100">{e.label}</div>
                              <div className="mt-0.5 text-[11px] leading-relaxed text-muted">{e.desc}</div>
                            </div>
                            <div className="w-40 shrink-0">
                              <Select
                                value={cfg.action}
                                onChange={(v) => settingsStore.setNotifyEvent(e.id, { action: v as NotifyAction })}
                                options={NOTIFY_ACTIONS}
                              />
                            </div>
                          </div>
                          {!silent && (
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                              <div className="w-52 shrink-0">
                                <Select
                                  value={cfg.sound}
                                  onChange={(v) => {
                                    if (v === "custom") void pickCustom(e.id);
                                    else settingsStore.setNotifyEvent(e.id, { sound: v });
                                  }}
                                  options={soundOptions}
                                />
                              </div>
                              {cfg.sound === "custom" && (
                                <button
                                  onClick={() => void pickCustom(e.id)}
                                  title={cfg.customSoundPath || "No file chosen"}
                                  className="max-w-[220px] cursor-pointer truncate rounded-sm border border-edge px-2 py-1 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
                                >
                                  {cfg.customSoundPath ? cfg.customSoundPath.split(/[\\/]/).pop() : "Choose a file…"}
                                </button>
                              )}
                              <button
                                onClick={() => void preview(e.id)}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm border border-edge px-2 py-1 text-[11px] text-gray-200 hover:bg-edge"
                              >
                                <Icon name="play" className="h-3 w-3" /> Preview
                              </button>
                              {!done && (
                                <span className="ml-auto flex items-center gap-2 text-[11px] text-muted">
                                  Even when on screen
                                  <Toggle
                                    checked={!!cfg.whenFocused}
                                    onChange={(v) => settingsStore.setNotifyEvent(e.id, { whenFocused: v })}
                                    ariaLabel={`${e.label}: even when on screen`}
                                  />
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <Section
        title="Other notifiers"
        desc="A Claude Code hook that banners on its own (the Claude Notifications VS Code extension, say) would double up on everything above: OctoShell's agents run with your own config dir, hooks included. Every CLI OctoShell starts therefore carries CLAUDE_NOTIFICATIONS_SKIP=1 and OCTOSHELL_AGENT=1, which such a hook can watch for. Claude Notifications 3.8.0 and later do. Terminals you type in yourself are untouched: those sessions are yours, and OctoShell says nothing about them."
      >
        <p className="text-[11px] leading-relaxed text-muted">Nothing to configure here. This is how it already behaves.</p>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab 3 — Appearance
// ---------------------------------------------------------------------------
function AppearanceTab() {
  const { appearance, sttEngine, dictationLanguage } = useSettings();
  const set = (patch: Parameters<typeof settingsStore.setAppearance>[0]) => settingsStore.setAppearance(patch);
  // Probed once per visit to this tab: a font installed while the app is open
  // is rare, and probing on every render would run the check two dozen times a
  // keystroke.
  const fonts = useMemo(() => availableFonts(appearance.fontFamily), [appearance.fontFamily]);

  return (
    <>
      <Section
        title="Theme"
        desc="Six palettes, three dark and three light. Each one sets the window, the code blocks and the terminal together, and the label says which kind it is."
      >
        <Field label="Colour theme">
          <Select
            value={appearance.theme}
            onChange={(v) => set({ theme: v })}
            options={THEMES.map((t) => ({ label: t.label, value: t.id }))}
          />
        </Field>
      </Section>

      <Section title="Typography" desc="The font for the whole interface, terminal and feed included, and the size everything else scales from. Only fonts this machine has are listed.">
        <div className="flex flex-col gap-4">
          <Field label="Font">
            <Select
              value={appearance.fontFamily}
              onChange={(v) => set({ fontFamily: v })}
              options={fonts}
            />
          </Field>
          <Field label={`Interface size: ${appearance.fontSize}px`}>
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={FONT_SIZE_MIN}
                max={FONT_SIZE_MAX}
                step={1}
                value={appearance.fontSize}
                onChange={(e) => set({ fontSize: Number(e.target.value) })}
                className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-well accent-accent"
              />
              <button
                type="button"
                onClick={() => set({ fontSize: FONT_SIZE_DEFAULT })}
                className="rounded-lg border border-edge px-2 py-1 text-xs text-muted transition-colors hover:border-accent/40 hover:text-gray-100"
              >
                Reset
              </button>
            </div>
          </Field>
          <p className="text-xs leading-relaxed text-muted">
            Every size and gap in the app is relative to this one number, so it scales the whole interface rather
            than only the text. It applies as you drag.
          </p>
        </div>
      </Section>

      <Section
        title="Layout"
        desc="Which panel sits in which column. Pick a panel for a position and the others slide along, so the three are never left overlapping or missing."
      >
        <div className="flex flex-col gap-4">
          <div className="flex gap-2">
            {appearance.columns.map((id, i) => (
              <div
                key={id}
                className={`flex h-16 items-center justify-center rounded-lg border border-edge bg-well px-2 text-center text-[11px] text-muted ${
                  id === "work" ? "flex-[2]" : "flex-1"
                }`}
              >
                {COLUMN_LABELS.find((c) => c.id === id)?.label}
                <span className="sr-only">{` in position ${i + 1}`}</span>
              </div>
            ))}
          </div>
          {POSITIONS.map((label, i) => (
            <Field key={label} label={label}>
              <Select
                value={appearance.columns[i]}
                onChange={(v) => settingsStore.moveColumn(v as ColumnId, i)}
                options={COLUMN_LABELS.map((c) => ({ label: c.label, value: c.id }))}
              />
            </Field>
          ))}
        </div>
      </Section>

      <Section title="PCB trace animation" desc="How fast the circuit-board traces flow while agents are working.">
        <Field label="Speed">
          <Select
            value={appearance.traceSpeed}
            onChange={(v) => set({ traceSpeed: v as TraceSpeed })}
            options={[
              { label: "Fast", value: "fast" },
              { label: "Normal", value: "normal" },
              { label: "Stealth (slow)", value: "stealth" },
              { label: "Static (none)", value: "static" },
            ]}
          />
        </Field>
      </Section>

      <Section title="Status row" desc="The line under each tab's input, and a short one in the orchestrator header.">
        <ToggleRow
          label="Readouts"
          desc="How full the context is, the plan's limits (5-hour and weekly, whichever the plan has), and how loaded the machine is. Click context or limits for details. The tab's controls (mode, model, effort, account, approval) stay either way."
          checked={appearance.statusRow}
          onChange={(v) => set({ statusRow: v })}
        />
      </Section>

      <Section
        title="Speech-to-text (dictation)"
        desc={<>The <Icon name="mic" className="inline-block align-[-0.125em] h-3.5 w-3.5" /> button in the input and in QA notes.</>}
        more="“Web” is the webview’s own speech service: free, with text appearing as you speak and nothing to install, but the audio goes to the browser vendor’s service. Whisper runs on this machine instead: nothing leaves it and no connection is needed, at the cost of a one-off model download and a wait after you stop talking."
      >
        <Field label="Engine">
          <Select
            value={sttEngine}
            onChange={(v) => settingsStore.setSttEngine(v as SttEngine)}
            options={[
              { label: "Web (free)", value: "web" },
              { label: "Whisper (on this machine)", value: "whisper" },
            ]}
          />
        </Field>
        <Field label="Language">
          <Select
            value={dictationLanguage}
            onChange={(v) => settingsStore.setDictationLanguage(v)}
            options={[
              { label: "Same as this computer", value: "auto" },
              { label: "English", value: "en" },
              { label: "Greek (Ελληνικά)", value: "el" },
              { label: "German (Deutsch)", value: "de" },
              { label: "French (Français)", value: "fr" },
              { label: "Spanish (Español)", value: "es" },
              { label: "Italian (Italiano)", value: "it" },
            ]}
          />
          {sttEngine === "whisper" ? (
            <p className="mt-1 text-[11px] leading-snug text-muted">
              Whisper works out the spoken language from the recording itself, so this choice only
              applies when the engine is Web.
            </p>
          ) : (
            <p className="mt-1 text-[11px] leading-snug text-muted">
              What you intend to speak, which is not always what the computer is set to: running an
              English Windows is no reason to dictate in English. The recogniser is told this language
              outright rather than left to guess, and guessing wrong returns the right sounds spelled
              in the wrong language.
            </p>
          )}
        </Field>
        {sttEngine === "whisper" && (
          <Field label="Model">
            <WhisperPanel />
          </Field>
        )}
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab 4 — System & Database
// ---------------------------------------------------------------------------
/** Names of extra environment variables to take from the login shell.
 *
 *  A GUI-launched app gets none of the user's shell environment, so OctoShell
 *  probes the login shell at startup — but it adopts only infrastructure (PATH,
 *  Homebrew, fnm, proxies, SSH_AUTH_SOCK). Credentials are deliberately excluded,
 *  because everything adopted here is inherited by every agent and MCP server the
 *  app spawns. This is where a token one of them needs gets opted in by name. */
function EnvVarsSection() {
  const { envVars } = useSettings();
  const [text, setText] = useState(envVars.join("\n"));
  const [applied, setApplied] = useState<string[] | null>(null);

  const save = async () => {
    const names = text.split(/[\s,]+/).map((n) => n.trim()).filter(Boolean);
    settingsStore.setEnvVars(names);
    try {
      setApplied(await invoke<string[]>("adopt_env_vars", { names }));
    } catch {
      setApplied(null);
    }
  };

  const names = text.split(/[\s,]+/).map((n) => n.trim()).filter(Boolean);
  const missing = applied === null ? [] : names.filter((n) => !applied.includes(n));

  return (
    <Section
      title="Environment variables from your shell"
      desc="OctoShell takes PATH and toolchain settings (Homebrew, fnm, proxies, SSH agent) from your login shell automatically. It does not take secrets: anything adopted here is visible to every agent and MCP server it runs. Name a variable below only when something needs it, an MCP server's token for example. Names only, one per line; values stay in your shell."
    >
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
        placeholder={"SLACK_MCP_XOXC_TOKEN\nSLACK_MCP_XOXD_TOKEN"}
        className="min-h-[90px] w-full resize-y rounded-sm border border-edge bg-well px-2 py-1.5 font-mono text-xs leading-relaxed text-gray-100 outline-hidden focus:border-accent"
      />
      <div className="mt-2 flex items-center gap-2">
        <button
          onClick={() => void save()}
          className="cursor-pointer rounded-sm border border-edge px-2 py-1 text-xs text-gray-200 hover:bg-edge"
        >
          Apply
        </button>
        {applied !== null && (
          <span className="text-xs text-muted">
            {applied.length} adopted
            {missing.length > 0 && (
              <span className="text-amber-300">
                {" "}· not set in your login shell: {missing.join(", ")}
              </span>
            )}
          </span>
        )}
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted">
        Removing a name stops it being adopted from the next launch. A variable already in
        this process can't be taken back from the children it was passed to.
      </p>
    </Section>
  );
}

/**
 * Updates: the switch the prompt's "Don't ask again" flips, and a way to look
 * right now. Both live here so declining the prompt is never a decision you
 * cannot walk back — which is the only thing that makes "don't ask again" a
 * reasonable thing to offer at all.
 */
function UpdatesSection() {
  const { autoUpdateCheck } = useSettings();
  const u = useUpdate();
  const version = useAppVersion();
  const checking = u.phase === "checking";

  return (
    <Section
      title="Updates"
      desc="OctoShell checks GitHub for a new release and offers to install it. Downloads are verified against a signing key built into the app, and your projects, history and settings live outside the install folder, so an update never touches them."
    >
      <ToggleRow
        label="Check for updates on launch and once a day"
        desc="Off: OctoShell only looks when you press Check now."
        checked={autoUpdateCheck}
        onChange={(v) => settingsStore.setAutoUpdateCheck(v)}
      />

      <div className="mt-3 flex items-center gap-2">
        <button
          onClick={() => void updateStore.check(true)}
          disabled={checking}
          className="rounded-sm border border-edge px-2 py-1 text-xs hover:border-accent disabled:opacity-50"
        >
          {checking ? "Checking…" : "Check now"}
        </button>
        <span className="text-xs text-muted">
          {version && `Version ${version}`}
          {u.phase === "none" && ", up to date"}
          {u.phase === "available" && `, ${u.version} is available`}
        </span>
      </div>

      {u.phase === "error" && u.error && (
        <p className="mt-2 text-xs text-red-300">Couldn't check: {u.error}</p>
      )}
      {u.lastCheck > 0 && (
        <p className="mt-2 text-[11px] text-muted">
          Last checked {new Date(u.lastCheck).toLocaleString()}.
        </p>
      )}
    </Section>
  );
}

/** The changelog. The newest release is open, the older ones are a list you
 *  can unfold, and whichever one you are running is marked.
 *
 *  It sits next to the updater on purpose: "there is a new version" is only
 *  half a message, and the half that decides whether anyone installs it is
 *  what the new version does. */
function ChangelogSection() {
  const current = useAppVersion();
  // Open the newest entry, which is the one a reader came for. An entry the
  // reader opens is added to this set rather than replacing it, so two
  // releases can be compared side by side.
  const [open, setOpen] = useState<string[]>(() => (RELEASES[0] ? [RELEASES[0].version] : []));
  const toggle = (v: string) =>
    setOpen((o) => (o.includes(v) ? o.filter((x) => x !== v) : [...o, v]));

  if (RELEASES.length === 0) return null;

  return (
    <Section
      title="What's new"
      desc="Every release and what changed in it. This list ships inside the app, so it is the history of the version you are running and it works with no network."
    >
      <div className="flex flex-col gap-1.5">
        {RELEASES.map((r) => {
          const isOpen = open.includes(r.version);
          const running = current != null && r.version === current;
          return (
            <div key={r.version} className="overflow-hidden rounded-md border border-edge/60">
              <button
                type="button"
                onClick={() => toggle(r.version)}
                className="flex w-full items-center gap-2 bg-panel/40 px-3 py-1.5 text-left hover:bg-edge/30"
              >
                <Icon name="chevron-right" className={`h-3 w-3 transition-transform ${isOpen ? "rotate-90" : ""}`} />
                <span className="text-xs font-semibold text-gray-100">{r.version}</span>
                {r.date && <span className="text-[11px] text-muted">{r.date}</span>}
                {running && (
                  <span className="rounded-sm bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                    you are on this
                  </span>
                )}
                <span className="ml-auto text-[11px] text-muted">
                  {r.changes.length} {r.changes.length === 1 ? "change" : "changes"}
                </span>
              </button>
              {isOpen && (
                <ul className="flex flex-col gap-1.5 px-3 py-2.5">
                  {r.changes.map((c, i) => (
                    <li key={i} className="flex gap-2 text-xs leading-relaxed text-gray-300">
                      <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-accent/60" />
                      <span>{c}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function SystemTab({ onSandboxLogin, onShowOnboarding }: { onSandboxLogin: () => void; onShowOnboarding: () => void }) {
  const { system, agent } = useSettings();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<VacuumResult | null>(null);
  const [confirmVacuum, setConfirmVacuum] = useState(false);
  // What's being typed, kept as typed until the field loses focus: clamping
  // each keystroke turned "5000" into 200 at the first key.
  const [scrollDraft, setScrollDraft] = useState<string | null>(null);
  const commitScroll = () => {
    if (scrollDraft === null) return;
    const n = Number(scrollDraft);
    settingsStore.setSystem({ scrollback: Math.max(200, Math.min(50000, Number.isFinite(n) && n > 0 ? Math.round(n) : 1000)) });
    setScrollDraft(null);
  };

  const runVacuum = async () => {
    setConfirmVacuum(false);
    setBusy(true);
    setResult(null);
    try {
      setResult(await vacuumDb());
    } finally {
      setBusy(false);
    }
  };

  const fmtKB = (n: number) => `${(n / 1024).toFixed(0)} KB`;

  return (
    <>
      <Section
        title="On launch"
        desc="What OctoShell shows when it opens. Projects, history and drafts come back either way."
      >
        <div className="flex flex-wrap gap-4">
          <Field label="Open">
            <Select
              value={system.onLaunch}
              onChange={(v) => settingsStore.setSystem({ onLaunch: v as SystemSettings["onLaunch"] })}
              options={[
                { value: "resume", label: "Where I left off (default)" },
                { value: "fresh", label: "Fresh start" },
              ]}
            />
          </Field>
          <Field label="Dev servers that were running">
            <Select
              value={system.devServers}
              onChange={(v) => settingsStore.setSystem({ devServers: v as SystemSettings["devServers"] })}
              options={[
                { value: "ask", label: "Ask (default)" },
                { value: "restart", label: "Restart" },
                { value: "stop", label: "Leave stopped" },
              ]}
            />
          </Field>
        </div>
      </Section>

      <AgentsLoadSection system={system} />

      <UpdatesSection />
      <ChangelogSection />
      <EnvVarsSection />

      <Section title="Scrollback buffer" desc="How many lines of terminal output each terminal keeps in memory (bigger = more history, a bit more RAM). Applies to new terminals.">
        <div className="flex items-center gap-2">
          <input
            type="number"
            min={200}
            max={50000}
            step={500}
            value={scrollDraft ?? String(system.scrollback)}
            onChange={(e) => setScrollDraft(e.target.value)}
            onBlur={commitScroll}
            onKeyDown={(e) => e.key === "Enter" && commitScroll()}
            aria-label="Scrollback lines"
            className="w-32 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
          />
          <span className="text-sm text-muted">lines</span>
        </div>
      </Section>

      <Section
        title="Docker sandbox"
        desc="Runs agents inside a throwaway Docker container instead of on this machine, Claude agents included."
        more="The container caps CPU, memory and processes and drops capabilities. It needs Docker Desktop running; otherwise the agent fails with a clear message. It does not protect the worktree itself or stop data leaving."
      >
        <ToggleRow
          label="Sandbox agents"
          desc="While on, a Claude agent in the sandbox never asks before running commands, and it gets neither the project's extra folders nor OctoShell's MCP servers. It also uses the sandbox's own login, not your accounts."
          checked={system.sandboxAgentCommands}
          onChange={(v) => settingsStore.setSystem({ sandboxAgentCommands: v })}
        />
        {system.sandboxAgentCommands && agent.approval && (
          <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-300">
            <Icon name="triangle-alert" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Ask before running commands is on in Accounts &amp; models, but sandboxed Claude agents run every command
              without asking.
            </span>
          </p>
        )}
        <div className="mt-3 flex items-center gap-3">
          <button
            onClick={onSandboxLogin}
            className="shrink-0 rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge"
          >
            Sandbox agent login (one-time)
          </button>
          <span className="text-xs text-muted">
            Opens a login in the active project's terminal, for that project's selected agent CLI
            (Claude, Gemini or Codex, otherwise Claude). Authorize in the browser; the login is stored
            separately from your host login and covers every worktree.
          </span>
        </div>
      </Section>

      <MobileSharingSection />

      <ModsSection />

      <WorkspaceTransferSection />

      <Section
        title="First-launch health check"
        desc={`Checks that the CLIs OctoShell drives (agent CLIs, ${isWindows() ? "PowerShell 7" : "your shell"}, GitHub CLI) are on PATH. Shown once automatically on first launch.`}
      >
        <button
          onClick={onShowOnboarding}
          className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge"
        >
          Re-run health check
        </button>
      </Section>

      <Section
        title="Compact database"
        desc="Trims the long tool output agents leave in stored history, keeps the rest, and gives the space back to the disk. Closing projects frees space too, and OctoShell hands that back by itself without trimming anything."
      >
        <button
          onClick={() => setConfirmVacuum(true)}
          disabled={busy}
          className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge disabled:opacity-60"
        >
          {busy ? "Compacting…" : "Compact now"}
        </button>
        {result && (
          <p className="mt-2 text-xs text-muted">
            {result.sessions} sessions · {result.trimmed} tool-outputs compacted ·{" "}
            {fmtKB(result.before)} → <span className="text-emerald-300/90">{fmtKB(result.after)}</span>
          </p>
        )}
        {confirmVacuum && (
          <ConfirmDialog
            title="Compact the database?"
            message="Every agent tool result in stored history longer than 6,000 characters is cut to its first 6,000, and the space goes back to the disk. Messages and shorter results stay whole. The trimmed output can't be brought back."
            confirmLabel="Compact"
            onConfirm={() => void runVacuum()}
            onCancel={() => setConfirmVacuum(false)}
          />
        )}
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Tab — Project Scripts (per-project dev/test command overrides)
// ---------------------------------------------------------------------------
/** One skill on disk, as `list_skills` reports it. */
interface SkillInfo {
  name: string;
  description: string;
  /** "project" | "personal" | "plugin" */
  source: string;
  path: string;
}

const SOURCE_LABEL: Record<string, string> = {
  project: "project",
  personal: "personal",
  plugin: "plugin",
};

/**
 * What skills an agent can actually reach, and which of them you have switched
 * off — the same shape as the MCP checklist, for the same reason: the useful
 * answer to "why can't it see my skill?" is a list with its source next to it.
 *
 * The catch this page exists to expose is that project skills are read from the
 * agent's WORKING directory. A dispatched agent works in a worktree, so a skill
 * that is untracked in the main checkout is not there — which is why the project
 * picker lists worktrees separately rather than collapsing them into their repo.
 */
function SkillsTab({ projects }: { projects: SettingsProject[] }) {
  const { profiles, agent, skillsOff } = useSettings();
  const configDir = profiles.find((p) => p.id === agent.profileId)?.configDir ?? null;
  const [cwd, setCwd] = useState<string>(projects[0]?.cwd ?? "");
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setSkills(null);
    setErr(null);
    invoke<SkillInfo[]>("list_skills", { configDir, cwd: cwd || null })
      .then((s) => live && setSkills(s))
      .catch((e) => live && setErr(String(e)));
    return () => {
      live = false;
    };
  }, [configDir, cwd]);

  return (
    <div className="space-y-4">
      <Section
        title="Agent skills"
        desc="Every skill the agent can load, and where it comes from. Switching one off sends skillOverrides: off to the CLI; the skill stays installed, it just stops being offered to the model. Skills bundled inside the Claude binary are always available and are not listed here."
      >
        <div className="mb-3 space-y-1">
          <label className="text-xs text-muted">Project (supplies the .claude/skills read from its working directory)</label>
          <select
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            className="w-full rounded-sm border border-edge bg-well px-2 py-1.5 text-sm"
          >
            <option value="">None (personal and plugin skills only)</option>
            {projects.map((p) => (
              <option key={p.id} value={p.cwd}>
                {p.parentId ? `${p.name} (worktree)` : p.name} · {p.cwd}
              </option>
            ))}
          </select>
          <p className="text-[11px] text-muted">
            Reading personal and plugin skills from {configDir ? configDir : "~/.claude"}.
          </p>
        </div>

        {err && <p className="text-xs text-red-300">Couldn't read skills: {err}</p>}
        {!err && skills === null && <p className="text-xs text-muted">Looking for skills…</p>}
        {!err && skills?.length === 0 && (
          <p className="text-xs text-muted">
            No skills on disk for this combination. A skill is a folder with a SKILL.md in it, under
            .claude/skills in the project, {configDir ? configDir : "~/.claude"}/skills, or an installed plugin.
          </p>
        )}
        {skills && skills.length > 0 && (
          <div className="space-y-1">
            {skills.map((s) => {
              const enabled = !skillsOff.includes(s.name);
              return (
                <div
                  key={`${s.source}:${s.path}`}
                  title={s.path}
                  className="flex items-start gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm transition-colors hover:border-accent/40"
                >
                  <span className="min-w-0 flex-1">
                    <span className={`font-medium ${enabled ? "" : "text-muted line-through"}`}>{s.name}</span>
                    {s.description && (
                      <span className="mt-0.5 block truncate text-xs text-muted">{s.description}</span>
                    )}
                  </span>
                  <span className="mt-0.5 shrink-0 rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">
                    {SOURCE_LABEL[s.source] ?? s.source}
                  </span>
                  <span className="pt-0.5">
                    <Toggle
                      checked={enabled}
                      onChange={(v) => settingsStore.setSkillEnabled(s.name, v)}
                      ariaLabel={`Skill ${s.name}`}
                    />
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </Section>
    </div>
  );
}

function ProjectScriptsTab({ projects, focusCwd }: { projects: SettingsProject[]; focusCwd?: string }) {
  // De-dupe by cwd (a repo + its worktrees can share a path root); keep first seen.
  const seen = new Set<string>();
  const rows = projects.filter((p) => {
    const k = p.cwd.toLowerCase();
    if (!p.cwd || seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // Group each top-level repo with its worktrees nested under it, so the page
  // mirrors the sidebar's repo → worktree hierarchy instead of a flat list.
  const byId = new Map(rows.map((p) => [p.id, p]));
  const parents = rows.filter((p) => !p.parentId || !byId.has(p.parentId));
  const childrenOf = (id: string) => rows.filter((p) => p.parentId === id && byId.has(p.parentId!));

  return (
    <Section
      title="Project scripts"
      desc="Pin the exact dev-server and test commands per project. When set, OctoShell uses these instead of guessing, so QA and managed-run stop falling back to the wrong npm script. Leave a field blank to keep auto-detection. Seed test data runs only for manual testing, and a worktree without its own uses its repo's. With the Done gate on (Review & QA), Tests is the command that must pass before an agent's done counts, and a worktree without its own uses its repo's."
    >
      {rows.length === 0 ? (
        <p className="text-xs text-muted">No open projects in this chat.</p>
      ) : (
        <div className="space-y-5">
          {parents.map((repo) => {
            const worktrees = childrenOf(repo.id);
            return (
              <div key={repo.id} className="space-y-2">
                <ProjectScriptRow project={repo} focused={sameCwd(repo.cwd, focusCwd)} />
                {worktrees.length > 0 && (
                  <div className="ml-3 space-y-2 border-l border-edge/70 pl-3">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Worktrees</div>
                    {worktrees.map((wt) => (
                      <ProjectScriptRow key={wt.id} project={wt} focused={sameCwd(wt.cwd, focusCwd)} worktree />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

function sameCwd(a: string, b?: string): boolean {
  return !!b && a.toLowerCase() === b.toLowerCase();
}

/** `/a/repo/..` as `/a`, for showing a folder; the backend folds it the same way. */
function foldDots(path: string): string {
  let p = path;
  for (let prev = ""; prev !== p; ) {
    prev = p;
    p = p.replace(/[\\/][^\\/]+[\\/]\.\.(?=[\\/]|$)/, "");
  }
  return p;
}

function ProjectScriptRow({
  project,
  focused,
  worktree = false,
}: {
  project: SettingsProject;
  focused: boolean;
  worktree?: boolean;
}) {
  const scripts = useProjectScripts(project.cwd);
  const globalSteps = useSettings().progressSteps;
  const configured = !!(
    scripts.dev ||
    scripts.test ||
    scripts.seed ||
    scripts.strictMcp ||
    scripts.progressSteps ||
    scripts.addDirs?.length
  );
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focused]);
  // A worktree with no list of its own uses its repo's: show that one, so the
  // empty field says what its agents actually get.
  const [inheritedDirs, setInheritedDirs] = useState<string[]>([]);
  const ownDirs = scripts.addDirs?.length ?? 0;
  useEffect(() => {
    if (!worktree || ownDirs) return setInheritedDirs([]);
    let live = true;
    addDirsFor(project.cwd).then((d) => live && setInheritedDirs(d), () => {});
    return () => {
      live = false;
    };
  }, [worktree, ownDirs, project.cwd]);
  return (
    <div
      ref={ref}
      className={`rounded-lg border px-3.5 py-3 transition-colors ${
        focused
          ? "border-accent/70 bg-accent/[0.07] ring-1 ring-accent/40"
          : worktree
            ? "border-edge/70 bg-well/30"
            : "border-edge bg-card"
      }`}
    >
      <div className="mb-2.5 flex items-center gap-2">
        {worktree ? <Icon name="worktree" brand className="h-4 w-4" /> : <Icon name="folder" className="h-4 w-4 text-muted" />}
        <span className="text-sm font-semibold text-gray-100">{project.name}</span>
        {configured && (
          <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-300">
            custom
          </span>
        )}
        <span className="ml-auto truncate text-[11px] text-muted" title={project.cwd}>{project.cwd}</span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] uppercase tracking-wider text-muted">Dev server</span>
          <input
            defaultValue={scripts.dev ?? ""}
            onChange={(e) => projectConfigStore.set(project.cwd, "dev", e.target.value)}
            aria-label={`Dev server for ${project.name}`}
            placeholder="e.g. npm run dev · npm start"
            className="w-full rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/80"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] uppercase tracking-wider text-muted">Tests</span>
          <input
            defaultValue={scripts.test ?? ""}
            onChange={(e) => projectConfigStore.set(project.cwd, "test", e.target.value)}
            aria-label={`Tests for ${project.name}`}
            placeholder="e.g. npm test"
            className="w-full rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/80"
          />
        </label>
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="text-[11px] uppercase tracking-wider text-muted">Seed test data</span>
          <input
            defaultValue={scripts.seed ?? ""}
            onChange={(e) => projectConfigStore.set(project.cwd, "seed", e.target.value)}
            aria-label={`Seed test data for ${project.name}`}
            placeholder="e.g. npm run seed. Runs in the testing worktree after the PRs are merged."
            className="w-full rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/80"
          />
        </label>
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="text-[11px] uppercase tracking-wider text-muted">Also give agents access to</span>
          <textarea
            defaultValue={(scripts.addDirs ?? []).join("\n")}
            onChange={(e) => projectConfigStore.setAddDirs(project.cwd, e.target.value)}
            aria-label={`Extra folders for ${project.name}`}
            rows={2}
            placeholder={
              inheritedDirs.length
                ? `From its repo: ${inheritedDirs.map(foldDots).join(", ")}`
                : "One folder per line, e.g. ~/Projects/acme"
            }
            className="w-full resize-y rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/50"
          />
          <span className="text-xs text-muted">
            Claude agents here can work in these folders as in their own and use their skills. A worktree without its own uses its repo’s.
          </span>
        </label>
      </div>
      <div className="mt-3">
        <ToggleRow
          label="Load only the MCP servers this project lists"
          desc="Claude agents in this folder get the servers in its .mcp.json and the ones added for this folder, plus OctoShell’s own. Your user-wide and plugin servers don’t load. Applies from the next message."
          checked={!!scripts.strictMcp}
          onChange={(v) => projectConfigStore.setStrictMcp(project.cwd, v)}
        />
      </div>
      <div className="mt-3 space-y-1">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] uppercase tracking-wider text-muted">Progress steps</span>
          <Select
            ariaLabel={`Progress steps for ${project.name}`}
            value={scripts.progressSteps ?? ""}
            onChange={(v) => projectConfigStore.setProgressSteps(project.cwd, v ? (v as ProgressSteps) : null)}
            options={[
              {
                label: `Same as Settings (${PROGRESS_OPTIONS.find((o) => o.value === globalSteps)?.label})`,
                value: "",
              },
              ...PROGRESS_OPTIONS,
            ]}
          />
        </label>
        <p className="text-xs text-muted">
          {scripts.progressSteps
            ? `${PROGRESS_DESC[scripts.progressSteps]} Only in this folder. Applies from the next message.`
            : "Follows Settings, Accounts & models, Agents. Pick one here to give this folder its own."}
        </p>
      </div>
    </div>
  );
}

/** Editable list of ports the Ports panel always shows (the "basic ports we use"),
 *  as chips plus an add field. */
function TrackedPortsField({ ports, onChange }: { ports: number[]; onChange: (v: number[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const n = parseInt(draft.trim(), 10);
    if (n > 0 && n < 65536 && !ports.includes(n)) onChange([...ports, n]);
    setDraft("");
  };
  return (
    <div className="rounded-lg border border-edge bg-card px-3 py-2.5">
      <div className="text-sm font-medium text-gray-100">Tracked ports</div>
      <p className="mb-2 mt-0.5 text-xs text-muted">
        Always shown in the sidebar’s Ports panel (even when free), on top of whatever is actually listening.
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {ports.map((p) => (
          <span key={p} className="flex items-center gap-1 rounded-sm border border-edge bg-well/50 px-1.5 py-0.5 font-mono text-xs text-gray-200">
            :{p}
            <button onClick={() => onChange(ports.filter((x) => x !== p))} title="Remove" className="text-muted hover:text-red-300">
              <Icon name="x" className="h-3.5 w-3.5" />
            </button>
          </span>
        ))}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ""))}
          onKeyDown={(e) => { if (e.key === "Enter") add(); }}
          onBlur={add}
          placeholder="add port…"
          className="w-24 rounded-sm bg-ink px-2 py-0.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/80"
        />
      </div>
    </div>
  );
}

/** Workspace memory: what it costs and what it currently holds.
 *
 *  The numbers are shown rather than hidden because the whole reason this is a
 *  setting is that resident RAM matters to some users — a toggle without a
 *  figure asks them to trust an unknown cost. */
/** Move the project list + session ids between the dev build and the installed
 *  app. They already share one SQLite file (same app identifier), but NOT
 *  localStorage — WebView2 scopes that per origin, and the two builds serve from
 *  different ones. Since the session ids live there, a fresh install shows an
 *  empty workspace while every chat sits unreachable in the shared database. */
function WorkspaceTransferSection() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void peekWorkspace().then(setSnap);
  }, []);

  const doExport = async () => {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const s = await exportWorkspace();
      setSnap(s);
      setMsg(`Saved ${s.keys} settings to the shared database. Now open the other build and press Import.`);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const doImport = async () => {
    if (!confirm("Replace this build's projects and settings with the saved snapshot? Your current ones are overwritten.")) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const n = await importWorkspace();
      setMsg(`Imported ${n} settings. Reloading…`);
      // Every store reads localStorage at module load, so a reload is the only
      // way the new state actually takes effect.
      setTimeout(() => location.reload(), 800);
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  };

  return (
    <Section
      title="Transfer workspace between builds"
      desc="Your chat history and memory already live in one shared database, but the project list and its session ids do not, so a fresh install starts empty. Export here, then Import in the other build to bring everything across."
    >
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={() => void doExport()} disabled={busy} className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge disabled:opacity-60">
          Export from this build
        </button>
        <button onClick={() => void doImport()} disabled={busy || !snap} className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge disabled:opacity-40">
          Import into this build
        </button>
        <span className="text-xs text-muted">
          {snap
            ? `Snapshot: ${snap.keys} settings from ${snap.origin}, ${new Date(snap.at).toLocaleString()}`
            : "No snapshot saved yet."}
        </span>
      </div>
      {msg && <p className="mt-2 text-xs text-emerald-300">{msg}</p>}
      {err && <p className="mt-2 text-xs text-red-300">{err}</p>}
    </Section>
  );
}

/** Installed mods: what's on disk, what it contributes, and what's wrong with it.
 *  Broken mods are listed WITH their errors rather than hidden — a mod that
 *  silently fails to appear is the worst outcome for someone who just installed
 *  one and is looking for it. */
function ModsSection() {
  const { mods, dir, loading, error } = useMods();
  const [, force] = useState(0);

  const ok = mods.filter((m) => m.manifest && !m.errors.length);
  const broken = mods.filter((m) => m.errors.length);

  return (
    <Section
      title="Mods"
      desc="Add agents, project types and MCP servers by dropping a folder into the mods directory. A mod is data only: nothing in it is ever executed, and it can only contribute what its manifest declares."
    >
      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => void modStore.refresh()}
          disabled={loading}
          className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge disabled:opacity-60"
        >
          {loading ? "Scanning…" : "Reload mods"}
        </button>
        <button
          onClick={() => void navigator.clipboard?.writeText(dir)}
          disabled={!dir}
          title={dir}
          className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge disabled:opacity-40"
        >
          Copy folder path
        </button>
        <span className="text-xs text-muted">
          {mods.length === 0
            ? "No mods installed."
            : `${ok.length} loaded${broken.length ? ` · ${broken.length} with errors` : ""}`}
        </span>
      </div>

      {error && <p className="mt-2 text-xs text-red-300">{error}</p>}

      {mods.length > 0 && (
        <div className="mt-3 space-y-2">
          {mods.map((m) => {
            const enabled = m.manifest ? modStore.isEnabled(m.manifest.id) : false;
            const bad = m.errors.length > 0;
            return (
              <div
                key={m.dir}
                className={`rounded-md border px-3 py-2 ${bad ? "border-red-500/40 bg-red-500/[0.06]" : "border-edge bg-card"}`}
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm text-gray-200">
                    {m.manifest?.name ?? m.dir}
                    {m.manifest && (
                      <span className="text-muted"> · v{m.manifest.version}</span>
                    )}
                    {m.manifest?.author && <span className="text-muted"> · {m.manifest.author}</span>}
                  </span>
                  {!bad && m.manifest && (
                    <Toggle
                      checked={enabled}
                      onChange={(v) => {
                        modStore.setEnabled(m.manifest!.id, v);
                        force((n) => n + 1);
                      }}
                      ariaLabel={`Mod ${m.manifest.name}`}
                    />
                  )}
                </div>

                {m.manifest?.description && (
                  <p className="mt-1 text-xs text-muted">{m.manifest.description}</p>
                )}

                {/* The permission list is the whole truth: validation rejects any
                    contribution whose permission isn't declared here. */}
                {m.manifest && m.manifest.permissions.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5">
                    {m.manifest.permissions.map((p) => (
                      <li key={p} className="text-[11px] text-amber-300/90">
                        • {PERMISSION_LABELS[p]}
                      </li>
                    ))}
                  </ul>
                )}

                {bad && (
                  <ul className="mt-1 space-y-0.5">
                    {m.errors.map((e, i) => (
                      <li key={i} className="text-[11px] text-red-300">
                        <Icon name="circle-x" className="mr-1 inline-block align-[-0.125em] h-3 w-3" />{e}
                      </li>
                    ))}
                  </ul>
                )}

                <p className="mt-1 truncate font-mono text-[10px] text-muted" title={m.path}>
                  {m.dir}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

/** Start and stop the phone companion, and show the access code.
 *
 *  The code is rendered large and monospaced because its whole job is to be read
 *  off this screen and typed on another; the countdown is there because a share
 *  you forgot about is the failure mode this feature has. */
/** The tunnel address as a QR code, so the phone can just point at it.
 *  Rendered to SVG (crisp at any size, no canvas) and only re-rendered when the
 *  URL changes. */
function TunnelQr({ url }: { url: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void QRCode.toString(url, { type: "svg", margin: 1, width: 168 })
      .then((s) => live && setSvg(s))
      .catch(() => live && setSvg(null));
    return () => {
      live = false;
    };
  }, [url]);
  if (!svg) return null;
  return (
    <div
      className="mt-2 inline-block rounded-md bg-white p-2"
      // The SVG comes from the QR library over a URL we produced ourselves, not
      // from anything a user or mod supplied.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function MobileSharingSection() {
  const m = useMobile();
  const { mobile: mobileCfg } = useSettings();
  const [minutes, setMinutes] = useState(EXPIRY_CHOICES[0].minutes);

  useEffect(() => {
    // Recovers a share that survived a window reload.
    void mobileStore.refresh();
  }, []);

  return (
    <Section
      title="Phone companion"
      desc="Share this workspace with your phone: see what the agents are doing from anywhere. The server only exists while sharing is on; stopping it removes the socket, not just the permission."
    >
      <div className="mb-3 space-y-2 rounded-md border border-edge bg-card px-3 py-2">
        <Field label="Public address">
          <Select
            value={mobileCfg.mode}
            onChange={(v) => settingsStore.setMobile({ mode: v as "quick" | "named" })}
            options={[
              { label: "Quick tunnel: random address, gone when you stop", value: "quick" },
              { label: "Named tunnel: your own domain, stays put", value: "named" },
            ]}
          />
        </Field>
        {mobileCfg.mode === "named" ? (
          <div className="space-y-2">
            <Field label="Tunnel token (Cloudflare → Zero Trust → Networks → Tunnels)">
              <input
                type="password"
                autoComplete="off"
                value={mobileCfg.token}
                onChange={(e) => settingsStore.setMobile({ token: e.target.value })}
                // Saved to the OS keychain when the field loses focus, never kept here.
                onBlur={() => void settingsStore.saveTunnelToken().catch((e) => console.warn("tunnel token not saved", e))}
                placeholder={mobileCfg.tokenSaved ? "Saved in the keychain. Paste a new one to replace it." : "eyJhIjoi…"}
                className="w-full rounded-sm border border-edge bg-well px-2 py-1.5 text-sm"
              />
            </Field>
            {mobileCfg.tokenSaved && (
              <button
                type="button"
                onClick={() => void settingsStore.forgetTunnelToken()}
                className="w-fit text-xs text-muted transition-colors hover:text-red-300"
              >
                Remove saved token
              </button>
            )}
            <Field label="Public hostname you routed to it">
              <input
                value={mobileCfg.hostname}
                onChange={(e) => settingsStore.setMobile({ hostname: e.target.value })}
                placeholder="mobile.example.com"
                className="w-full rounded-sm border border-edge bg-well px-2 py-1.5 text-sm"
              />
            </Field>
            <Field label="Local port (must match the tunnel's public-hostname service)">
              <input
                type="number"
                value={mobileCfg.port}
                onChange={(e) => settingsStore.setMobile({ port: Number(e.target.value) || defaultPhonePort() })}
                className="w-32 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm"
              />
            </Field>
            {/* This is the trade the mode makes, and it should be impossible to
                miss: a permanent address is findable, where a quick tunnel's is
                random and gone in an hour. */}
            <p className="text-xs text-amber-300">
              A permanent address can be found by anyone, and it points at a machine where agents
              may run without asking. Put <strong>Cloudflare Access</strong> in front of this
              hostname (free, Zero Trust → Access → Applications) so a request never reaches this
              machine without a verified identity. The access code then becomes a second factor
              rather than the only one.
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted">
            Needs nothing configured. The address is random and stops existing when you stop
            sharing, which is a security property, not a shortcoming. It also changes every time,
            so an app saved to your phone's home screen won't keep working; use a named tunnel for
            that.
          </p>
        )}
      </div>

      <div className="mb-3">
        <ToggleRow
          label="Let the phone send tasks to agents"
          desc="Without this, the phone can read and answer approvals but never start work."
          more={<>With it, anyone holding the access code can make an agent run code on this machine. Tasks that arrive this way are marked <Icon name="smartphone" className="inline-block align-[-0.125em] h-3.5 w-3.5" /> in the feed so they are never mistaken for something you typed here.</>}
          checked={mobileCfg.allowDispatch}
          onChange={(v) => settingsStore.setMobile({ allowDispatch: v })}
        />
      </div>

      <div className="mb-3">
        <ToggleRow
          label="Also allow phones on this WiFi"
          desc="Listens on the local network as well, so a phone on the same WiFi can connect with no tunnel and nothing in between, which also means Cloudflare never sees your agents' output. It does widen access from this machine to everyone on the network, and it is plain HTTP, so the app can't be installed to a home screen over it."
          checked={mobileCfg.lan}
          onChange={(v) => settingsStore.setMobile({ lan: v })}
        />
      </div>

      {!m.sharing ? (
        <div className="flex flex-wrap items-center gap-3">
          <Select
            value={String(minutes)}
            onChange={(v) => setMinutes(Number(v))}
            options={EXPIRY_CHOICES.map((c) => ({ label: c.label, value: String(c.minutes) }))}
          />
          <button
            onClick={() => void mobileStore.start(minutes)}
            disabled={m.busy}
            className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium disabled:opacity-60"
          >
            {m.busy ? "Starting…" : "Start sharing"}
          </button>
          <span className="text-xs text-muted">
            Nothing is reachable until you start, and it stops by itself when the time is up.
          </span>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-4 rounded-md border border-accent/40 bg-accent/[0.06] px-3 py-3">
            <div>
              <p className="text-[10px] uppercase tracking-widest text-muted">Access code</p>
              <p className="select-all font-mono text-3xl font-semibold tracking-[0.2em] text-gray-100">
                {m.code}
              </p>
            </div>
            <div className="ml-auto text-right">
              <p className="text-[10px] uppercase tracking-widest text-muted">Stops in</p>
              <p className="font-mono text-xl text-gray-200">
                {m.secondsLeft === null ? "…" : fmtCountdown(m.secondsLeft)}
              </p>
            </div>
          </div>

          {m.locked && (
            <p className="text-xs text-amber-300">
              Too many wrong codes, so the door is shut for a while. Stop and start again to reset it
              with a fresh code.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={() => void mobileStore.stop()}
              disabled={m.busy}
              className="rounded-sm border border-red-500/50 px-3 py-1.5 text-sm text-red-300 hover:bg-red-500/10 disabled:opacity-60"
            >
              Stop sharing
            </button>
            <span className="font-mono text-xs text-muted">http://127.0.0.1:{m.port}</span>
          </div>

          {m.lan && (
            <div className="rounded-md border border-edge bg-card px-3 py-2">
              <p className="text-[10px] uppercase tracking-widest text-muted">On this WiFi</p>
              {m.lanAddress ? (
                <>
                  <button
                    onClick={() => void navigator.clipboard?.writeText(`http://${m.lanAddress}:${m.port}`)}
                    className="flex w-full items-center gap-1 text-left font-mono text-sm text-sky-300 hover:text-sky-200"
                    title="Copy"
                  >
                    <span className="truncate">http://{m.lanAddress}:{m.port}</span> <Icon name="copy" className="h-4 w-4" />
                  </button>
                  <TunnelQr url={`http://${m.lanAddress}:${m.port}`} />
                  <p className="mt-1 text-xs text-muted">
                    Nothing in between, so no one outside your network sees this. {isWindows() ? "Windows" : "Your firewall"} may ask
                    to allow OctoShell on private networks the first time. Say yes, or the phone
                    just times out.
                  </p>
                </>
              ) : (
                <p className="text-xs text-muted">No local network address found.</p>
              )}
            </div>
          )}

          <div className="rounded-md border border-edge bg-card px-3 py-2">
            {m.tunnelUrl ? (
              <div className="space-y-1.5">
                <p className="text-[10px] uppercase tracking-widest text-muted">Open this on your phone</p>
                <button
                  onClick={() => void navigator.clipboard?.writeText(m.tunnelUrl!)}
                  className="flex w-full items-center gap-1 text-left font-mono text-sm text-sky-300 hover:text-sky-200"
                  title="Copy"
                >
                  <span className="truncate">{m.tunnelUrl}</span> <Icon name="copy" className="h-4 w-4" />
                </button>
                {/* The point of the QR: this address is a random string of words
                    that nobody wants to retype on a phone keyboard. */}
                <TunnelQr url={m.tunnelUrl} />
                {m.tunnelConnections !== null && m.tunnelConnections < m.tunnelHealthyConnections && (
                  <p className="rounded-sm border border-amber-400/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-300">
                    Connected to only <strong>{m.tunnelConnections} of {m.tunnelHealthyConnections}</strong>{" "}
                    Cloudflare locations. The address may work from this computer and fail from your
                    phone, because a request arriving somewhere the tunnel isn't connected has
                    nowhere to go. Stop and start the public address to try for a full set.
                  </p>
                )}
                {m.tunnelUrlIsNew && (
                  <p className="rounded-sm border border-amber-400/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-300">
                    This address is <strong>new</strong>. Anything pointing at the previous one (a
                    saved link, your phone's history, an installed app) will say the site can't be
                    reached. Scan the code again, or use a named tunnel to stop the address moving.
                  </p>
                )}
                <p className="text-xs text-muted">
                  Anyone with this address reaches the code screen. The code, and the lockout
                  behind it, are what protect the machine. It closes when you stop sharing.
                </p>
                <button
                  onClick={() => void mobileStore.stopTunnel()}
                  className="rounded-sm border border-edge px-2 py-1 text-xs text-muted hover:bg-edge"
                >
                  Close the public address
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  onClick={() => void mobileStore.startTunnel()}
                  disabled={m.tunnelBusy}
                  className="rounded-sm border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge disabled:opacity-60"
                >
                  {m.tunnelBusy ? "Opening…" : "Open a public address"}
                </button>
                <span className="text-xs text-muted">
                  {mobileCfg.mode === "named"
                    ? `Runs your named tunnel and serves it at ${mobileCfg.hostname || "the hostname above"}.`
                    : "Runs a Cloudflare quick tunnel so your phone can reach this machine. Without it, the server is local only."}
                </span>
              </div>
            )}
            {m.tunnelError && <p className="mt-2 text-xs text-amber-300">{m.tunnelError}</p>}
          </div>
        </div>
      )}

      {m.error && <p className="mt-2 text-xs text-red-300">{m.error}</p>}
    </Section>
  );
}

/** The switch for OctoShell's own memory and what it costs. Seeing and
 *  deleting what it holds is the Memory section's job. */
function WorkspaceMemoryCard() {
  const { memory } = useSettings();
  const stats = useMemoryStats();

  const mb = (stats.bytes / (1024 * 1024)).toFixed(1);

  return (
    <Section
      title="Workspace memory"
      desc="Remembers what happened across sessions (agent reports, review verdicts, dispatched tasks) and recalls the relevant ones by meaning, not exact words. Everything runs locally; nothing is sent anywhere."
    >
      <ToggleRow
        label="Remember past work"
        desc="First use downloads a ~90 MB embedding model (once). While on, memories are indexed in RAM for instant recall; turning it off frees that memory immediately."
        checked={memory.enabled}
        onChange={(v) => settingsStore.setMemory({ enabled: v })}
      />

      {memory.enabled && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label="Keep history for">
              <Select
                value={String(memory.retentionMonths)}
                onChange={(v) => settingsStore.setMemory({ retentionMonths: Number(v) })}
                options={[
                  { label: "1 month", value: "1" },
                  { label: "3 months", value: "3" },
                  { label: "6 months", value: "6" },
                  { label: "12 months", value: "12" },
                  { label: "24 months", value: "24" },
                ]}
              />
            </Field>
            <Field label="Memories per answer">
              <Select
                value={String(memory.topK)}
                onChange={(v) => settingsStore.setMemory({ topK: Number(v) })}
                options={[3, 6, 10].map((n) => ({ label: String(n), value: String(n) }))}
              />
            </Field>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted">
            Shorter retention uses less memory, and usually gives better answers, since a
            two-year-old note about since-rewritten code misleads more than it helps.
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-edge px-3 py-2 text-xs text-muted">
            <span>
              <span className="text-gray-200">{stats.memories}</span> memories
            </span>
            <span>
              <span className="text-gray-200">{stats.indexed}</span> indexed
            </span>
            <span>
              RAM <span className="text-gray-200">{mb} MB</span>
            </span>
            {stats.pending > 0 && (
              <span className="text-amber-300/80">{stats.pending} awaiting indexing…</span>
            )}
            {stats.model && <span className="ml-auto opacity-70">{stats.model}</span>}
          </div>

          {stats.error && (
            <div className="mt-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs leading-relaxed text-red-300">
              {stats.error}
              <div className="mt-1 text-red-300/70">
                Recall falls back to keyword matching, so answers may miss anything phrased
                differently from the original note.
              </div>
            </div>
          )}

        </>
      )}
      <div className="mt-3">
        <TabLink to="memory">See and manage memories</TabLink>
      </div>
    </Section>
  );
}

export function Section({
  title,
  desc,
  more,
  children,
}: {
  title: string;
  desc: React.ReactNode;
  /** The rest of the description, behind "How this works". A string `desc`
   *  longer than about a line is split by itself; pass this when it isn't a
   *  string. */
  more?: React.ReactNode;
  children: React.ReactNode;
}) {
  const search = useContext(SearchCtx);
  if (!cardShown(search, [title, desc, more, children])) return null;
  return (
    <section data-card className="overflow-hidden rounded-xl border border-edge bg-card transition-colors hover:border-edge/80">
      <div className="border-b border-edge/60 bg-linear-to-r from-accent/[0.07] to-transparent px-4 py-2.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-100">
          <span className="h-3.5 w-0.5 rounded-full bg-accent/70" />
          {title}
        </h2>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">
          <Desc desc={desc} more={more} />
        </p>
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1" title={hint}>
      <span className="text-[11px] uppercase tracking-wider text-muted">{label}</span>
      {children}
    </label>
  );
}

export function Select({
  value,
  onChange,
  options,
  title,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { label: string; value: string }[];
  title?: string;
  /** For a select whose visible label repeats elsewhere on the page. */
  ariaLabel?: string;
}) {
  return (
    <select
      value={value}
      title={title}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value)}
      className="rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent"
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** The config folder of a chosen account, "" for the default (home) one. */
function profileDir(profiles: Profile[], id: string | null): string {
  return profiles.find((p) => p.id === id)?.configDir ?? "";
}

/** The model an account's own CLI settings pick for a session started without
 *  one, read once per account while a picker shows it. */
const cliModelRead = new Map<string, Promise<string | null>>();
function useCliModel(kind: AccountKind | null, configDir: string): string | null | undefined {
  const [model, setModel] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!kind) return setModel(undefined);
    const key = `${kind}|${configDir}`;
    let read = cliModelRead.get(key);
    if (!read) {
      read = readCliContext(kind, configDir || null).then((c) => c?.model ?? null);
      cliModelRead.set(key, read);
    }
    let live = true;
    void read.then((m) => live && setModel(m));
    return () => {
      live = false;
    };
  }, [kind, configDir]);
  return model;
}

/** Model picker mapping the null "Default" to a "" sentinel for the native select.
 *  The option list follows the provider (claude aliases, gemini models, or, for
 *  local Ollama, the user's actually installed models, fetched live). For
 *  Claude and Codex, "Default" says what it resolves to: the model the
 *  account's CLI settings pick, or that the CLI chooses for itself. */
function ModelSelect({
  value,
  onChange,
  provider = "claude",
  configDir = "",
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  provider?: AgentProvider;
  /** The account the picker's role runs on, "" for the default one. */
  configDir?: string;
}) {
  // Always call the hooks (rules-of-hooks); each only matters for some providers.
  const ollama = useOllamaModels();
  const kind = accountKindFor(provider);
  const cliModel = useCliModel(kind, configDir);
  const models = provider === "acp-ollama" ? ollamaModelOptions(ollama.models) : modelsFor(provider);
  const resolved =
    cliModel === undefined ? null : cliModel ? (modelLabelFor(models, cliModel) ?? cliModel) : "the CLI's choice";
  return (
    <Select
      value={value ?? ""}
      onChange={(v) => onChange(v || null)}
      options={models.map((m) => ({
        label: m.value === null && kind && resolved ? `Default (${resolved})` : m.label,
        value: m.value ?? "",
      }))}
    />
  );
}

/** Profile picker; "" = home default (no CLAUDE_CONFIG_DIR override), named by
 *  the folder that is. */
export function ProfileSelect({
  provider,
  profiles,
  value,
  onChange,
}: {
  provider: AgentProvider;
  profiles: Profile[];
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const home = accountKindFor(provider) === "codex" ? "~/.codex" : accountKindFor(provider) === "claude" ? "~/.claude" : "home";
  return (
    <Select
      value={value ?? ""}
      onChange={(v) => onChange(v || null)}
      options={[{ label: `Default (${home})`, value: "" }, ...profiles.map((p) => ({ label: p.name, value: p.id }))]}
    />
  );
}

/** A sliding switch toggle (track + knob), saying On or Off. */
/** A number committed on Enter or when the field loses focus, never per key. */
function NumberSetting({
  label,
  value,
  min,
  max,
  step,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Number(draft);
    if (draft.trim() !== "" && Number.isFinite(n)) onCommit(Math.min(max, Math.max(min, n)));
    setDraft(null);
  };
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={draft ?? String(value)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
      aria-label={label}
      className="w-24 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm tabular-nums text-gray-100 outline-hidden focus:border-accent"
    />
  );
}

/** Settings → System: how many agents run at once, and when new turns wait for
 *  the machine to have room (agents/agentQueue.ts). */
function AgentsLoadSection({ system }: { system: SystemSettings }) {
  const g = readGuard(system.agents);
  const set = (patch: Partial<GuardSettings>) => settingsStore.setSystem({ agents: { ...g, ...patch } });
  const t = thresholds(g);
  return (
    <Section
      title="Agents and machine load"
      desc="Before an agent starts a turn, OctoShell checks these. A turn that has to wait says why on its tab, with Start now to skip the line. Turns already running are never stopped. Cost: one quick memory and load reading when a turn asks to start, and a fresh one every 5 seconds only while a turn waits."
    >
      <div className="flex flex-wrap gap-4">
        <Field label="Agents working at once">
          <div className="flex items-center gap-2">
            <NumberSetting label="Agents working at once" value={g.cap} min={0} max={99} step={1} onCommit={(n) => set({ cap: Math.round(n) })} />
            <span className="text-xs text-muted">{g.cap === 0 ? "No limit (default)" : "at most"}</span>
          </div>
        </Field>
        <Field label="Agents starting at once">
          <div className="flex items-center gap-2">
            <NumberSetting label="Agents starting at once" value={g.burst} min={0} max={99} step={1} onCommit={(n) => set({ burst: Math.round(n) })} />
            <span className="text-xs text-muted">{g.burst === 0 ? "No limit" : g.burst === DEFAULT_GUARD.burst ? "(default)" : ""}</span>
          </div>
        </Field>
        <Field label="Machine guard">
          <Select
            value={g.guard}
            onChange={(v) => set({ guard: v as GuardSettings["guard"] })}
            options={[
              { value: "responsive", label: "Keep the machine responsive (default)" },
              { value: "custom", label: "My own limits" },
              { value: "off", label: "Off" },
            ]}
          />
        </Field>
      </div>
      {g.guard !== "off" && (
        <div className="mt-3 flex flex-wrap gap-4">
          <Field label="Wait from memory pressure">
            {g.guard === "custom" ? (
              <Select
                value={g.pressure}
                onChange={(v) => set({ pressure: v as GuardSettings["pressure"] })}
                options={[
                  { value: "warn", label: "Warning (default)" },
                  { value: "critical", label: "Critical" },
                ]}
              />
            ) : (
              <span className="text-sm text-gray-200">Warning</span>
            )}
          </Field>
          <Field label="Wait while load per core is over">
            {g.guard === "custom" ? (
              <NumberSetting label="Load per core" value={g.loadPerCore} min={0} max={16} step={0.5} onCommit={(n) => set({ loadPerCore: n })} />
            ) : (
              <span className="text-sm tabular-nums text-gray-200">{t.loadPerCore}</span>
            )}
          </Field>
          <Field label="Wait while free memory is under (%)">
            {g.guard === "custom" ? (
              <NumberSetting label="Free memory percent" value={g.minFreePct} min={0} max={90} step={1} onCommit={(n) => set({ minFreePct: n })} />
            ) : (
              <span className="text-sm tabular-nums text-gray-200">{t.minFreePct}</span>
            )}
          </Field>
          <Field label="When memory is short, put to sleep">
            <Select
              value={g.sleep}
              onChange={(v) => set({ sleep: v as GuardSettings["sleep"] })}
              options={[
                { value: "coldThenWarm", label: "Idle agents whose cache expired, then others if critical (default)" },
                { value: "cold", label: "Only idle agents whose cache expired" },
                { value: "never", label: "Nothing" },
              ]}
            />
          </Field>
        </div>
      )}
      {g.guard === "responsive" && (
        <p className="mt-2 text-[11px] leading-relaxed text-muted">
          Pick My own limits to change the three thresholds. A sleeping agent wakes on its next message with its whole
          conversation; one whose prompt cache already expired costs nothing extra to wake.
        </p>
      )}
    </Section>
  );
}

function Toggle({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  /** For a switch whose name isn't next to it as text. */
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      disabled={disabled}
      className="flex shrink-0 items-center gap-2 rounded-full text-xs disabled:cursor-not-allowed disabled:opacity-50"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
    >
      <span
        className={`relative inline-flex h-[18px] w-8 items-center rounded-full transition-colors ${
          checked ? "bg-accentfill" : "bg-edge"
        }`}
      >
        <span
          className={`absolute h-[14px] w-[14px] rounded-full bg-onaccent shadow-sm transition-transform ${
            checked ? "translate-x-[16px]" : "translate-x-[2px]"
          }`}
        />
      </span>
      <span className={`w-6 text-left ${checked ? "text-accent" : "text-muted"}`}>{checked ? "On" : "Off"}</span>
    </button>
  );
}

/** A labelled toggle row with a description. */
export function ToggleRow({
  label,
  desc,
  more,
  checked,
  onChange,
}: {
  label: string;
  desc: React.ReactNode;
  /** The rest of the description, behind "How this works" (see Section). */
  more?: React.ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div
      className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5 transition-colors ${
        checked ? "border-accent/30 bg-accent/[0.05]" : "border-edge"
      }`}
    >
      <div className="min-w-0">
        <div className="text-sm font-medium text-gray-100">{label}</div>
        <div className="mt-0.5 text-xs leading-relaxed text-muted">
          <Desc desc={desc} more={more} />
        </div>
      </div>
      <div className="pt-0.5">
        <Toggle checked={checked} onChange={onChange} ariaLabel={label} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab — Strategy Roles
// ---------------------------------------------------------------------------

/** Manage the roles a Strategy Mode participant can take. Built-in roles are
 *  locked (prompt is viewable, not editable — clone to tweak); custom roles are
 *  fully editable. A role's prompt primes the participant (who it is in the
 *  discussion) before it ever sees the user's request. */
function StrategyRolesTab() {
  const { roles } = useStrategy();
  const builtins = roles.filter((r) => r.builtin);
  const custom = roles.filter((r) => !r.builtin);

  return (
    <Section
      title="Strategy roles"
      desc="A role gives a Strategy Mode participant an identity and a short prompt that primes it (who it is in the discussion) before it reads your request."
      more="Built-in roles are locked so you always have safe defaults; clone one or add your own to customise."
    >
    <div className="space-y-4">
      <section className="space-y-2">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted">Built-in (locked)</div>
        {builtins.map((r) => (
          <RoleCard key={r.id} role={r} />
        ))}
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold uppercase tracking-wide text-muted">Your roles</div>
          <button
            onClick={() => strategyStore.addRole()}
            className="inline-flex items-center gap-1.5 rounded-sm border border-edge px-2 py-1 text-[11px] text-muted hover:bg-edge/50 hover:text-gray-200"
          >
            <Icon name="plus" className="h-3 w-3" /> Add role
          </button>
        </div>
        {custom.length === 0 && (
          <div className="rounded-lg border border-dashed border-edge px-3 py-4 text-center text-xs text-muted">
            No custom roles yet. Add one, or clone a built-in to use it as a template.
          </div>
        )}
        {custom.map((r) => (
          <RoleCard key={r.id} role={r} />
        ))}
      </section>
    </div>
    </Section>
  );
}

function RoleCard({ role }: { role: StrategyRole }) {
  const [open, setOpen] = useState(!role.builtin);
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <div className={`rounded-lg border bg-card ${role.builtin ? "border-edge" : "border-accent/30"}`}>
      <div className="flex items-center gap-2 px-3 py-2">
        {role.builtin ? (
          <>
            <Icon name="lock" className="h-3.5 w-3.5" />
            <span className="flex-1 text-sm font-medium text-gray-100">{role.name}</span>
            <button
              onClick={() => setOpen((v) => !v)}
              className="rounded-sm px-2 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
            >
              {open ? "Hide prompt" : "View prompt"}
            </button>
            <button
              onClick={() => strategyStore.cloneRole(role.id)}
              className="inline-flex items-center gap-1.5 rounded-sm border border-edge px-2 py-0.5 text-[11px] text-muted hover:bg-edge/50 hover:text-gray-200"
              title="Copy into an editable custom role"
            >
              <Icon name="copy-plus" className="h-3 w-3" /> Clone
            </button>
          </>
        ) : (
          <>
            <input
              value={role.name}
              onChange={(e) => strategyStore.updateRole(role.id, { name: e.target.value })}
              className="flex-1 rounded-sm border border-edge bg-panel px-2 py-1 text-sm font-medium text-gray-100 outline-hidden focus:border-accent"
            />
            <button
              onClick={() => setConfirmDelete(true)}
              className="rounded-sm px-1.5 py-1 text-[11px] text-muted hover:text-red-300"
              title="Delete role"
              aria-label={`Delete role ${role.name || "without a name"}`}
            >
              <Icon name="trash-2" className="h-3 w-3" />
            </button>
            {confirmDelete && (
              <ConfirmDialog
                title="Delete this role?"
                message={
                  <>
                    <span className="text-gray-200">{role.name || "This role"}</span> and its prompt are deleted.
                    Participants that use it go back to the default role.
                  </>
                }
                confirmLabel="Delete"
                danger
                onConfirm={() => {
                  setConfirmDelete(false);
                  strategyStore.deleteRole(role.id);
                }}
                onCancel={() => setConfirmDelete(false)}
              />
            )}
          </>
        )}
      </div>
      {open && (
        <div className="border-t border-edge px-3 py-2">
          {role.builtin ? (
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-gray-300">{role.prompt}</p>
          ) : (
            <textarea
              value={role.prompt}
              onChange={(e) => strategyStore.updateRole(role.id, { prompt: e.target.value })}
              rows={4}
              placeholder="Describe who this participant is and the lens they bring to the discussion…"
              className="w-full resize-y rounded-sm border border-edge bg-panel px-2 py-1.5 text-xs leading-relaxed text-gray-200 outline-hidden focus:border-accent"
            />
          )}
        </div>
      )}
    </div>
  );
}
