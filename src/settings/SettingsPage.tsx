import { Fragment, createContext, useContext, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import QRCode from "qrcode";
import { EXPIRY_CHOICES, fmtCountdown, mobileStore, useMobile } from "../mobile/mobileStore";
import { modStore, useMods } from "../mods/modStore";
import { PERMISSION_LABELS } from "../mods/modTypes";
import { exportWorkspace, importWorkspace, peekWorkspace, type Snapshot } from "../util/workspaceTransfer";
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
  type TraceSpeed,
  profilesFor,
} from "./settingsStore";
import { PROVIDERS, configDirEnvFor, supportsProfile, type AgentProvider } from "../agents/providers";
import { useOllamaModels, ollamaModelOptions, refreshOllamaModels } from "../agents/ollamaModels";
import { strategyStore, useStrategy } from "../strategy/strategyStore";
import type { StrategyRole } from "../strategy/roles";
import { vacuumDb, type VacuumResult } from "../util/db";
import { memoryStore, useMemoryStats } from "../memory/memoryStore";
import { setMcpOff, useProjectMcp } from "../projects/projectMcp";
import { projectConfigStore, resolveFolders, useProjectScripts } from "../projects/projectConfig";
import { effectiveShell, hasModKey, isWindows, modKeyLabel, platform } from "../platform/platform";
import { updateStore, useUpdate } from "../updates/updateStore";
import { RELEASES } from "../updates/changelog";
import { THEMES } from "../util/theme";
import { HooksTab } from "./HooksTab";
import { MediaAgentsTab, PromosTab } from "../recording/MediaSettings";
import { CAPTURE_HINT } from "../qa/captureShot";
import { matches } from "./search";
import { BranchIcon, CheckIcon, CloseIcon, CopyIcon, DownIcon, DownloadIcon, FolderIcon, LockedIcon, PlansIcon, PlusIcon, RightIcon, TipIcon, WarningIcon } from "../ui/icons";

/** The sections down the side, each with its categories across the top: first what is
 *  true for the whole app, then a section for each workspace. */
const SECTIONS = [
  { id: "general", label: "General", tabs: [["appearance", "Appearance"], ["notifications", "Notifications"], ["input", "Keyboard & voice"]] },
  { id: "ai", label: "AI & accounts", tabs: [["accounts", "Accounts"], ["rules", "Rules & limits"], ["skills", "Skills"], ["hooks", "Hooks"], ["local", "Local models"]] },
  { id: "system", label: "System", tabs: [["updates", "Updates"], ["phone", "Phone"], ["mods", "Mods"], ["storage", "Storage"], ["setup", "Setup"]] },
  {
    id: "coding",
    label: "Coding",
    workspace: true,
    tabs: [["agents", "Agents"], ["orchestrator", "Orchestrator"], ["checks", "Checks & QA"], ["worktrees", "Worktrees"], ["terminal", "Terminal"], ["projects", "Project scripts"], ["layout", "Layout"], ["roles", "Strategy roles"]],
  },
  { id: "media", label: "Media", workspace: true, tabs: [["promos", "Promos"], ["media-agents", "Agents"]] },
] as const;
export type TabId = (typeof SECTIONS)[number]["tabs"][number][0];
const TABS = SECTIONS.flatMap((s) => s.tabs.map(([id, label]) => ({ id: id as TabId, label, section: s.label })));

/** Tabs that read files of every project or account when they open. A search does
 *  not open them: it knows them by these words and offers the tab. */
const CLOSED_TABS: Partial<Record<TabId, string>> = {
  roles: "strategy mode roles prompt participant built-in custom",
  skills: "agent skills skill .claude/skills turn off",
  hooks: "hooks settings.json commands before after tool",
  projects: "project scripts dev server test command ports MCP servers worktree",
};

/** Close on Escape, unless something inside already used the key. */
function useEscape(close: () => void) {
  const ref = useRef(close);
  ref.current = close;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) ref.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** The search in Settings, null when there is none. `all`: the tab's own name matched. */
const Search = createContext<{ query: string; all: boolean } | null>(null);

/** Whether a card with these words shows. */
function useShown(...words: unknown[]): boolean {
  const search = useContext(Search);
  return !search || search.all || matches(search.query, words);
}

/** An open project, passed in so the Project Scripts tab can list them. */
export interface SettingsProject {
  id: string;
  name: string;
  cwd: string;
  /** Set when this project is a worktree nested under that parent project. */
  parentId?: string;
  /** The account its agent uses. */
  configDir: string | null;
}

/** What each column is called in the layout picker, and the order the picker
 *  offers them in. The ids are the stored ones (see ColumnOrder). */
const COLUMN_LABELS: { id: ColumnId; label: string }[] = [
  { id: "projects", label: "Projects" },
  { id: "work", label: "Terminal & feed" },
  { id: "orchestrator", label: "Orchestrator" },
];

const POSITIONS = ["First (left)", "Second (middle)", "Third (right)"];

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

/** Families for reading, offered for menus and messages before the ones above. */
const READING_CANDIDATES: string[] = [
  "Inter Variable",
  "Segoe UI",
  "Aptos",
  "Calibri",
  "Verdana",
  "Tahoma",
  "Arial",
  "Roboto",
  "Open Sans",
  "Noto Sans",
  "Helvetica Neue",
  "Avenir Next",
  "Atkinson Hyperlegible",
  "OpenDyslexic",
  "Georgia",
  "Cambria",
];

const BUNDLED = ["JetBrains Mono", "Inter Variable"];

/** The candidates this machine can render. Two ship with the app, so they are
 *  always offered whatever the check says. A family the user already
 *  chose stays in the list too, marked, so an unavailable saved value does not
 *  quietly turn into something else when the settings page opens. */
