import { AgentVitals } from "./Vitals";
import { McpChip, McpServersChip } from "./McpChip";
import { StatusRow, prettyModel } from "./StatusRow";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useDismiss } from "../util/useDismiss";
import type { McpProblem, Mode, ShellController } from "../shell/ShellController";
import { kindLabel, longestCommonPrefix, requestCompletion, type CMatch } from "../shell/completion";
import { PROVIDERS, EFFORT_LEVELS, modelsFor, supportsProfile, supportsEffort, isAcp, type AgentProvider } from "../agents/providers";
import { useOllamaModels, ollamaModelOptions } from "../agents/ollamaModels";
import { aliasFor, effortPillText, modelPillText } from "../agents/pillLabels";
import { isServerCommand } from "../projects/stacks";
import { serviceStore } from "../services/serviceStore";
import { accountKindFor, profilesFor, settingsStore, useSettings } from "../settings/settingsStore";
import { open } from "@tauri-apps/plugin-dialog";
import { dragHasFiles, filesFromDrop, filesFromPaste, saveDroppedFile } from "../util/drop";
import { usePromptHistory } from "../util/promptHistory";
import { loadJSON, SEND_NOW_USES } from "../util/persist";
import { isMac } from "../platform/platform";
import { SEND_NOW_KEYS, keyText } from "../settings/shortcuts";
import { useDictation } from "../voice/useDictation";
import { Icon } from "../ui/icons";
import { useAdapt } from "../util/usePalette";
import { TEXT_CONTRAST } from "../util/theme";

interface Props {
  controller: ShellController;
  cwd: string;
  busy: boolean;
  /** Controlled value (lets macros inject a proposed command). */
  value: string;
  /** A full-screen app owns the keyboard — the input defers to it. */
  altScreen: boolean;
  /** The user is currently typing directly into the running command's terminal. */
  interacting: boolean;
  /** Input routing: shell command vs. agent prompt. */
  mode: Mode;
  /** An agent turn is in flight. */
  agentBusy: boolean;
  /** The in-flight turn was dispatched by the orchestrator (not the user typing). */
  agentOrchestrated: boolean;
  /** Selected agent model (null = CLI default). */
  agentModel: string | null;
  agentEffort: string | null;
  agentThought: string;
  /** Vitals: when the turn started and when its last output arrived. */
  agentStartedAt: number | null;
  agentLastEventAt: number | null;
  agentActivity: string | null;
  /** Which agent CLI drives this project. */
  agentProvider: AgentProvider;
  /** Selected Claude Code profile dir for this agent (null = home default). */
  agentConfigDir: string | null;
  /** Per-tool approval mode (Claude only). */
  agentApproval: boolean;
  /** MCP servers of the live session that failed or need a login. */
  agentMcp: McpProblem[];
  /** The MCP servers this tab runs; null is every configured one. */
  agentMcpServers: string[] | null;
}

/** Compact token count, e.g. 1234 → "1.2k", 45000 → "45k". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + "M";
  if (n >= 10_000) return Math.round(n / 1000) + "k";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}


interface MenuState {
  items: CMatch[];
  index: number;
  ri: number;
  rl: number;
}

/** The input grows with its content up to this height, then scrolls. */
const INPUT_MAX_PX = 308;

/**
 * The input editor at the bottom of the feed — a normal text input, so editing,
 * selection and paste behave like any modern app (no terminal grid).
 *
 * In **shell** mode Enter submits a command; while one is running, Enter pipes
 * the line to its stdin. In **agent** mode Enter sends the prompt to the local
 * `claude` agent. **Tab** asks the backend's completion engine (PowerShell's on
 * Windows; commands + paths natively elsewhere): a unique/common-prefix match is
 * inserted inline, otherwise a candidate menu opens. Shift+Enter inserts a newline, Ctrl+C interrupts, ↑/↓
 * navigate history (or the completion menu when open).
 */
/** Does a Shell-mode line read like a sentence for the agent rather than a
 *  command? Conservative on purpose: a real command is never held up.
 *  - an unbalanced quote: the shell would sit waiting for the rest, silently;
 *  - otherwise a capitalised first word, five or more words, and none of the
 *    shapes a command has (a path, a flag, a pipe, an assignment, `&&`, `;`). */