function availableFonts(chosen: string, candidates: string[], first: string): { label: string; value: string }[] {
  const has = (family: string) => {
    try {
      return document.fonts.check(`12px "${family}"`);
    } catch {
      return true; // no FontFaceSet: offer everything rather than nothing
    }
  };
  const out = [{ label: first, value: "" }];
  for (const family of candidates) {
    if (BUNDLED.includes(family) || has(family)) out.push({ label: family.replace(" Variable", ""), value: family });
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
  onCodexLogin,
  onShowOnboarding,
  onShowFirstSteps,
  initialTab,
  focusProjectCwd,
  projects = [],
  onApplyProfileToAll,
}: {
  onClose: () => void;
  onSandboxLogin: () => void;
  /** Sign in to an account of Codex, in the project's terminal. False while it is busy. */
  onCodexLogin: (configDir: string | null) => boolean;
  onShowOnboarding: () => void;
  onShowFirstSteps: () => void;
  initialTab?: TabId;
  focusProjectCwd?: string;
  projects?: SettingsProject[];
  /** Push the default profile onto every project that is already open. Without
   *  it the default only reaches projects created from here on, which reads as
   *  the setting not working. */
  onApplyProfileToAll?: (profileId: string | null) => void;
}) {
  const [tab, setTab] = useState<TabId>(initialTab ?? "appearance");
  const [typed, setTyped] = useState("");
  const query = useDeferredValue(typed.trim());
  const page = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const go = (t: TabId) => {
    setTyped("");
    setTab(t);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!hasModKey(e) || e.shiftKey || e.altKey || e.code !== "KeyF") return;
      e.preventDefault();
      e.stopPropagation();
      box.current?.select();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  // The keys go to this page, not to the terminal behind it.
  useEffect(() => page.current?.focus(), []);
  useEscape(() => {
    // A field you are typing in keeps its text, and the dialog on top closes first.
    const at = document.activeElement;
    if (at !== box.current && at instanceof HTMLElement && at.matches("input:not([type=checkbox], [type=range]), textarea")) at.blur();
    else if (!page.current?.querySelector("[aria-modal]")) onClose();
  });

  const body = (t: TabId) => (
    <>
      {t === "appearance" && <AppearanceTab />}
      {t === "notifications" && <NotificationsTab />}
      {t === "input" && <InputTab />}
      {t === "accounts" && <AccountsTab onCodexLogin={onCodexLogin} />}
      {t === "rules" && <RulesTab />}
      {t === "skills" && <SkillsTab projects={projects} />}
      {t === "hooks" && <HooksTab />}
      {t === "local" && <LocalLlmTab />}
      {t === "updates" && <UpdatesTab />}
      {t === "phone" && <MobileSharingSection />}
      {t === "mods" && <ModsSection />}
      {t === "storage" && <StorageTab />}
      {t === "setup" && <SetupTab onSandboxLogin={onSandboxLogin} onShowOnboarding={onShowOnboarding} onShowFirstSteps={onShowFirstSteps} />}
      {t === "agents" && <AgentsTab projects={projects} onApplyProfileToAll={onApplyProfileToAll} />}
      {t === "orchestrator" && <OrchestratorTab projects={projects} />}
      {t === "checks" && <ChecksTab />}
      {t === "worktrees" && <WorktreesTab />}
      {t === "terminal" && <TerminalTab />}
      {t === "projects" && <ProjectScriptsTab projects={projects} focusCwd={focusProjectCwd} />}
      {t === "layout" && <LayoutTab />}
      {t === "roles" && <StrategyRolesTab />}
      {t === "promos" && <PromosTab />}
      {t === "media-agents" && <MediaAgentsTab />}
    </>
  );

  const section = SECTIONS.find((s) => s.tabs.some(([id]) => id === tab))!;

  return (
    <div ref={page} tabIndex={-1} className="flex h-full flex-col bg-well text-gray-100 outline-hidden">
      <div className="flex items-center justify-between px-4 py-3">
        <h1 className="text-lg font-semibold text-gray-100">Settings</h1>
        <button
          onClick={onClose}
          className="rounded-md px-3 py-1 text-sm text-muted transition-colors hover:bg-edge hover:text-gray-200"
        >
          <CloseIcon /> Close
        </button>
      </div>

      <div className="flex flex-1 gap-2 overflow-hidden px-2 pb-2">
        {/* Vertical tab rail — its own panel. */}
        <nav className="flex w-52 shrink-0 flex-col gap-1 rounded-xl border border-edge bg-panel p-2">
          <input
            ref={box}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || !typed) return;
              e.stopPropagation();
              setTyped("");
            }}
            spellCheck={false}
            aria-label="Search settings"
            placeholder={`Search (${modKeyLabel()}+F)`}
            className="mb-1 w-full rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors placeholder:text-muted hover:border-accent/40 focus:border-accent"
          />
          {SECTIONS.map((s, i) => {
            const active = !query && s === section;
            return (
              <Fragment key={s.id}>
                {"workspace" in s && !("workspace" in SECTIONS[i - 1]) && <p className="mt-3 px-3 pb-1 text-xs text-muted">Workspaces</p>}
                <button
                  onClick={() => go(s.tabs[0][0])}
                  aria-current={active || undefined}
                  className={`rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                    active ? "bg-edge" : "text-muted hover:bg-edge/50 hover:text-gray-200"
                  }`}
                >
                  <span className={active ? "text-grad font-semibold" : undefined}>{s.label}</span>
                </button>
              </Fragment>
            );
          })}
        </nav>

        {/* Content — one panel; sections are nested cards inside it. */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-edge bg-panel">
          {!query && (
            <nav aria-label={section.label} className="flex shrink-0 flex-wrap justify-center gap-1 border-b border-edge px-4 py-2">
              {section.tabs.map(([id, label]) => (
                <button
                  key={id}
                  onClick={() => go(id)}
                  aria-current={id === tab || undefined}
                  className={`rounded-lg px-3 py-1.5 text-sm transition-colors ${
                    id === tab ? "bg-edge font-semibold text-gray-100" : "text-muted hover:bg-edge/50 hover:text-gray-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {/* A key per category, so that each opens at its top. */}
          <div key={query ? "search" : tab} className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className={`mx-auto space-y-3 ${!query && tab === "promos" ? "max-w-5xl" : "max-w-2xl"}`}>
            {!query && body(tab)}
            {query && (
              // Every card hides itself unless its words match, and a tab shows only if a card of it did.
              <>
                {TABS.map((t) => {
                  const closed = CLOSED_TABS[t.id];
                  const names = t.id === "projects" ? projects.map((p) => p.name) : [];
                  if (closed && !matches(query, t.label, closed, names)) return null;
                  return (
                    <div key={t.id} data-card={closed ? "" : undefined} className="hidden space-y-3 data-card:block has-[[data-card]]:block">
                      <button onClick={() => go(t.id)} className="px-1 text-xs font-semibold text-muted transition-colors hover:text-gray-200">
                        {closed ? `Open ${t.section}, ${t.label} →` : `${t.section}, ${t.label} →`}
                      </button>
                      {!closed && <Search.Provider value={{ query, all: matches(query, t.label) }}>{body(t.id)}</Search.Provider>}
                    </div>
                  );
                })}
                <p className="px-1 text-sm text-muted [:has([data-card])>&]:hidden">No setting matches “{query}”.</p>
              </>
            )}
          </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// General
// ---------------------------------------------------------------------------
function AppearanceTab() {
  const { appearance } = useSettings();
  const set = (patch: Parameters<typeof settingsStore.setAppearance>[0]) => settingsStore.setAppearance(patch);
  // Probed once per visit to this tab: a font installed while the app is open
  // is rare, and probing on every render would run the check two dozen times a
  // keystroke.
  const { uiFont, chatFont, fontFamily } = appearance;
  const fonts = useMemo(() => {
    const all = [...READING_CANDIDATES, ...FONT_CANDIDATES];
    return {
      ui: availableFonts(uiFont, all, "Theme default (Inter)"),
      chat: availableFonts(chatFont, all, "The same as menus"),
      code: availableFonts(fontFamily, FONT_CANDIDATES, "Theme default (JetBrains Mono)"),
    };
  }, [uiFont, chatFont, fontFamily]);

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

      <Section title="Typography" desc="A font for each kind of text, and the size everything scales from. Only fonts this machine has are listed.">
        <div className="flex flex-col gap-4">
          <Field label="Menus and settings">
            <Select value={uiFont} onChange={(v) => set({ uiFont: v })} options={fonts.ui} />
          </Field>
          <Field label="Messages, yours and the agents'">
            <Select value={chatFont} onChange={(v) => set({ chatFont: v })} options={fonts.chat} />
          </Field>
          <Field label="Terminal and code">
            <Select value={fontFamily} onChange={(v) => set({ fontFamily: v })} options={fonts.code} />
          </Field>
          <Field label={`Interface size — ${appearance.fontSize}px`}>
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
    </>
  );
}

function NotificationsTab() {
  const { appearance, notifications } = useSettings();
  const set = (patch: Parameters<typeof settingsStore.setAppearance>[0]) => settingsStore.setAppearance(patch);

  return (
    <>
      <Section
        title="Notifications"
        desc="Which side may interrupt you while the window is not in front. Agents means every dispatched agent, each one finishing and each approval it waits on. Orchestrator means the turn in the sidebar landing, which on a fanned-out run is one ping instead of five, and it is also what the dot on the taskbar icon follows."
      >
        <Field label="Notify me about">
          <Select
            value={notifications.scope}
            onChange={(v) => settingsStore.setNotifications({ scope: v as NotifyScope })}
            options={[
              { label: "Everything", value: "all" },
              { label: "Agents only", value: "agents" },
              { label: "Orchestrator only", value: "orchestrator" },
              { label: "Nothing", value: "off" },
            ]}
          />
        </Field>
        <div className="mt-3">
          <ToggleRow
            label="While you were away"
            desc="When you come back to OctoShell after 15 minutes or more in other windows, a card says what each agent finished, what failed and what waits for you. It is put together from the feeds, so it uses none of your plan."
            checked={notifications.awayCard}
            onChange={(v) => settingsStore.setNotifications({ awayCard: v })}
          />
        </div>
      </Section>

      <Section title="Sound effects" desc="Subtle retro sci-fi sounds when a task completes or an error hits.">
        <ToggleRow
          label="SFX"
          desc="A subtle beep on agent completion / error."
          checked={appearance.sfx}
          onChange={(v) => set({ sfx: v })}
        />
      </Section>
    </>
  );
}

function InputTab() {
  const { dictationLanguage } = useSettings();

  return (
    <>
      <Section title="Keyboard shortcuts" desc="Those of the window and of the message box.">
        <dl className="space-y-1.5 text-xs">
          {([
            [`${modKeyLabel()}+T`, "New project"],
            [`${modKeyLabel()}+W`, "Close the project"],
            [`${modKeyLabel()}+1 to 9`, "Go to that project"],
            [`${modKeyLabel()}+Shift+K`, "Clear the feed"],
            ["Shift+Enter", "New line in a message"],
            ["↑ and ↓", "Messages and commands you sent before. In the shell, those that start with what you typed"],
            ["Tab or →", "Take the suggested command"],
            ["Shift+Tab", "All the choices for a command"],
            ["Ctrl+C", "Stop the command that runs"],
            [`${modKeyLabel()}+F`, "Search in Settings"],
            [CAPTURE_HINT, "Take a picture for a QA report, from any window, while the QA window is open"],
          ] as const).map(([keys, what]) => (
            <div key={keys} className="flex items-baseline gap-3">
              <dt className="w-32 shrink-0 font-mono text-gray-200">{keys}</dt>
              <dd className="text-muted">{what}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section
        title="Speech-to-text (dictation)"
        desc="The microphone button in the input and in QA notes. Recognition runs through the webview’s own speech service: free, with text appearing as you speak, and nothing to install."
      >
        <Field label="Language">
          <Select
            value={dictationLanguage}
            onChange={(v) => settingsStore.setDictationLanguage(v)}
            options={[
              { label: "Same as this computer", value: "auto" },
              { label: "English", value: "en" },
              { label: "Greek — Ελληνικά", value: "el" },
              { label: "German — Deutsch", value: "de" },
              { label: "French — Français", value: "fr" },
              { label: "Spanish — Español", value: "es" },
              { label: "Italian — Italiano", value: "it" },
            ]}
          />
          <p className="mt-1 text-[11px] leading-snug text-muted">
            What you intend to speak, which is not always what the computer is set to: running an
            English Windows is no reason to dictate in English. The recogniser is told this language
            outright rather than left to guess, and guessing wrong returns the right sounds spelled
            in the wrong language.
          </p>
        </Field>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// AI & accounts
// ---------------------------------------------------------------------------
function AccountsTab({ onCodexLogin }: { onCodexLogin: (configDir: string | null) => boolean }) {
  return (
    <>
      <Section title="Claude Code Profiles" desc="Accounts (CLAUDE_CONFIG_DIR) — shared by agents and the orchestrator.">
        <Accounts provider="claude" />
      </Section>

      <Section
        title="Codex accounts"
        desc="Each one is a folder with a login of its own (CODEX_HOME). For a new account, add an empty folder and sign in to it. Default is the account of ~/.codex."
      >
        <Accounts provider="acp-codex" onSignIn={onCodexLogin} />
      </Section>
    </>
  );
}

function RulesTab() {
  const { globalRules, spendLimitUsd } = useSettings();

  return (
    <>
      <Section
        title="Global rules (system prompt)"
        desc="Rules appended to EVERY agent’s and the orchestrator’s instructions — e.g. “Write only TypeScript with strict types”."
      >
        <textarea
          value={globalRules}
          onChange={(e) => settingsStore.setGlobalRules(e.target.value)}
          placeholder={"- Follow the project's linting rules\n- Don't add dependencies without a reason"}
          className="min-h-[120px] w-full resize-y rounded-sm border border-edge bg-well px-2 py-1.5 text-sm leading-relaxed text-gray-100 outline-hidden focus:border-accent"
        />
      </Section>

      <Section
        title="Token spend limit (safety brake)"
        desc="Cost limit ($) per session. When exceeded, OctoShell stops the orchestrator + agents. Only applies with per-token billing (API key); on a subscription no cost is reported."
      >
        <div className="flex items-center gap-3">
          <Toggle
            checked={spendLimitUsd != null}
            onChange={(on) => settingsStore.setSpendLimit(on ? 5 : null)}
            label={spendLimitUsd != null ? "Enabled" : "Disabled"}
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
// System
// ---------------------------------------------------------------------------
function UpdatesTab() {
  return (
    <>
      <UpdatesSection />

      <ChangelogSection />
    </>
  );
}

function SetupTab({ onSandboxLogin, onShowOnboarding, onShowFirstSteps }: { onSandboxLogin: () => void; onShowOnboarding: () => void; onShowFirstSteps: () => void }) {
  const { system } = useSettings();

  return (
    <>
      <EnvVarsSection />

      <Section
        title="Docker sandbox for ACP agents"
        desc="When ON, ACP agents’ shell commands run inside a throwaway Docker container (host isolation: capped CPU/RAM/PIDs, dropped capabilities) instead of directly on the host. Needs Docker Desktop running; otherwise the command fails with a clear message. Does not protect the worktree itself or against exfiltration."
      >
        <ToggleRow
          label="Sandbox agent commands"
          desc="Runs the ENTIRE ACP agent inside a container (every command isolated). Off = host execution."
          checked={system.sandboxAgentCommands}
          onChange={(v) => settingsStore.setSystem({ sandboxAgentCommands: v })}
        />
        <div className="mt-3 flex items-center gap-3">
          <button
            onClick={onSandboxLogin}
            className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium"
          >
            Sandbox agent login (one-time)
          </button>
          <span className="text-xs text-muted">
            Opens a login in the active project's terminal, for that project's selected agent CLI
            (Claude/Gemini/Codex — otherwise Claude). Authorize in the browser; the login is stored
            separately from your host login and covers every worktree.
          </span>
        </div>
      </Section>

      <Section
        title="First launch"
        desc={`What a new installation shows: a check that the tools OctoShell uses are here (an agent, ${isWindows() ? "PowerShell 7" : "your shell"}, git, GitHub CLI), and then three steps to a first task.`}
      >
        <button
          onClick={onShowOnboarding}
          className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium"
        >
          Check the tools again
        </button>
        <button onClick={onShowFirstSteps} className="btn-grad ml-2 rounded-sm px-3 py-1.5 text-sm font-medium">
          Show the first steps
        </button>
      </Section>
    </>
  );
}

function StorageTab() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<VacuumResult | null>(null);

  const runVacuum = async () => {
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
        title="Compact database (Vacuum)"
        desc="Compacts stored history — trims agents’ heavy intermediate tool-output streams while keeping the essence — and reclaims database space."
      >
        <button
          onClick={() => void runVacuum()}
          disabled={busy}
          className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium disabled:opacity-60"
        >
          {busy ? "Compacting…" : "Compact now"}
        </button>
        {result && (
          <p className="mt-2 text-xs text-muted">
            {result.sessions} sessions · {result.trimmed} tool-outputs compacted ·{" "}
            {fmtKB(result.before)} → <span className="text-emerald-300/90">{fmtKB(result.after)}</span>
          </p>
        )}
      </Section>

      <WorkspaceTransferSection />
    </>
  );
}

// ---------------------------------------------------------------------------
// Coding
// ---------------------------------------------------------------------------
function AgentsTab({ projects, onApplyProfileToAll }: { projects: SettingsProject[]; onApplyProfileToAll?: (profileId: string | null) => void }) {
  const [applied, setApplied] = useState(false);
  const { profiles, agent, workspace } = useSettings();
  const set = (patch: Parameters<typeof settingsStore.setWorkspace>[0]) => settingsStore.setWorkspace(patch);

  return (
    <>
      <Section title="Agents — default" desc="What new agents start with (applies to new sessions).">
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
              onChange={(v) => settingsStore.setAgentDefaults({ model: v })}
            />
          </Field>
          <Field label="Profile">
            {supportsProfile(agent.provider) ? (
              <ProfileSelect
                profiles={profilesFor(profiles, agent.provider)}
                value={agent.profileId}
                onChange={(v) => settingsStore.setAgentDefaults({ profileId: v })}
              />
            ) : (
              <p className="px-1 pt-1.5 text-xs text-muted">No account/profile for this provider.</p>
            )}
          </Field>
        </div>
        {onApplyProfileToAll && projects.length > 0 ? (
          <div className="mt-3 flex items-center gap-3">
            <button
              onClick={() => {
                onApplyProfileToAll(agent.profileId);
                setApplied(true);
                setTimeout(() => setApplied(false), 2500);
              }}
              className="rounded-lg border border-edge px-3 py-1.5 text-xs text-gray-200 transition-colors hover:bg-edge"
            >
              Apply this profile to all open projects
            </button>
            <span className="text-xs text-muted">
              {applied
                ? "Applied to the open projects whose agent can use it."
                : "Otherwise the profile above only applies to projects opened from now on."}
            </span>
          </div>
        ) : null}
        <div className="mt-3">
          <ToggleRow
            label="Ask before running commands"
            desc="New agents ask you before each Bash, Edit and Write call. Turn it off and they run with --dangerously-skip-permissions, which is faster and means an agent can run any command in that project without asking. Each project keeps whichever setting you last gave it."
            checked={agent.approval}
            onChange={(v) => settingsStore.setAgentDefaults({ approval: v })}
          />
        </div>
      </Section>

      <Section title="Messages to a working agent" desc="What happens when you send one before its turn has ended. Codex reads one you send now without stopping.">
        <Field label={`Enter (${modKeyLabel()}+Enter does the other)`}>
          <Select
            value={workspace.whileAgentWorks}
            onChange={(v) => set({ whileAgentWorks: v as typeof workspace.whileAgentWorks })}
            options={[
              { label: "Queue it: it runs when the turn ends", value: "queue" },
              { label: "Interrupt: stop the turn and send it now", value: "interrupt" },
            ]}
          />
        </Field>
      </Section>

      <Section title="Steps of a task" desc="The plan an agent writes before it starts, and the bar above the feed that follows it.">
        <Field label="Plan the steps">
          <Select
            value={workspace.taskSteps}
            onChange={(v) => set({ taskSteps: v as typeof workspace.taskSteps })}
            options={[
              { label: "For every message", value: "always" },
              { label: "Only for bigger tasks", value: "bigger" },
              { label: "Never, and hide the bar", value: "off" },
            ]}
          />
        </Field>
        <p className="mt-2 text-xs text-muted">
          Planning takes the agent a few extra steps, so a quick question answers sooner and uses less of your plan without
          it. For Claude and ACP agents, from their next message.
        </p>
      </Section>

      <Section title="Long conversations" desc="An agent reads its whole conversation again with every step.">
        <ToggleRow
          label="Warn when a conversation gets long"
          desc="Adds a word beside the context reading at 250k, 400k and 600k tokens, whatever share of the window that is."
          checked={workspace.contextWarnings}
          onChange={(v) => set({ contextWarnings: v })}
        />
        <ToggleRow
          label="Compact a conversation you left"
          desc="Claude reads a conversation cheaply for an hour after its last step, and then pays for all of it again. This compacts a Claude agent's conversation of 200k tokens or more after 54 minutes without work. The agent goes on from a summary, so it loses details, and a conversation you never return to is compacted for nothing. It does not run with less than 20% of your plan left."
          checked={workspace.idleCompact}
          onChange={(v) => set({ idleCompact: v })}
        />
      </Section>
    </>
  );
}

function OrchestratorTab({ projects }: { projects: SettingsProject[] }) {
  const { profiles, orchestrator, orchestratorReadonly, taskChoice, workspace } = useSettings();
  const takesOver = (id: string, name: string) => (
    <label key={id} className="flex cursor-pointer items-center gap-2 py-0.5 text-sm">
      <input
        type="checkbox"
        checked={taskChoice.accounts.includes(id)}
        onChange={(e) => settingsStore.setTaskChoice({ accounts: e.target.checked ? [...taskChoice.accounts, id] : taskChoice.accounts.filter((x) => x !== id) })}
      />
      {name}
    </label>
  );
  const claudeProfiles = profilesFor(profiles, "claude");
  const codexProfiles = profilesFor(profiles, "acp-codex");

  return (
    <>
      <Section title="Orchestrator — default" desc="What the Workspace Assistant runs with.">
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
              onChange={(v) => settingsStore.setOrchestratorDefaults({ model: v })}
            />
          </Field>
          {supportsProfile(orchestrator.provider) ? (
            <Field label="Profile">
              <ProfileSelect
                profiles={profilesFor(profiles, orchestrator.provider)}
                value={orchestrator.profileId}
                onChange={(v) => settingsStore.setOrchestratorDefaults({ profileId: v })}
              />
            </Field>
          ) : (
            <Field label="Profile">
              <p className="px-1 pt-1.5 text-xs text-muted">
                No account/profile for this provider.
              </p>
            </Field>
          )}
          <div className="mt-3">
            <ToggleRow
              label="Read-only inspection"
              desc="Let the orchestrator run read-only commands (git status/log/diff, git worktree list, gh pr view, ls/cat/rg…) and read files, so it verifies reality instead of guessing. It can NEVER write code or run other commands — only dispatched agents do that."
              checked={orchestratorReadonly}
              onChange={(v) => settingsStore.setOrchestratorReadonly(v)}
            />
          </div>
        </div>
      </Section>

      <OrchestratorMcpSection cwds={projects.map((p) => p.cwd)} />

      <Section
        title="Model and account for each task"
        desc="For the tasks the orchestrator sends to Claude and Codex agents."
      >
        <ToggleRow
          label="Let the orchestrator choose"
          desc="It proposes a model and an effort for each task: a cheaper one for simple work, a stronger one for hard work. You see them on the card and can change them before you confirm. They count for that task only. When the plan is at its limit, tasks wait until it resets."
          checked={taskChoice.enabled}
          onChange={(v) => settingsStore.setTaskChoice({ enabled: v })}
        />
        {taskChoice.enabled && (
          <ToggleRow
            label="It may give tasks to Codex"
            desc="In a project whose agent is Claude, the orchestrator can have Codex do a task, and you can pick a Codex model on the card. The project goes back to Claude when the task ends, with the conversation it had, and Claude is told that Codex worked there. The task uses the plan of your Codex account."
            checked={taskChoice.codex}
            onChange={(v) => settingsStore.setTaskChoice({ codex: v })}
          />
        )}
        {taskChoice.enabled && profiles.length > 0 && (
          <div className="mt-3">
          <Field label="Accounts that may take over">
            <p className="mb-1.5 text-xs text-muted">
              When a project's account is at its limit, its tasks go on with one of these, of the same CLI. The project stays on that account, in a new conversation. Pick only accounts you may use for this work.
            </p>
            {claudeProfiles.length > 0 && [{ id: "", name: "Default login" }, ...claudeProfiles].map((p) => takesOver(p.id, p.name))}
            {codexProfiles.length > 0 && [{ id: "codex", name: "Default login" }, ...codexProfiles].map((p) => takesOver(p.id, `Codex: ${p.name}`))}
          </Field>
          </div>
        )}
      </Section>

      <Section
        title="Agents at work at once"
        desc="Each agent takes memory and processor time, more so while it builds or runs tests."
      >
        <Field label="Tasks from the orchestrator wait when this many are at work">
          <Select
            value={String(workspace.maxAgents)}
            onChange={(v) => settingsStore.setWorkspace({ maxAgents: Number(v) })}
            options={[{ label: "No limit", value: "0" }, ...[1, 2, 3, 4, 5, 6, 8, 10, 12].map((n) => ({ label: String(n), value: String(n) }))]}
          />
        </Field>
        <p className="mt-1.5 text-xs text-muted">The agents of every chat count. What you send yourself never waits.</p>
      </Section>

      <MemorySection />
    </>
  );
}

function ChecksTab() {
  const { profiles, reviewAgent } = useSettings();

  return (
    <>
      <Section
        title="Checks when a task ends"
        desc="For the tasks the orchestrator sends. It goes on with its plan once these have ended."
      >
        <ToggleRow
          label="Run the project's tests"
          desc="A task counts as done only when they pass. OctoShell finds the command (npm test, cargo test and so on), or takes the one under Project scripts. One project runs at a time, for up to 10 minutes. A task that changed no code is not tested."
          checked={reviewAgent.checkTests}
          onChange={(v) => settingsStore.setReviewAgent({ checkTests: v })}
        />
        <ToggleRow
          label="Use a review agent"
          desc="A second agent reads the new commits before QA is offered. Without a new commit, or when the tests fail, it does not run. What it finds is in the project's Review view."
          checked={reviewAgent.enabled}
          onChange={(v) => settingsStore.setReviewAgent({ enabled: v })}
        />
        {reviewAgent.enabled && (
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
                onChange={(v) => settingsStore.setReviewAgent({ model: v })}
              />
            </Field>
            {supportsProfile(reviewAgent.provider) && (
              <Field label="Profile">
                <ProfileSelect
                  profiles={profilesFor(profiles, reviewAgent.provider)}
                  value={reviewAgent.profileId}
                  onChange={(v) => settingsStore.setReviewAgent({ profileId: v })}
                />
              </Field>
            )}
          </div>
        )}
      </Section>

      <Section title="QA" desc="Claude can write commands that prove some of the steps, like a page that answers, and an agent can click through others in a browser. Neither approves a feature.">
        <ToggleRow
          label="Check a new QA by itself"
          desc="OctoShell starts the dev server and runs the commands without showing them to you first. If agents may use a browser, which is a switch in the Media workspace, one tries the rest there. Each new QA uses some of your plan. Code from a fork is never checked this way. When this is off, the QA window has a button for it, and you see the commands before they run."
          checked={reviewAgent.checkQa}
          onChange={(v) => settingsStore.setReviewAgent({ checkQa: v })}
        />
      </Section>
    </>
  );
}

function WorktreesTab() {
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
          {platform().os === "macos" && (
            <ToggleRow
              label="Keep agents out of macOS protected folders"
              desc="macOS treats OctoShell as responsible for every shell and agent it runs, so an agent that reads another app's data, Mail, Music or Pictures makes the system show a permission prompt with OctoShell's name on it — one per folder. On: agents are told those folders are off limits. Off: they may read anything and you answer the prompts. Your projects in Desktop, Documents and Downloads are never restricted."
              checked={workspace.guardProtectedFolders}
              onChange={(v) => set({ guardProtectedFolders: v })}
            />
          )}
          <TrackedPortsField ports={workspace.trackedPorts} onChange={(v) => set({ trackedPorts: v })} />
          <Field label="Auto-clean — when a worktree is deleted">
            <Select
              value={workspace.autoClean}
              onChange={(v) => set({ autoClean: v as AutoCleanMode })}
              options={[
                { label: "Never (manual)", value: "off" },
                { label: "After review approve", value: "onApprove" },
                { label: "After PR merge/close", value: "onMerge" },
              ]}
            />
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
    </>
  );
}

function TerminalTab() {
  const { workspace, system } = useSettings();
  const set = (patch: Parameters<typeof settingsStore.setWorkspace>[0]) => settingsStore.setWorkspace(patch);

  return (
    <>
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
            <WarningIcon /> Per-command blocks & exit codes need a shell OctoShell integrates with (
            {platform().shells.filter((s) => s.semantic).map((s) => s.label).join(", ")}). In{" "}
            {effectiveShell(workspace.defaultShell).label} the terminal works, but without semantic
            command parsing. Applies to NEW terminals.
          </p>
        )}
      </Section>

      <Section title="Scrollback buffer" desc="How many lines of terminal output each terminal keeps in memory (bigger = more history, a bit more RAM). Applies to new terminals.">
        <div className="flex items-center gap-2">
          <input
            type="number"
            min={200}
            max={50000}
            step={500}
            value={system.scrollback}
            onChange={(e) =>
              settingsStore.setSystem({ scrollback: Math.max(200, Math.min(50000, Number(e.target.value) || 1000)) })
            }
            className="w-32 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
          />
          <span className="text-sm text-muted">lines</span>
        </div>
      </Section>

      <Section title="When OctoShell opens" desc="Closing OctoShell stops the dev servers in its Services panel.">
        <Field label="Dev servers that were running">
          <Select
            value={system.devServers}
            onChange={(v) => settingsStore.setSystem({ devServers: v as typeof system.devServers })}
            options={[
              { value: "ask", label: "Ask" },
              { value: "restart", label: "Start them again" },
              { value: "stop", label: "Leave them stopped" },
            ]}
          />
        </Field>
      </Section>
    </>
  );
}

function LayoutTab() {
  const { appearance } = useSettings();

  return (
    <>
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
            onChange={(v) => settingsStore.setAppearance({ traceSpeed: v as TraceSpeed })}
            options={[
              { label: "Fast", value: "fast" },
              { label: "Normal", value: "normal" },
              { label: "Stealth (slow)", value: "stealth" },
              { label: "Static (none)", value: "static" },
            ]}
          />
        </Field>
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
  const configDir = profilesFor(profiles, "claude").find((p) => p.id === orchestrator.profileId)?.configDir ?? null;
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
      desc="Which of your configured MCP servers the orchestrator may use. Only the ticked servers' tools are enabled (and pre-approved) — it can never edit files or run shell commands through this. Leave all unticked for a pure planner. Applies to the Claude/Gemini orchestrator transport."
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
              <label
                key={s.name}
                className="flex cursor-pointer items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm hover:border-accent"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => settingsStore.setOrchestratorMcp(s.name, e.target.checked)}
                  className="accent-accent"
                />
                <span className="font-medium">{s.name}</span>
                <span className="ml-auto rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">
                  {s.transport}
                </span>
              </label>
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
              <label
                key={name}
                className="flex cursor-pointer items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm hover:border-accent"
              >
                <input
                  type="checkbox"
                  checked={orchestratorMcp.includes(name)}
                  disabled={shadowed}
                  onChange={(e) => settingsStore.setOrchestratorMcp(name, e.target.checked)}
                  className="accent-accent"
                />
                <span className="font-medium">{name}</span>
                {shadowed && (
                  <span className="text-[10px] text-amber-300/90" title="Your own config already defines this name, and it wins.">
                    shadowed by your config
                  </span>
                )}
                <span className="ml-auto rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">mod</span>
              </label>
            );
          })}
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

/** Connection · downloader · agent-assignment · advanced knobs for local models. */
function LocalLlmTab() {
  const { ollama, orchestrator, agent, reviewAgent } = useSettings();
  const [conn, setConn] = useState<Conn>({ state: "idle" });
  const [models, setModels] = useState<string[]>([]);
  const [pullTag, setPullTag] = useState("");
  const [browse, setBrowse] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [pull, setPull] = useState<{ active: boolean; pct: number; status: string }>({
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
      setPull({ active: false, pct: 100, status: `Pulled ${tag}` });
      setPullTag("");
      void refreshModels(ollama.baseUrl);
      void refreshOllamaModels(); // keep the shared list (InputBar, selects) in sync
    } catch (e) {
      setPull({ active: false, pct: -1, status: String(e) });
    }
  };

  const deleteModel = async (tag: string) => {
    setConfirmDelete(null);
    try {
      await invoke("ollama_delete", { baseUrl: ollama.baseUrl, model: tag });
      setPull({ active: false, pct: -1, status: `Deleted ${tag}` });
      void refreshModels(ollama.baseUrl);
      void refreshOllamaModels();
    } catch (e) {
      setPull({ active: false, pct: -1, status: String(e) });
    }
  };

  // In the Local picker each persona must resolve to a concrete downloaded model
  // (a vague "OpenCode default" wouldn't tell you which model — or even that it's
  // local). So the options are exactly the installed models.
  const localOptions = models.map((m) => ({ label: m, value: `ollama/${m}` }));
  const firstLocal = models.length ? `ollama/${models[0]}` : null;

  return (
    <>
      <Section
        title="Ollama connection"
        desc="OctoShell drives local models through Ollama (via OpenCode's ACP server) — zero token cost. Point this at your running daemon."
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
            <p className="text-xs text-muted">No models pulled yet — download one below.</p>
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
                    <CloseIcon />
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
            className="rounded-lg bg-amber-500/20 px-3 py-1.5 text-sm text-amber-300 hover:bg-amber-500/30 disabled:opacity-60"
          >
            {pull.active ? "Pulling…" : <><DownloadIcon /> Pull model</>}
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
              <span className="truncate">{pull.status || "Pulling…"}</span>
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
        desc="Route each agent persona to the cloud or a local model. “Local” switches that surface to the Ollama (ACP) provider; pick which downloaded model powers it."
      >
        <div className="space-y-2">
          <AssignRow
            label="Orchestrator"
            provider={orchestrator.provider}
            model={orchestrator.model}
            localOptions={localOptions}
            onCloud={() => settingsStore.setOrchestratorDefaults({ provider: "claude", model: null })}
            onLocal={() => settingsStore.setOrchestratorDefaults({ provider: "acp-ollama", model: firstLocal })}
            onModel={(v) => settingsStore.setOrchestratorDefaults({ model: v })}
          />
          <AssignRow
            label="Coding agents"
            provider={agent.provider}
            model={agent.model}
            localOptions={localOptions}
            onCloud={() => settingsStore.setAgentDefaults({ provider: "claude", model: null })}
            onLocal={() => settingsStore.setAgentDefaults({ provider: "acp-ollama", model: firstLocal })}
            onModel={(v) => settingsStore.setAgentDefaults({ model: v })}
          />
          <AssignRow
            label="Reviewer agent"
            provider={reviewAgent.provider}
            model={reviewAgent.model}
            localOptions={localOptions}
            onCloud={() => settingsStore.setReviewAgent({ provider: "claude", model: null })}
            onLocal={() => settingsStore.setReviewAgent({ provider: "acp-ollama", model: firstLocal })}
            onModel={(v) => settingsStore.setReviewAgent({ model: v })}
          />
          <p className="rounded-lg border border-edge bg-well px-3 py-2 text-xs leading-relaxed text-muted">
            <TipIcon /> Pro-tip: assign a pedantic local model (e.g. <span className="font-mono text-gray-300">qwen2.5-coder:14b</span>)
            exclusively to the Reviewer agent to scan for regressions offline at zero token cost. Small models
            (&lt;7B) often lack reliable tool-calling — prefer Qwen2.5-Coder ≥7B for agentic work.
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
  useEscape(onCancel);
  return (
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" onClick={onCancel}>
      <div
        className="w-full max-w-sm rounded-xl border border-edge bg-panel p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-semibold text-gray-100">{title}</h3>
        <p className="mt-2 text-xs leading-relaxed text-muted">{message}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onCancel}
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
  { tag: "qwen2.5-coder:7b", desc: "Strong agentic coder — best all-round local pick", size: "4.7 GB", tools: true },
  { tag: "qwen2.5-coder:14b", desc: "Sharper reasoning; great for the reviewer", size: "9.0 GB", tools: true },
  { tag: "qwen2.5-coder:32b", desc: "Top local coding quality (needs a big GPU)", size: "20 GB", tools: true },
  { tag: "qwen2.5-coder:3b", desc: "Light coder for modest machines", size: "1.9 GB", tools: true },
  { tag: "deepseek-coder-v2:16b", desc: "MoE coder, fast for its quality", size: "8.9 GB", tools: true },
  { tag: "llama3.1:8b", desc: "General-purpose, reliable tool-calling", size: "4.7 GB", tools: true },
  { tag: "mistral:7b", desc: "Fast general model with tool support", size: "4.1 GB", tools: true },
  { tag: "gemma3:12b", desc: "Google Gemma 3 — capable general model", size: "8.1 GB", tools: false },
  { tag: "gemma3:4b", desc: "Small Gemma 3 — chat/orchestration only", size: "3.3 GB", tools: false },
  { tag: "phi4:14b", desc: "Microsoft Phi-4 — strong reasoning", size: "9.1 GB", tools: false },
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
      <CloseIcon />
    </button>
  );
  const q = filter.trim().toLowerCase();
  // The question before a delete is on top of this list.
  useEscape(() => { if (document.querySelectorAll("[aria-modal]").length === 1) onClose(); });
  const families = (lib ?? []).filter((n) => !q || n.includes(q)).slice().sort();

  return (
    <div role="dialog" aria-modal="true" aria-label="Browse models" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-edge px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-gray-100"><PlansIcon /> Browse models</h3>
            <p className="text-[11px] text-muted">Recommended picks + the live Ollama library.</p>
          </div>
          <button onClick={onClose} aria-label="Close the list of models" className="text-muted hover:text-gray-200">
            <CloseIcon />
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
                  <span className="text-xs text-emerald-300"><CheckIcon /> Installed</span>
                  <DeleteBtn tag={m.tag} />
                </div>
              ) : (
                <button
                  onClick={() => onPull(m.tag)}
                  className="shrink-0 rounded-md bg-amber-500/20 px-3 py-1 text-xs text-amber-300 hover:bg-amber-500/30"
                >
                  <DownloadIcon /> Pull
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
                    <CheckIcon className="text-xs text-emerald-300" />
                    <DeleteBtn tag={familyTag(name)} />
                  </div>
                ) : (
                  <button
                    onClick={() => onPull(name)}
                    className="shrink-0 rounded-md border border-edge px-2.5 py-0.5 text-xs text-gray-200 hover:bg-edge"
                  >
                    <DownloadIcon /> Pull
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
        Not detected — ensure Ollama is running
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

/** One persona row in the assignment grid: Cloud⇄Local segmented toggle + (when
 *  Local) a downloaded-model picker. */
function AssignRow({
  label,
  provider,
  model,
  localOptions,
  onCloud,
  onLocal,
  onModel,
}: {
  label: string;
  provider: AgentProvider;
  model: string | null;
  localOptions: { label: string; value: string }[];
  onCloud: () => void;
  onLocal: () => void;
  onModel: (v: string | null) => void;
}) {
  const isLocal = provider === "acp-ollama";
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-edge px-3 py-2">
      <span className="w-28 shrink-0 text-sm font-medium text-gray-100">{label}</span>
      <div className="flex overflow-hidden rounded-md border border-edge">
        <button
          onClick={onCloud}
          className={`px-2.5 py-1 text-[11px] font-medium transition-colors ${
            !isLocal ? "bg-accent/25 text-accent" : "text-muted hover:bg-edge"
          }`}
        >
          Cloud API
        </button>
        <button
          onClick={onLocal}
          className={`px-2.5 py-1 text-[11px] font-medium transition-colors ${
            isLocal ? "bg-amber-400/15 text-amber-300" : "text-muted hover:bg-edge"
          }`}
        >
          Local LLM
        </button>
      </div>
      {isLocal &&
        (localOptions.length === 0 ? (
          <span className="text-xs text-amber-300/80">Pull a model first (above) ↑</span>
        ) : (
          <div className="min-w-0 flex-1">
            <Select
              value={model ?? ""}
              onChange={(v) => onModel(v || null)}
              options={[{ label: "Select a model…", value: "" }, ...localOptions]}
            />
          </div>
        ))}
    </div>
  );
}

/** Expandable advanced accordion: context window + temperature for local runs. */
function AdvancedLocal({ ollama }: { ollama: OllamaSettings }) {
  const [open, setOpen] = useState(false);
  if (!useShown("Advanced context & sampling context window temperature Ollama local model")) return null;
  return (
    <section data-card className="overflow-hidden rounded-xl border border-edge bg-card">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left transition-colors hover:bg-edge/30"
      >
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-100">
          <span className="h-3.5 w-0.5 rounded-full bg-accent/70" />
          Advanced — context & sampling
        </h2>
        <DownIcon className={`text-muted transition-transform ${open ? "rotate-180" : ""}`} />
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
              Lower = stricter/deterministic (good for review &amp; refactors). Higher = more creative.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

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
      desc="OctoShell takes PATH and toolchain settings (Homebrew, fnm, proxies, SSH agent) from your login shell automatically. It does NOT take secrets: anything adopted here is visible to every agent and MCP server it runs. Name a variable below only when something needs it — an MCP server's token, for example. Names only, one per line; values stay in your shell."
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
  const checking = u.phase === "checking";

  return (
    <Section
      title="Updates"
      desc="OctoShell checks GitHub for a new release and offers to install it. Downloads are verified against a signing key built into the app, and your projects, history and settings live outside the install folder — an update never touches them."
    >
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={autoUpdateCheck}
          onChange={(e) => settingsStore.setAutoUpdateCheck(e.target.checked)}
          className="accent-accent"
        />
        Check for updates on launch and once a day
      </label>

      <div className="mt-3 flex items-center gap-2">
        <button
          onClick={() => void updateStore.check(true)}
          disabled={checking}
          className="rounded-sm border border-edge px-2 py-1 text-xs hover:border-accent disabled:opacity-50"
        >
          {checking ? "Checking…" : "Check now"}
        </button>
        <span className="text-xs text-muted">
          {u.current && `Version ${u.current}`}
          {u.phase === "none" && " — up to date"}
          {u.phase === "available" && ` — ${u.version} is available`}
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
  const u = useUpdate();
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
      quiet
    >
      <div className="flex flex-col gap-1.5">
        {RELEASES.map((r) => {
          const isOpen = open.includes(r.version);
          const running = u.current != null && r.version === u.current;
          return (
            <div key={r.version} className="overflow-hidden rounded-md border border-edge/60">
              <button
                type="button"
                onClick={() => toggle(r.version)}
                className="flex w-full items-center gap-2 bg-panel/40 px-3 py-1.5 text-left hover:bg-edge/30"
              >
                <RightIcon className={`text-xs transition-transform ${isOpen ? "rotate-90" : ""}`} />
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
  const configDir = profilesFor(profiles, "claude").find((p) => p.id === agent.profileId)?.configDir ?? null;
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
        title="Agent Skills"
        desc="Every skill the agent can load, and where it comes from. Unticking one sends skillOverrides: off to the CLI — the skill stays installed, it just stops being offered to the model. Skills bundled inside the Claude binary are always available and are not listed here."
      >
        <div className="mb-3 space-y-1">
          <label className="text-xs text-muted">Project (supplies the .claude/skills read from its working directory)</label>
          <select
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            className="w-full rounded-sm border border-edge bg-well px-2 py-1.5 text-sm"
          >
            <option value="">— none (personal and plugin skills only) —</option>
            {projects.map((p) => (
              <option key={p.id} value={p.cwd}>
                {p.parentId ? `${p.name} (worktree)` : p.name} — {p.cwd}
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
                <label
                  key={`${s.source}:${s.path}`}
                  title={s.path}
                  className="flex cursor-pointer items-start gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm hover:border-accent"
                >
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => settingsStore.setSkillEnabled(s.name, e.target.checked)}
                    className="mt-0.5 accent-accent"
                  />
                  <span className="min-w-0 flex-1">
                    <span className={`font-medium ${enabled ? "" : "text-muted line-through"}`}>{s.name}</span>
                    {s.description && (
                      <span className="mt-0.5 block truncate text-xs text-muted">{s.description}</span>
                    )}
                  </span>
                  <span className="mt-0.5 shrink-0 rounded-sm bg-well px-1.5 py-0.5 text-[10px] uppercase text-muted">
                    {SOURCE_LABEL[s.source] ?? s.source}
                  </span>
                </label>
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
      desc="Pin the exact dev-server and test commands per project. When set, OctoShell uses these instead of guessing — so QA and managed-run stop falling back to the wrong npm script. Leave a command blank to keep auto-detection."
    >
      {rows.length === 0 ? (
        <p className="text-xs text-muted">No open projects.</p>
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
  const configured = !!(scripts.dev || scripts.test || scripts.folders);
  const folders = scripts.folders ?? "";
  const [missing, setMissing] = useState("");
  useEffect(() => {
    let live = true;
    const show = (names: string[]) => { if (live) setMissing(names.join(", ")); };
    // Not at every letter of a path.
    const t = setTimeout(() => {
      resolveFolders(project.cwd, folders).then((all) => show(all.filter((f) => !f.found).map((f) => f.name)), () => show([]));
    }, 400);
    return () => { live = false; clearTimeout(t); };
  }, [project.cwd, folders]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focused]);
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
        <span className={worktree ? "text-accent/70" : "text-muted"}>{worktree ? <BranchIcon /> : <FolderIcon />}</span>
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
            placeholder="e.g. npm run dev · npm start"
            className="w-full rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/50"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] uppercase tracking-wider text-muted">Tests</span>
          <input
            defaultValue={scripts.test ?? ""}
            onChange={(e) => projectConfigStore.set(project.cwd, "test", e.target.value)}
            placeholder="e.g. npm test"
            className="w-full rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/50"
          />
        </label>
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="text-[11px] uppercase tracking-wider text-muted">Extra folders for Claude agents</span>
          <textarea
            defaultValue={folders}
            onChange={(e) => projectConfigStore.set(project.cwd, "folders", e.target.value)}
            rows={3}
            aria-label={`Extra folders for Claude agents in ${project.name}`}
            spellCheck={false}
            placeholder={worktree ? "Empty: the same as its repo" : "One per line, e.g. ../api or ~/notes"}
            className="w-full resize-y rounded-sm bg-ink px-2 py-1.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/50"
          />
          <span className="min-h-4 text-[11px] text-muted" role="status">
            {missing
              ? <span className="text-amber-300">Left out, no such local folder: {missing}</span>
              : "Its agents can read and change files there, and use its skills. Counts from their next message."}
          </span>
        </label>
      </div>
      {!worktree && <ProjectMcpList project={project} />}
    </div>
  );
}

/** Which MCP servers a repo's Claude agents load, its worktrees included. */
function ProjectMcpList({ project }: { project: SettingsProject }) {
  const { seen, off } = useProjectMcp(project.cwd);
  const [listed, setListed] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    invoke<McpServer[]>("list_mcp_servers", { configDir: project.configDir, cwds: [project.cwd] })
      .then((all) => { if (live) setListed(all.map((s) => s.name)); }, () => {});
    return () => { live = false; };
  }, [project.cwd, project.configDir]);
  const names = [...new Set([...listed, ...seen, ...off])].sort((a, b) => a.localeCompare(b));
  if (!names.length) return null;
  return (
    <fieldset className="mt-3">
      <legend className="text-[11px] uppercase tracking-wider text-muted">MCP servers for Claude agents</legend>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
        {names.map((name) => (
          <label key={name} className="flex cursor-pointer items-center gap-1.5 text-xs text-gray-200">
            <input
              type="checkbox"
              aria-label={`${name} in ${project.name}`}
              checked={!off.includes(name)}
              onChange={(e) => void setMcpOff(project.cwd, name, !e.target.checked)}
              className="accent-accent"
            />
            {name}
          </label>
        ))}
      </div>
      <p className="mt-1.5 text-[11px] text-muted">
        Every message waits for these to start, so fewer answer sooner. Worktrees follow. claude.ai connectors show up here
        after an agent's first message.
      </p>
    </fieldset>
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
              <CloseIcon />
            </button>
          </span>
        ))}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ""))}
          onKeyDown={(e) => { if (e.key === "Enter") add(); }}
          onBlur={add}
          placeholder="add port…"
          className="w-24 rounded-sm bg-ink px-2 py-0.5 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:ring-1 focus:ring-accent/50"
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
      setMsg(`Imported ${n} settings — reloading…`);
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
      desc="Your chat history and memory already live in one shared database, but the project list and its session ids do not — so a fresh install starts empty. Export here, then Import in the other build to bring everything across."
    >
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={() => void doExport()} disabled={busy} className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium disabled:opacity-60">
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
      desc="Add agents, project types and MCP servers by dropping a folder into the mods directory. A mod is data only — nothing in it is ever executed, and it can only contribute what its manifest declares."
    >
      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => void modStore.refresh()}
          disabled={loading}
          className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium disabled:opacity-60"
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
                    <button
                      onClick={() => {
                        modStore.setEnabled(m.manifest!.id, !enabled);
                        force((n) => n + 1);
                      }}
                      className={`shrink-0 rounded-sm border px-2 py-0.5 text-[11px] ${
                        enabled
                          ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-300"
                          : "border-edge text-muted hover:bg-edge"
                      }`}
                    >
                      {enabled ? "Enabled" : "Disabled"}
                    </button>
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
                        <CloseIcon /> {e}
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
      desc="Share this workspace with your phone: see what the agents are doing from anywhere. The server only exists while sharing is on — stopping it removes the socket, not just the permission."
    >
      <div className="mb-3 space-y-2 rounded-md border border-edge bg-card px-3 py-2">
        <Field label="Public address">
          <Select
            value={mobileCfg.mode}
            onChange={(v) => settingsStore.setMobile({ mode: v as "quick" | "named" })}
            options={[
              { label: "Quick tunnel — random address, gone when you stop", value: "quick" },
              { label: "Named tunnel — your own domain, stays put", value: "named" },
            ]}
          />
        </Field>
        {mobileCfg.mode === "named" ? (
          <div className="space-y-2">
            <Field label="Tunnel token (Cloudflare → Zero Trust → Networks → Tunnels)">
              <input
                type="password"
                value={mobileCfg.token}
                onChange={(e) => settingsStore.setMobile({ token: e.target.value })}
                placeholder="eyJhIjoi…"
                className="w-full rounded-sm border border-edge bg-well px-2 py-1.5 text-sm"
              />
            </Field>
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
                onChange={(e) => settingsStore.setMobile({ port: Number(e.target.value) || platform().phonePort })}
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
            sharing — which is a security property, not a shortcoming. It also changes every time,
            so an app saved to your phone's home screen won't keep working; use a named tunnel for
            that.
          </p>
        )}
      </div>

      <div className="mb-3">
        <ToggleRow
          label="Let the phone send tasks to agents"
          desc="Without this, the phone can read and answer approvals but never start work. With it, anyone holding the access code can make an agent run code on this machine. Tasks that arrive this way are marked “phone” in the feed so they are never mistaken for something you typed here."
          checked={mobileCfg.allowDispatch}
          onChange={(v) => settingsStore.setMobile({ allowDispatch: v })}
        />
      </div>

      <div className="mb-3">
        <ToggleRow
          label="Also allow phones on this WiFi"
          desc="Listens on the local network as well, so a phone on the same WiFi can connect with no tunnel and nothing in between — which also means Cloudflare never sees your agents' output. It does widen access from this machine to everyone on the network, and it is plain HTTP, so the app can't be installed to a home screen over it."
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
                {m.secondsLeft === null ? "—" : fmtCountdown(m.secondsLeft)}
              </p>
            </div>
          </div>

          {m.locked && (
            <p className="text-xs text-amber-300">
              Too many wrong codes — the door is shut for a while. Stop and start again to reset it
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
                    className="block w-full truncate text-left font-mono text-sm text-sky-300 hover:text-sky-200"
                    title="Copy"
                  >
                    http://{m.lanAddress}:{m.port} <CopyIcon />
                  </button>
                  <TunnelQr url={`http://${m.lanAddress}:${m.port}`} />
                  <p className="mt-1 text-xs text-muted">
                    Nothing in between, so no one outside your network sees this. {isWindows() ? "Windows" : "Your firewall"} may ask
                    to allow OctoShell on private networks the first time — say yes, or the phone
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
                  className="block w-full truncate text-left font-mono text-sm text-sky-300 hover:text-sky-200"
                  title="Copy"
                >
                  {m.tunnelUrl} <CopyIcon />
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
                    This address is <strong>new</strong>. Anything pointing at the previous one — a
                    saved link, your phone's history, an installed app — will say the site can't be
                    reached. Scan the code again, or use a named tunnel to stop the address moving.
                  </p>
                )}
                <p className="text-xs text-muted">
                  Anyone with this address reaches the code screen — the code, and the lockout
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

function MemorySection() {
  const { memory } = useSettings();
  const stats = useMemoryStats();
  const [busy, setBusy] = useState(false);

  const mb = (stats.bytes / (1024 * 1024)).toFixed(1);
  const forgetAll = async () => {
    setBusy(true);
    try {
      await memoryStore.forgetAll();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Workspace memory"
      desc="Remembers what happened across sessions — agent reports, review verdicts, dispatched tasks — and recalls the relevant ones by MEANING, not exact words. Everything runs locally; nothing is sent anywhere."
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
            Shorter retention uses less memory — and usually gives better answers, since a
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

          <button
            onClick={() => void forgetAll()}
            disabled={busy || stats.memories === 0}
            className="mt-3 rounded-lg border border-edge px-3 py-1.5 text-xs text-muted transition-colors hover:border-red-500/40 hover:text-red-300 disabled:opacity-40"
          >
            {busy ? "Forgetting…" : "Forget everything"}
          </button>
        </>
      )}
    </Section>
  );
}

export function Section({ title, desc, quiet, children }: { title: string; desc: string; /** A search looks at the title and the description only. */ quiet?: boolean; children: React.ReactNode }) {
  if (!useShown(title, desc, quiet || children)) return null;
  return (
    <section data-card className="overflow-hidden rounded-xl border border-edge bg-card transition-colors hover:border-edge/80">
      <div className="border-b border-edge/60 bg-linear-to-r from-accent/[0.07] to-transparent px-4 py-2.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-100">
          <span className="h-3.5 w-0.5 rounded-full bg-accent/70" />
          {title}
        </h2>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">{desc}</p>
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[11px] uppercase tracking-wider text-muted">{label}</span>
      {children}
    </label>
  );
}

export function Select({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { label: string; value: string }[];
}) {
  return (
    <select
      value={value}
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

/** Model picker mapping the null "Default" to a "" sentinel for the native select.
 *  The option list follows the provider (claude aliases, gemini models, or — for
 *  local Ollama — the user's ACTUALLY installed models, fetched live). */
function ModelSelect({
  value,
  onChange,
  provider = "claude",
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  provider?: AgentProvider;
}) {
  // Always call the hook (rules-of-hooks); only used for the ollama provider.
  const ollama = useOllamaModels();
  const models = provider === "acp-ollama" ? ollamaModelOptions(ollama.models) : modelsFor(provider);
  return (
    <Select
      value={value ?? ""}
      onChange={(v) => onChange(v || null)}
      options={models.map((m) => ({ label: m.label, value: m.value ?? "" }))}
    />
  );
}

/** Profile picker; "" = home default (no CLAUDE_CONFIG_DIR override). */
/** The accounts of one CLI: add one, take one out, sign in where that is ours to start. */
function Accounts({ provider, onSignIn }: { provider: AgentProvider; onSignIn?: (configDir: string | null) => boolean }) {
  const profiles = profilesFor(useSettings().profiles, provider);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const dir = await open({ directory: true, title: `Pick a profile folder (${configDirEnvFor(provider)})` });
    if (typeof dir !== "string") return;
    settingsStore.addProfile(dir.split(/[\\/]/).filter(Boolean).pop() || "profile", dir, provider);
  };
  const row = "flex items-center gap-2 rounded-sm border border-edge px-2 py-1.5 text-sm";
  const signIn = (name: string, dir: string | null) =>
    onSignIn && (
      <button aria-label={`Sign in to ${name}`} onClick={() => setBusy(!onSignIn(dir))} className="rounded-sm border border-edge px-2 py-0.5 text-xs hover:bg-edge">
        Sign in
      </button>
    );
  return (
    <div className="space-y-1.5">
      {onSignIn && (
        <div className={row}>
          <span className="flex-1 font-medium">Default</span>
          {signIn("Default", null)}
        </div>
      )}
      {!onSignIn && profiles.length === 0 && <p className="text-xs text-muted">No profiles yet — add an account's folder.</p>}
      {profiles.map((p) => (
        <div key={p.id} className={row}>
          <span className="font-medium">{p.name}</span>
          <span className="flex-1 truncate text-xs text-muted">{p.configDir}</span>
          {signIn(p.name, p.configDir)}
          <button onClick={() => settingsStore.removeProfile(p.id)} title="Delete" aria-label={`Remove ${p.name}`} className="text-muted hover:text-red-300">
            <CloseIcon />
          </button>
        </div>
      ))}
      {busy && <p className="text-xs text-amber-300">The terminal of the open project is running a command. Sign in when it ends, or from another project.</p>}
      <button onClick={() => void add()} className="btn-grad rounded-sm px-3 py-1.5 text-sm font-medium">
        {onSignIn ? "+ Add account…" : "+ Add profile…"}
      </button>
    </div>
  );
}

export function ProfileSelect({
  profiles,
  value,
  onChange,
}: {
  profiles: Profile[];
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  return (
    <Select
      value={value ?? ""}
      onChange={(v) => onChange(v || null)}
      options={[{ label: "Default (home)", value: "" }, ...profiles.map((p) => ({ label: p.name, value: p.id }))]}
    />
  );
}

/** A sliding switch toggle (track + knob). */
function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      onClick={() => onChange(!checked)}
      className="flex shrink-0 items-center gap-2 text-xs"
      role="switch"
      aria-checked={checked}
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
      {label && <span className={checked ? "text-accent" : "text-muted"}>{label}</span>}
    </button>
  );
}

/** A labelled toggle row with a description. */
export function ToggleRow({
  label,
  desc,
  checked,
  onChange,
}: {
  label: string;
  desc: string;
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
        <div className="mt-0.5 text-xs leading-relaxed text-muted">{desc}</div>
      </div>
      <div className="pt-0.5">
        <Toggle checked={checked} onChange={onChange} label={checked ? "On" : "Off"} />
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
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-gray-100">Strategy Roles</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          A role gives a Strategy Mode participant an identity and a short prompt that primes it —
          who it is in the discussion — before it reads your request. Built-in roles are locked so
          you always have safe defaults; clone one or add your own to customise.
        </p>
      </div>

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
            className="rounded-sm border border-edge px-2 py-1 text-[11px] text-muted hover:bg-edge/50 hover:text-gray-200"
          >
            <PlusIcon /> Add role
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
  );
}

function RoleCard({ role }: { role: StrategyRole }) {
  const [open, setOpen] = useState(!role.builtin);
  return (
    <div className={`rounded-lg border bg-card ${role.builtin ? "border-edge" : "border-accent/30"}`}>
      <div className="flex items-center gap-2 px-3 py-2">
        {role.builtin ? (
          <>
            <LockedIcon className="text-xs" />
            <span className="flex-1 text-sm font-medium text-gray-100">{role.name}</span>
            <button
              onClick={() => setOpen((v) => !v)}
              className="rounded-sm px-2 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
            >
              {open ? "Hide prompt" : "View prompt"}
            </button>
            <button
              onClick={() => strategyStore.cloneRole(role.id)}
              className="rounded-sm border border-edge px-2 py-0.5 text-[11px] text-muted hover:bg-edge/50 hover:text-gray-200"
              title="Copy into an editable custom role"
            >
              <CopyIcon /> Clone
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
              onClick={() => strategyStore.deleteRole(role.id)}
              className="rounded-sm px-1.5 py-1 text-[11px] text-muted hover:text-red-300"
              title="Delete role"
            >
              <CloseIcon />
            </button>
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