export function looksLikeProse(line: string): boolean {
  const v = line.trim();
  const quotes = (v.match(/'/g) ?? []).length;
  const dquotes = (v.match(/"/g) ?? []).length;
  if (quotes % 2 === 1 || dquotes % 2 === 1) return true;
  const words = v.split(/\s+/);
  if (words.length < 5) return false;
  if (!/^[A-Z][a-z]+[,.?!:]?$/.test(words[0])) return false;
  if (/[|;&$=<>`]|\s--?[a-z]|^\.?\.?\//.test(v)) return false;
  return true;
}


export function InputBar({ controller, cwd, busy, value, altScreen, interacting, mode, agentBusy, agentModel, agentEffort, agentThought, agentStartedAt, agentLastEventAt, agentActivity, agentProvider, agentConfigDir, agentApproval, agentMcp, agentMcpServers }: Props) {
  const adapt = useAdapt();
  const ref = useRef<HTMLTextAreaElement>(null);
  const selectedRef = useRef<HTMLLIElement>(null);
  const pendingCursor = useRef<number | null>(null);
  // Up/Down recall: shell commands and agent prompts are separate lists, per
  // folder, like the shell's own history and the CLI's per-project one.
  const history = usePromptHistory(`octoshell.history.${mode === "agent" ? "agent" : "shell"}.${cwd}`);
  // Counted by the controller (Ctrl+Enter, with or without text, and the
  // bubble's Send now); read on each render, which every send causes.
  const sendNowUses = loadJSON<number>(SEND_NOW_USES, 0);
  const sendNow = () => controller.sendNow();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [thoughtOpen, setThoughtOpen] = useState(false);
  // The control menus (model / effort / profile / MCP) share one slot: opening
  // one closes the others, and a click anywhere else or Escape closes them all.
  type PillMenu = "model" | "effort" | "profile" | "mcp" | "mcpServers";
  const [pillMenu, setPillMenu] = useState<PillMenu | null>(null);
  const togglePill = (m: PillMenu) => setPillMenu((o) => (o === m ? null : m));
  const modelMenu = pillMenu === "model";
  const effortMenu = pillMenu === "effort";
  const profileMenu = pillMenu === "profile";
  useDismiss(pillMenu !== null, barRef, () => setPillMenu(null));
  // The MCP menu goes with its chip, so it doesn't pop open by itself when a
  // server fails again later.
  useEffect(() => {
    if (!agentMcp.length) setPillMenu((m) => (m === "mcp" ? null : m));
  }, [agentMcp.length]);
  const settings = useSettings();
  const agentProfileName = settings.profiles.find((p) => p.configDir === agentConfigDir)?.name ?? (agentProvider === "claude" ? ".claude" : "home account");


  // File attachments: their paths ride along with the message (handy for agent
  // tasks — "look at this file"). Added via the 📎 button or by drag & drop.
  const [attachments, setAttachments] = useState<string[]>([]);
  const addAttachments = (paths: string[]) =>
    setAttachments((a) => [...a, ...paths.filter((p) => p && !a.includes(p))]);
  const pickFiles = async () => {
    const picked = await open({ multiple: true, title: "Pick file(s)" });
    if (!picked) return;
    addAttachments(Array.isArray(picked) ? picked : [picked]);
    ref.current?.focus();
  };

  // Speech-to-text: dictate into the input, through the webview's Web Speech
  // API or local Whisper (settings.sttEngine) — see useDictation, which the QA
  // notes share.
  const dictation = useDictation((txt) => {
    const cur = controller.getSnapshot().input ?? "";
    controller.setInput(cur ? `${cur} ${txt}` : txt);
  });

  // Drag & drop a file/image onto the bar → attach it. The window runs with
  // `dragDropEnabled: false` (the sidebar needs HTML5 drag & drop for
  // reordering), so Tauri's onDragDropEvent never fires and a drop reaches us as
  // browser File objects with no path. The backend writes the bytes to a scratch
  // file and hands back a real path, which is what agents can actually open.
  const [dropping, setDropping] = useState(false);
  const [dropErr, setDropErr] = useState<string | null>(null);
  const onDrop = async (e: React.DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return; // a sidebar item drag — not ours
    e.preventDefault();
    setDropping(false);
    await attachFiles(filesFromDrop(e.dataTransfer));
  };
  // A pasted screenshot attaches the same way; a text paste is left alone.
  const onPaste = (e: React.ClipboardEvent) => {
    const files = filesFromPaste(e);
    if (!files.length) return;
    e.preventDefault();
    void attachFiles(files);
  };
  const attachFiles = async (files: File[]) => {
    if (!files.length) return;
    setDropErr(null);
    try {
      const paths = await Promise.all(files.map(saveDroppedFile));
      addAttachments(paths);
      ref.current?.focus();
    } catch (err) {
      setDropErr(`Couldn't attach the file: ${err}`);
    }
  };

  const addAgentProfile = async () => {
    const kind = accountKindFor(agentProvider) ?? "claude";
    const dir = await open({
      directory: true,
      title: kind === "codex" ? "Pick a Codex home (CODEX_HOME)" : "Pick a Claude profile folder (CLAUDE_CONFIG_DIR)",
    });
    if (typeof dir !== "string") return;
    const name = dir.split(/[\\/]/).filter(Boolean).pop() || "profile";
    const p = settingsStore.addProfile(name, dir, kind);
    controller.setAgentConfigDir(p.configDir);
    setPillMenu(null);
  };
  // A submitted command that looks like a server: we pause to offer running it as
  // a managed service (own port, non-blocking) instead of in the blocking shell.
  const [serverOffer, setServerOffer] = useState<string | null>(null);
  // Prose typed with the pill on Shell. zsh took "Is the PR approved? If not,
  // please don't merge it…" as a command once: the apostrophe
  // in "don't" left it waiting for a closing quote, with nothing on screen and
  // the block "running" for good. So a message-shaped line pauses for a choice
  // instead of going to the shell.
  const [proseOffer, setProseOffer] = useState<string | null>(null);

  const agent = mode === "agent";
  // The agent chat is never locked: you can always type. Sending while a turn is
  // in flight takes over — it cancels the running turn (orchestrated or not) and
  // runs your message instead (see ShellController.runAgent).
  const prov = PROVIDERS.find((p) => p.value === agentProvider) ?? PROVIDERS[0];
  // Local (Ollama) models are the user's ACTUALLY installed ones (live), not a
  // hardcoded list; every other provider uses its curated set.
  const ollama = useOllamaModels();
  const models =
    agentProvider === "acp-ollama"
      ? ollamaModelOptions(ollama.models)
      : modelsFor(agentProvider);
  // What each control in the status row reads: the value in force, never the
  // word "default". The account's and project's Claude settings say what a tab
  // with nothing picked runs on; one read when the tab's account changes.
  const liveModel = controller.getSnapshot().agentLiveModel;
  const providerName = prov.label.replace(" (ACP)", "");
  const [cli, setCli] = useState<{ model: string | null; effort: string | null } | null>(null);
  const claudeTab = agent && agentProvider === "claude";
  useEffect(() => {
    setCli(null);
    if (!claudeTab) return;
    let live = true;
    invoke<{ model: string | null; effort: string | null }>("claude_compact_settings", { configDir: agentConfigDir, cwd })
      .then((s) => { if (live) setCli(s); })
      .catch(() => {});
    return () => { live = false; };
  }, [claudeTab, agentConfigDir, cwd]);
  const modelText = modelPillText(models, agentModel, liveModel, cli?.model, providerName, prettyModel);
  const effortText = effortPillText(EFFORT_LEVELS, agentEffort, cli?.effort);
  // The rows the menus mark "(default)": Settings' model for new tabs, else what
  // the CLI's settings pick. With one known, its row stands for "nothing picked".
  const defaultModel = aliasFor(models, settings.agent.model) ?? aliasFor(models, cli?.model);
  const defaultEffort = EFFORT_LEVELS.find((e) => e.value !== null && e.value === cli?.effort)?.value ?? null;
  const modeKey = isMac() ? "⌘J" : "Ctrl+J";

  // Keep focus in the input as state changes — except while the keyboard belongs
  // to the embedded terminal (full-screen app, or the user clicked in).
  useEffect(() => {
    if (!altScreen && !interacting) ref.current?.focus();
  }, [busy, altScreen, interacting, mode]);

  // Restore the caret after a completion rewrites the controlled value.
  useEffect(() => {
    if (pendingCursor.current != null && ref.current) {
      const p = pendingCursor.current;
      pendingCursor.current = null;
      ref.current.selectionStart = ref.current.selectionEnd = p;
    }
  }, [value]);

  // Auto-grow the input to fit its content (chat-style), so a long command is
  // never clipped. Caps at INPUT_MAX_PX, after which it scrolls internally.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, INPUT_MAX_PX)}px`;
  }, [value]);

  // Keep the highlighted completion in view.
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [menu?.index]);

  const setValueWithCaret = (newVal: string, caret: number) => {
    pendingCursor.current = caret;
    controller.setInput(newVal);
  };

  /** Splice `text` into the current line over the [ri, ri+rl) span. */
  const applyText = (text: string, ri: number, rl: number) => {
    const newVal = value.slice(0, ri) + text + value.slice(ri + rl);
    setValueWithCaret(newVal, ri + text.length);
  };

  const acceptMenu = (i: number) => {
    if (!menu) return;
    applyText(menu.items[i].t, menu.ri, menu.rl);
    setMenu(null);
  };

  const tokenAt = (line: string, cursor: number): string => {
    const left = line.slice(0, cursor);
    const m = left.match(/\S*$/);
    return m ? m[0] : "";
  };

  const doComplete = async () => {
    const el = ref.current;
    if (!el) return;
    const cursor = el.selectionStart ?? value.length;

    // In agent mode only complete path-like tokens (avoid command-name noise in prose).
    if (agent && !/[\\/.~]/.test(tokenAt(value, cursor))) return;

    const res = await requestCompletion(cwd, value, cursor);
    if (res.m.length === 0) return;
    if (res.m.length === 1) {
      applyText(res.m[0].t, res.ri, res.rl);
      return;
    }
    // Multiple: extend by the longest common prefix first (bash-like); if that
    // adds nothing, show the candidate menu.
    const lcp = longestCommonPrefix(res.m.map((x) => x.t));
    const span = value.slice(res.ri, res.ri + res.rl);
    if (lcp.length > span.length) {
      applyText(lcp, res.ri, res.rl);
      return;
    }
    setMenu({ items: res.m, index: 0, ri: res.ri, rl: res.rl });
  };

  /** Run `v` as a normal blocking shell command. */
  const runShell = (v: string) => {
    history.push(v);
    setServerOffer(null);
    setProseOffer(null);
    controller.submit(v);
  };

  /** Run `v` as an OctoShell-managed service: own port, own logs, non-blocking —
   *  so a dev server never wedges the shell (or, when an agent does it, the turn). */
  const runManaged = (v: string) => {
    history.push(v);
    setServerOffer(null);
    controller.clearInput();
    const name = controller.displayName || cwd.split(/[\\/]/).filter(Boolean).pop() || "service";
    void serviceStore.start({ name, cwd, command: v });
  };

  const submit = (now = false) => {
    // Attachment paths ride along after the typed text (quoted if they contain
    // spaces), then the chips are cleared.
    const atts = attachments.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
    const compose = (base: string) => (atts ? (base ? `${base} ${atts}` : atts) : base);
    if (agent) {
      const composed = compose(value);
      if (!composed.trim()) return;
      history.push(value);
      controller.markReveal();
      controller.runAgent(composed, now ? { now: true } : undefined);
      setAttachments([]);
      return;
    }
    if (busy) {
      controller.sendRaw(value + "\r"); // answer a running command's prompt
      controller.clearInput();
      return;
    }
    const v = compose(value.trim()).trim();
    if (!v) return;
    // Hybrid detection: a server command pauses for the managed-vs-plain choice.
    if (isServerCommand(v)) {
      setServerOffer(v);
      return;
    }
    if (looksLikeProse(v)) {
      setProseOffer(v);
      return;
    }
    controller.markReveal();
    runShell(v);
    setAttachments([]);
  };
  const sendProseToAgent = (v: string) => {
    setProseOffer(null);
    controller.setMode("agent");
    controller.runAgent(v);
    setAttachments([]);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Completion menu navigation takes precedence while it's open.
    if (menu) {
      if (e.key === "Tab") {
        e.preventDefault();
        const d = e.shiftKey ? -1 : 1;
        setMenu({ ...menu, index: (menu.index + d + menu.items.length) % menu.items.length });
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenu({ ...menu, index: (menu.index + 1) % menu.items.length });
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenu({ ...menu, index: (menu.index - 1 + menu.items.length) % menu.items.length });
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        acceptMenu(menu.index);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMenu(null);
        return;
      }
      // Any other key dismisses the menu and is handled normally.
      setMenu(null);
    }

    // Tab completes what's before the cursor. With nothing there, and always with
    // Shift, it moves focus like anywhere else, so the keyboard can leave the box
    // for the status line and the orchestrator column.
    if (e.key === "Tab") {
      const cursor = e.currentTarget.selectionStart ?? value.length;
      if (e.shiftKey || !value.slice(0, cursor).trim()) return;
      e.preventDefault();
      void doComplete();
      return;
    }
    // While the agent works, Enter queues a message for its next step. As in the
    // CLI, Ctrl+Enter (or Cmd+Enter) has it read the message now: on an empty
    // input it sends the queue, with text it sends that text. Shift+Enter is
    // always a new line.
    const queued = agent && agentBusy && controller.hasQueued();
    // With Ctrl or Cmd held too it's still a new line, which WebKit won't type
    // by itself.
    if (e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.currentTarget.setRangeText("\n", e.currentTarget.selectionStart, e.currentTarget.selectionEnd, "end");
      controller.setInput(e.currentTarget.value);
    } else if (e.key === "Enter" && queued && !value.trim() && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendNow();
    } else if (e.key === "Enter" && agent && agentBusy && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit(true);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if (e.key === "c" && e.ctrlKey && !window.getSelection()?.toString()) {
      e.preventDefault();
      controller.interrupt();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      history.onArrow(e, value, (v) => controller.setInput(v));
    }
  };

  // The tab's controls, drawn at the left of the status row under the box. Each
  // reads the value in force and opens its menu in place, so it says both what
  // it is and what it's set to. The menus share one slot, as before.
  const seg = "shrink-0 whitespace-nowrap rounded-sm px-1 hover:bg-edge hover:text-gray-200 focus-visible:text-gray-200";
  const controls = (
    <>
      {agent && agentProvider === "claude" && agentMcp.length > 0 && (
        <>
          <Dot />
          <McpChip controller={controller} problems={agentMcp} open={pillMenu === "mcp"} onToggle={() => togglePill("mcp")} />
        </>
      )}
      {agent && agentProvider === "claude" && agentMcp.length === 0 && (
        <>
          <Dot />
          <McpServersChip
            controller={controller}
            running={agentMcpServers}
            open={pillMenu === "mcpServers"}
            onToggle={() => togglePill("mcpServers")}
          />
        </>
      )}

      {agent && (
        <>
          <Dot />
          <div className="relative shrink-0">
            <button
              onClick={() => togglePill("model")}
              aria-haspopup="menu"
              aria-expanded={modelMenu}
              title={`Model, on ${providerName}. Applies from the next turn.`}
              className={`${seg} block max-w-[14rem] truncate`}
            >
              {modelText}
            </button>
            {modelMenu && (
              <div
                role="menu"
                className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel py-1 text-xs shadow-lg"
                style={{ minWidth: "12rem" }}
              >
                <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-muted">{providerName}</div>
                {models.filter((m) => m.value !== null || !defaultModel).map((m) => {
                  const isDefault = m.value === (defaultModel ?? null);
                  const on = m.value === agentModel || (!agentModel && isDefault);
                  return (
                    <button
                      key={m.label}
                      role="menuitem"
                      // The CLI's own default stays unpicked, so the tab follows it.
                      onClick={() => { controller.setAgentModel(isDefault && !settings.agent.model ? null : m.value); setPillMenu(null); }}
                      className={`flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left hover:bg-edge ${on ? "text-accent" : "text-gray-200"}`}
                    >
                      <span>{m.value === null ? (liveModel ? prettyModel(liveModel) : "Automatic") : m.label}{isDefault && " (default)"}</span>
                      {on && <Icon name="check" className="h-3 w-3" />}
                    </button>
                  );
                })}
                {/* The agent CLI behind the tab: native CLIs and ACP adapters. */}
                {[
                  { header: "Native CLI", items: PROVIDERS.filter((p) => !isAcp(p.value)) },
                  { header: "ACP agents", items: PROVIDERS.filter((p) => isAcp(p.value)) },
                ].map((sec) => (
                  <div key={sec.header} className="mt-1 border-t border-edge pt-1">
                    <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-muted">{sec.header}</div>
                    {sec.items.map((p) => (
                      <button
                        key={p.value}
                        role="menuitem"
                        onClick={() => { controller.setAgentProvider(p.value); setPillMenu(null); }}
                        className={`flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left hover:bg-edge ${
                          p.value === agentProvider ? "text-accent" : "text-gray-200"
                        }`}
                      >
                        {p.label.replace(" (ACP)", "")}
                        {p.value === agentProvider && <Icon name="check" className="h-3 w-3" />}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* Model and effort are what the next turn runs on, so effort goes last: the
          work panel keeps 480 px at every window size, which this always fits. */}
      {agent && supportsEffort(agentProvider) && (
        <span className="contents @max-[22rem]:hidden">
          <Dot />
          <div className="relative">
            <button
              onClick={() => togglePill("effort")}
              aria-haspopup="menu"
              aria-expanded={effortMenu}
              title="How hard the agent thinks. Applies from the next turn."
              className={seg}
            >
              {effortText}
            </button>
            {effortMenu && (
              <div role="menu" className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel py-1 text-xs shadow-lg" style={{ minWidth: "9rem" }}>
                {EFFORT_LEVELS.filter((e) => e.value !== null || !defaultEffort).map((e) => {
                  const isDefault = e.value === defaultEffort;
                  const on = e.value === agentEffort || (!agentEffort && isDefault);
                  return (
                    <button
                      key={e.label}
                      role="menuitem"
                      onClick={() => { controller.setAgentEffort(isDefault ? null : e.value); setPillMenu(null); }}
                      className={`flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left hover:bg-edge ${on ? "text-accent" : "text-gray-200"}`}
                    >
                      <span>{e.value === null ? "Automatic" : e.label}{isDefault && " (default)"}</span>
                      {on && <Icon name="check" className="h-3 w-3" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </span>
      )}

      {agent && supportsProfile(agentProvider) && (
        <span className="contents @max-[36rem]:hidden">
          <Dot />
          <div className="relative">
            <button
              onClick={() => togglePill("profile")}
              aria-haspopup="menu"
              aria-expanded={profileMenu}
              title={`Account: ${agentConfigDir || "the home folder's login"}. Applies from the next turn.`}
              className={`${seg} block max-w-[9rem] truncate`}
            >
              {agentProfileName}
            </button>
            {profileMenu && (
              <div role="menu" className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel py-1 text-xs shadow-lg" style={{ minWidth: "11rem" }}>
                <button
                  role="menuitem"
                  onClick={() => { controller.setAgentConfigDir(null); setPillMenu(null); }}
                  className={`flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left hover:bg-edge ${!agentConfigDir ? "text-accent" : "text-gray-200"}`}
                >
                  Default (home)
                  {!agentConfigDir && <Icon name="check" className="h-3 w-3" />}
                </button>
                {profilesFor(settings.profiles, agentProvider).map((p) => (
                  <button
                    key={p.id}
                    role="menuitem"
                    onClick={() => { controller.setAgentConfigDir(p.configDir); setPillMenu(null); }}
                    title={p.configDir}
                    className={`flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left hover:bg-edge ${p.configDir === agentConfigDir ? "text-accent" : "text-gray-200"}`}
                  >
                    <span className="truncate">{p.name}</span>
                    {p.configDir === agentConfigDir && <Icon name="check" className="h-3 w-3" />}
                  </button>
                ))}
                <button role="menuitem" onClick={() => void addAgentProfile()} className="mt-1 w-full border-t border-edge px-2.5 pb-1 pt-1.5 text-left text-accent hover:bg-edge">
                  + Add {accountKindFor(agentProvider) === "codex" ? "Codex" : "Claude"} account…
                </button>
              </div>
            )}
          </div>
        </span>
      )}

      {agent && (agentProvider === "claude" || isAcp(agentProvider)) && (
        <>
          <Dot />
          <button
            onClick={() => controller.setAgentApproval(!agentApproval)}
            title={agentApproval
              ? "Ask: the agent waits for your OK before each command it runs and each file it edits or writes (Bash, Edit, Write). Click for Auto, where it does them without asking."
              : "Auto: the agent runs commands and edits files without asking you. Click for Ask, where it waits for your OK before each one."}
            className={`${seg} ${agentApproval ? "text-amber-300" : ""}`}
          >
            {agentApproval ? "Ask" : "Auto"}
          </button>
        </>
      )}
    </>
  );

  return (
    <div
      ref={barRef}
      onDragOver={(e) => {
        if (!dragHasFiles(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDropping(true);
      }}
      onDragLeave={(e) => {
        // Ignore the leave events fired while crossing child elements.
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDropping(false);
      }}
      onDrop={(e) => void onDrop(e)}
      onPaste={onPaste}
      className={`border-t bg-transparent px-3 pb-2 pt-1.5 transition-colors ${
        dropping ? "border-accent bg-accent/5" : "border-edge"
      }`}
    >
      {/* The agent's live reasoning, opened from the "thinking" toggle on the
          prompt box's top edge. Above the row rather than below it so it grows away
          from the composer instead of shoving it down the screen mid-sentence. */}
      {agent && agentBusy && thoughtOpen && agentThought && (
        <div className="mb-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-edge/70 bg-card px-2 py-1.5 text-[11px] leading-relaxed text-muted">
          {agentThought}
        </div>
      )}

      {serverOffer && (
        <div className="mb-1.5 flex flex-wrap items-center gap-2 rounded-sm border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-sky-200"><Icon name="server" className="h-3 w-3" />Looks like a server — run it managed (own port, own logs)?</span>
          <button
            onClick={() => runManaged(serverOffer)}
            className="rounded-sm bg-sky-500/30 px-1.5 py-0.5 text-sky-100 hover:bg-sky-500/40"
          >
            Yes, managed
          </button>
          <button
            onClick={() => runShell(serverOffer)}
            className="rounded-sm border border-edge px-1.5 py-0.5 text-muted hover:bg-edge hover:text-gray-200"
          >
            Run normally
          </button>
          <button
            onClick={() => setServerOffer(null)}
            title="Cancel"
            className="ml-auto text-muted hover:text-gray-200"
          >
            <Icon name="x" className="h-3 w-3" />
          </button>
        </div>
      )}

      {proseOffer && (
        <div className="mb-1.5 flex flex-wrap items-center gap-2 rounded-sm border border-accent/40 bg-accent/10 px-2 py-1 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-gray-200"><Icon name="messages-square" className="h-3 w-3" />This reads like a message, and the pill is on Shell. Send it to the agent?</span>
          <button
            onClick={() => sendProseToAgent(proseOffer)}
            className="rounded-sm bg-accent/30 px-1.5 py-0.5 text-gray-100 hover:bg-accent/40"
          >
            Send to agent
          </button>
          <button
            onClick={() => runShell(proseOffer)}
            className="rounded-sm border border-edge px-1.5 py-0.5 text-muted hover:bg-edge hover:text-gray-200"
          >
            Run in shell anyway
          </button>
          <button
            onClick={() => setProseOffer(null)}
            title="Cancel"
            className="ml-auto text-muted hover:text-gray-200"
          >
            <Icon name="x" className="h-3 w-3" />
          </button>
        </div>
      )}

      {dropErr && (
        <div className="mb-1.5 flex items-center gap-2 rounded-sm border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-300">
          <span className="flex-1">{dropErr}</span>
          <button onClick={() => setDropErr(null)} title="Dismiss" className="text-red-300/70 hover:text-red-200">
            <Icon name="x" className="h-3 w-3" />
          </button>
        </div>
      )}

      {agent && agentBusy && controller.hasQueued() && sendNowUses < 3 && (
        <div className="mb-1.5 text-[11px] text-muted">
          Queued: the agent reads it at its next step. Press {keyText(SEND_NOW_KEYS, isMac() ? "mac" : "other")} to have it read it now.
        </div>
      )}
      {attachments.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {attachments.map((p, i) => (
            <span
              key={`${p}-${i}`}
              className="flex items-center gap-1 rounded-sm border border-edge bg-card px-1.5 py-0.5 text-[11px] text-gray-200"
            >
              <Icon name="paperclip" className="h-3 w-3" />
              <span className="max-w-[160px] truncate" title={p}>{p.split(/[\\/]/).pop() || p}</span>
              <button
                onClick={() => setAttachments((a) => a.filter((_, j) => j !== i))}
                title="Remove"
                className="text-muted hover:text-red-300"
              >
                <Icon name="x" className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* pt-3: room for the mode mark and the turn's state, which reach 12 px
          above the box, so they never cover the line or a chip over it. */}
      <div className="relative pt-3">
        {menu && (
          <ul className="absolute bottom-full left-0 z-20 mb-1 max-h-60 w-full overflow-auto rounded-lg border border-edge bg-panel shadow-lg">
            {menu.items.map((it, i) => (
              <li
                key={`${it.t}-${i}`}
                ref={i === menu.index ? selectedRef : undefined}
                onMouseDown={(e) => { e.preventDefault(); acceptMenu(i); }}
                className={`flex cursor-pointer items-center gap-2 px-2 py-1 text-xs ${
                  i === menu.index ? "bg-accent/30 text-accent" : "text-gray-200 hover:bg-edge"
                }`}
              >
                <span className="flex-1 truncate font-mono">{it.l || it.t}</span>
                <span className="shrink-0 text-[10px] text-muted">{kindLabel(it.k)}</span>
              </li>
            ))}
          </ul>
        )}

        {/* The box keeps its whole width for text: the mode mark sits in a cut
            on the top edge's left (click it to switch Shell and Agent), the
            turn's state in one on its right, attach and dictate in one on the
            bottom edge (rounds 13, 15). */}
        <div
          className={`relative flex rounded-lg border bg-card px-3 pb-4 pt-3.5 ${
            agent ? "border-accent/90 focus-within:border-accent" : "border-edge focus-within:border-accent/60"
          }`}
          style={{ "--cut-in": "var(--color-card)", "--cut-out": "var(--color-card)" } as React.CSSProperties}
        >
          <div className="edge-cut-top absolute left-3 flex items-center px-1.5">
            <button
              onClick={() => controller.setMode(agent ? "shell" : "agent")}
              title={agent ? `Agent mode. Click or ${modeKey} for Shell. Enter sends, Shift+Enter adds a line, Tab completes a path.` : `Shell mode. Click or ${modeKey} for Agent. Enter runs, Shift+Enter adds a line, Tab completes.`}
              aria-label={agent ? "Agent" : "Shell"}
              style={{ color: adapt(agent ? AGENT_HEX : SHELL_HEX, TEXT_CONTRAST) }}
              className={`${NEON_TILE} h-6 w-6`}
            >
              <Icon name={agent ? "agent" : "shell"} className="h-4 w-4" />
            </button>
          </div>
          {/* What's running sits on the box's top edge, so nothing above the
              box appears or moves when a turn or a command starts. */}
          {(agent ? agentBusy : altScreen || interacting || busy) && (
            <div className="edge-cut-top absolute right-3 flex max-w-[75%] items-center gap-2 px-1.5 text-[11px] leading-5 text-muted">
              {agent ? (
                <>
                  <span className="min-w-0 truncate">
                    <AgentVitals
                      label={prov.label}
                      startedAt={agentStartedAt ?? Date.now()}
                      lastEventAt={agentLastEventAt}
                      activity={agentActivity}
                      onNudge={() => controller.nudge()}
                    />
                  </span>
                  {/* The reasoning itself, when the provider streams it. Folded
                      away by default: long, and working-out rather than an answer. */}
                  {agentThought && (
                    <button
                      onClick={() => setThoughtOpen((o) => !o)}
                      title="Show what the agent is reasoning about"
                      className="inline-flex shrink-0 items-center gap-0.5 hover:text-gray-200"
                    >
                      <Icon name="chevron-right" className={`h-3 w-3 transition-transform ${thoughtOpen ? "rotate-90" : ""}`} /> thinking
                    </button>
                  )}
                  <button
                    onClick={() => controller.stop()}
                    title="Stop the agent (also releases the orchestrator's live-watch hold)"
                    className="shrink-0 rounded-sm border border-red-400/50 bg-red-500/15 px-1.5 font-medium text-red-300 hover:bg-red-500/25"
                  >
                    Stop
                  </button>
                </>
              ) : altScreen || interacting ? (
                <span className="text-accent">click for a new command</span>
              ) : (
                <>
                  <span className="text-yellow-400">running…</span>
                  <button
                    onClick={() => void controller.killCommand()}
                    title="Kill the running command (use when Ctrl+C won't stop it, e.g. a dev server)"
                    className="shrink-0 rounded-sm border border-red-400/50 bg-red-500/15 px-1.5 font-medium text-red-300 hover:bg-red-500/25"
                  >
                    Kill
                  </button>
                </>
              )}
            </div>
          )}
          <textarea
            ref={ref}
            rows={5}
            value={value}
            onChange={(e) => { setMenu(null); controller.setInput(e.target.value); }}
            onKeyDown={onKeyDown}
            // While the completion menu is open, Escape closes it before any
            // panel or menu around the input (see useDismiss).
            data-own-escape={menu ? "" : undefined}
            spellCheck={false}
            placeholder={agent ? (agentBusy ? "Queue a message for the agent…" : "Ask the agent…") : "Type a command…"}
            className="max-h-[364px] min-h-[5.6rem] flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-relaxed text-gray-100 caret-accent outline-hidden placeholder:text-muted"
            autoFocus
          />
          <div className="edge-cut-bottom absolute right-3 flex items-center gap-1.5 px-1.5">
            {/* Attach a file: its path rides along as an attachment chip. */}
            <button
              onClick={() => void pickFiles()}
              title="Attach a file (path)"
              aria-label="Attach a file (path)"
              style={{ color: adapt(ATTACH_HEX, TEXT_CONTRAST) }}
              className={`${NEON_TILE} h-7 w-7`}
            >
              <Icon name="paperclip" className="h-4 w-4" />
            </button>
            {/* Speech-to-text: dictate into the input. */}
            <button
              onClick={dictation.toggle}
              title={
                dictation.error ??
                (dictation.thinking
                  ? "Transcribing what you said…"
                  : dictation.recording
                  ? "Stop dictation"
                  : "Dictate (speech-to-text)")
              }
              aria-label="Dictate (speech-to-text)"
              style={{ color: adapt(MIC_HEX, TEXT_CONTRAST) }}
              className={`${NEON_TILE} h-7 w-7 ${
                dictation.recording ? "animate-pulse opacity-100 ring-2 ring-pink-400" : ""
              } ${dictation.thinking ? "animate-pulse opacity-100 ring-2 ring-accent" : ""} ${
                dictation.error ? "opacity-100 ring-2 ring-red-400" : ""
              }`}
            >
              <Icon name="mic" className="h-4 w-4" />
            </button>
          </div>
        </div>
        {/* Room for the tools' cut, which reaches 14 px under the box. */}
        <div className="pt-2.5">
          <StatusRow controller={controller} controls={controls} />
        </div>
      </div>
    </div>
  );
}

/** The input's marks keep the colours of the old picture tiles, which people
 *  know them by: Shell blue, Agent purple, attach cyan, dictate pink. Each is
 *  held at text contrast so it still reads on the light themes. */
export const SHELL_HEX = "#38bdf8";
export const AGENT_HEX = "#a855f7";
export const ORCHESTRATOR_HEX = "#f472b6";
export const ATTACH_HEX = "#22d3ee";
export const MIC_HEX = "#e879f9";
/** A neon tile in its text colour, as the old pictures were: a solid border, a
 *  soft glow round the tile and the glyph, and a tint mixed onto the field's
 *  colour (--cut-in) so the tile is opaque where it crosses the box's border.
 *  Static shadows, nothing animates. Size it at the call. */
export const NEON_TILE =
  "grid shrink-0 place-items-center rounded-md border border-current bg-[color-mix(in_oklab,currentColor_12%,var(--cut-in))] shadow-[0_0_6px_color-mix(in_oklab,currentColor_45%,transparent)] transition-colors hover:bg-[color-mix(in_oklab,currentColor_24%,var(--cut-in))] [&>svg]:drop-shadow-[0_0_2px_currentColor]";

/** The separator between two parts of the status row. */
const Dot = () => <span className="text-muted" aria-hidden>·</span>;
