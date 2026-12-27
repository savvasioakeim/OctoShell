import { useEffect, useId, useRef, useState } from "react";
import type { Mode, ShellController } from "../shell/ShellController";
import { matchCommands, type McpServer } from "../agents/slash";
import { OptionList } from "./OptionList";
import { kindLabel, longestCommonPrefix, requestCompletion, type CMatch } from "../shell/completion";
import { written } from "../shell/suggest";
import { useSuggestion } from "./useSuggestion";
import { PROVIDERS, EFFORT_LEVELS, configDirEnvFor, modelsFor, supportsProfile, supportsEffort, isAcp, steers, type AgentProvider } from "../agents/providers";
import { useOllamaModels, ollamaModelOptions } from "../agents/ollamaModels";
import { isServerCommand } from "../projects/stacks";
import { serviceStore } from "../services/serviceStore";
import { profilesFor, settingsStore, useSettings } from "../settings/settingsStore";
import { open } from "@tauri-apps/plugin-dialog";
import type { QueuedPrompt } from "../agents/promptQueue";
import { hasModKey, isWindows, modKeyLabel } from "../platform/platform";
import { dragHasFiles, filesFromDrop, filesFromPaste, saveDroppedFile } from "../util/drop";
import { KEY } from "../util/persist";
import { NOT_BROWSING, historyItems, remember, step } from "../util/promptHistory";
import { useDismiss } from "../util/useDismiss";
import { ContextMeter, LimitsMeter, McpMeter, fmtTokens } from "./StatusMeters";
import { useDictation } from "../voice/useDictation";
import { Neon } from "../ui/Neon";
import shellIcon from "../assets/shell.png";
import agentIcon from "../assets/agent.png";
import attachIcon from "../assets/attach.png";
import micIcon from "../assets/mic.png";
import { AccountIcon, ApproveIcon, AttachIcon, AutoIcon, CheckIcon, CloseIcon, CommentsIcon, DownIcon, EffortIcon, FolderIcon, KeyboardIcon, MicIcon, ModelIcon, NewSessionIcon, RightIcon, ServerIcon, ShellModeIcon, StopIcon, TokensIcon } from "../ui/icons";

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
  /** The task that just ended is being checked, with this command. */
  agentChecking: { command: string } | null;
  /** The in-flight turn was dispatched by the orchestrator (not the user typing). */
  agentOrchestrated: boolean;
  /** Messages waiting for that turn to end. */
  agentQueue: readonly QueuedPrompt[];
  /** Selected agent model (null = CLI default). */
  agentModel: string | null;
  agentEffort: string | null;
  agentThought: string;
  /** Which agent CLI drives this project. */
  agentProvider: AgentProvider;
  /** Codex does one task here, in place of the project's own agent. */
  agentLent: boolean;
  /** Selected Claude Code profile dir for this agent (null = home default). */
  agentConfigDir: string | null;
  /** Cumulative token usage for this session's agent (null if unavailable). */
  agentTokens: { input: number; output: number; costUsd: number } | null;
  /** Latest context-window occupancy (used / window). */
  agentContext: { used: number; window: number } | null;
  agentSessionId: string | null;
  agentMcp: McpServer[];
  agentInTerminal: boolean;
  /** True when billing per-token (API key) — then cost ($) is shown. */
  agentApiKey: boolean;
  /** Per-tool approval mode (Claude only). */
  agentApproval: boolean;
}


interface MenuState {
  items: CMatch[];
  index: number;
  ri: number;
  rl: number;
  /** These are slash commands, not completions of a path or a shell word. */
  commands?: true;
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
 * inserted inline, otherwise a candidate menu opens. In shell mode the rest of the
 * command shows faintly as you type, and Tab takes it. Shift+Enter inserts a newline, Ctrl+C interrupts, ↑/↓
 * navigate history (or the completion menu when open). While the agent works,
 * Enter queues the message and Ctrl/⌘+Enter interrupts, or the other way round
 * (Settings → Workspace & Git).
 */
export function InputBar({ controller, cwd, busy, value, altScreen, interacting, mode, agentBusy, agentChecking, agentQueue, agentModel, agentEffort, agentThought, agentProvider, agentLent, agentConfigDir, agentTokens, agentContext, agentSessionId, agentApiKey, agentMcp, agentInTerminal, agentApproval }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCursor = useRef<number | null>(null);
  const historyKey = KEY.history(controller.sessionId, mode);
  const browse = useRef(NOT_BROWSING);
  useEffect(() => {
    browse.current = NOT_BROWSING;
  }, [historyKey]);
  const record = (text: string) => {
    remember(historyKey, text);
    browse.current = NOT_BROWSING;
  };
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuId = useId();
  // The agent menus share ONE open slot: opening any of them closes whichever
  // was open, instead of stacking the menus on top of each other. The setters
  // keep the useState shape (a boolean or an updater) so every call site stays.
  type PickerMenu = "model" | "effort" | "provider" | "profile" | "context" | "limits" | "mcp";
  const [openMenu, setOpenMenu] = useState<PickerMenu | null>(null);
  const pickerSetter = (name: PickerMenu) => (v: boolean | ((open: boolean) => boolean)) =>
    setOpenMenu((cur) => {
      const next = typeof v === "function" ? v(cur === name) : v;
      return next ? name : cur === name ? null : cur;
    });
  const modelMenu = openMenu === "model";
  const setModelMenu = pickerSetter("model");
  const effortMenu = openMenu === "effort";
  const setEffortMenu = pickerSetter("effort");
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const providerMenu = openMenu === "provider";
  const setProviderMenu = pickerSetter("provider");
  const profileMenu = openMenu === "profile";
  const setProfileMenu = pickerSetter("profile");
  const settings = useSettings();
  const accounts = profilesFor(settings.profiles, agentProvider);
  const agentProfileName = !agentConfigDir ? "Default" : accounts.find((p) => p.configDir === agentConfigDir)?.name ?? agentConfigDir.split(/[\\/]/).filter(Boolean).pop();

  const barRef = useRef<HTMLDivElement>(null);
  useDismiss(openMenu !== null, barRef, () => setOpenMenu(null));
  const meter = (name: PickerMenu) => ({ open: openMenu === name, onToggle: () => pickerSetter(name)((o) => !o) });
  const [copied, setCopied] = useState(false);
  const copyPath = () => {
    if (!cwd) return;
    void navigator.clipboard.writeText(cwd);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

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

  // Speech-to-text: dictate into the input, through the webview's own Web
  // Speech API — see useDictation, which the QA notes share.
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
  const onPaste = (e: React.ClipboardEvent) => {
    const files = filesFromPaste(e.clipboardData);
    if (!files.length) return; // text: the input takes it as usual
    e.preventDefault();
    void attachFiles(files);
  };
  // How many batches are still being written. Sending waits for them: the
  // message would go without the picture it is about.
  const [attaching, setAttaching] = useState(0);
  const attachFiles = async (files: File[]) => {
    if (!files.length) return;
    setDropErr(null);
    setAttaching((n) => n + 1);
    try {
      const paths = await Promise.all(files.map(saveDroppedFile));
      addAttachments(paths);
      ref.current?.focus();
    } catch (err) {
      setDropErr(`Couldn't attach the file: ${err}`);
    } finally {
      setAttaching((n) => n - 1);
    }
  };

  const addAgentProfile = async () => {
    const dir = await open({ directory: true, title: `Pick a profile folder (${configDirEnvFor(agentProvider)})` });
    if (typeof dir !== "string") return;
    const name = dir.split(/[\\/]/).filter(Boolean).pop() || "profile";
    const p = settingsStore.addProfile(name, dir, agentProvider);
    controller.setAgentConfigDir(p.configDir);
    setProfileMenu(false);
  };
  // A submitted command that looks like a server: we pause to offer running it as
  // a managed service (own port, non-blocking) instead of in the blocking shell.
  const [serverOffer, setServerOffer] = useState<string | null>(null);

  const agent = mode === "agent";
  // The agent chat is never locked: you can always type. A message sent while a
  // turn is in flight waits for it, or ends it (see ShellController.runAgent).
  const enterQueues = settings.workspace.whileAgentWorks !== "interrupt";
  const waiting = agentQueue.filter((q) => !q.held).length;
  const prov = PROVIDERS.find((p) => p.value === agentProvider) ?? PROVIDERS[0];
  // Local (Ollama) models are the user's ACTUALLY installed ones (live), not a
  // hardcoded list; every other provider uses its curated set.
  const ollama = useOllamaModels();
  const models =
    agentProvider === "acp-ollama"
      ? ollamaModelOptions(ollama.models)
      : modelsFor(agentProvider);
  const modelLabel = models.find((m) => m.value === agentModel)?.label ?? "Default";
  const effortLabel = EFFORT_LEVELS.find((e) => e.value === agentEffort)?.label ?? "Default";

  // Keep focus in the input as state changes — except while the keyboard belongs
  // to the embedded terminal (full-screen app, or the user clicked in).
  useEffect(() => {
    if (!altScreen && !interacting) ref.current?.focus();
  }, [busy, altScreen, interacting, mode]);

  useEffect(() => {
    controller.focusInput = () => ref.current?.focus();
    return () => { controller.focusInput = null; };
  }, [controller]);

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

  /** The slash commands for what is typed, or null when it is not one. */
  const commandMenu = (typed: string): MenuState | null => {
    if (!agent || agentProvider !== "claude") return null;
    const found = matchCommands(typed, controller.agentCommands);
    if (!found.length) return null;
    return { items: found.map((c) => ({ t: c.name, l: c.name, k: c.what })), index: 0, ri: 0, rl: typed.length, commands: true };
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
    // Something was typed while it looked.
    if (ref.current?.value !== value) return;
    if (res.m.length === 0) return;
    if (!agent) {
      const typed = value.slice(res.ri, res.ri + res.rl);
      res.m = res.m.map((x) => ({ ...x, t: written(value, res.ri, typed, x) }));
      // A folder that is written in full goes on into it.
      const [only] = res.m;
      if (res.m.length === 1 && only.t === typed && only.k === "ProviderContainer" && !/[\\/'"]$/.test(typed)) only.t += isWindows() ? "\\" : "/";
    }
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

  const suggestion = useSuggestion(agent || busy || menu || value.includes("\n") ? null : value, cwd, historyItems(historyKey));

  /** Run `v` as a normal blocking shell command. */
  const runShell = (v: string) => {
    record(v);
    setServerOffer(null);
    controller.submit(v);
  };

  /** Run `v` as an OctoShell-managed service: own port, own logs, non-blocking —
   *  so a dev server never wedges the shell (or, when an agent does it, the turn). */
  const runManaged = (v: string) => {
    record(v);
    setServerOffer(null);
    controller.setInput("");
    const name = controller.displayName || cwd.split(/[\\/]/).filter(Boolean).pop() || "service";
    void serviceStore.start({ name, cwd, command: v, ask: true });
  };

  /** Put a waiting message back in the input, before whatever is typed there. */
  const editQueued = (id: string) => {
    const text = controller.unqueue(id);
    if (text === null) return;
    controller.setInput(value.trim() ? `${text}\n\n${value}` : text);
    ref.current?.focus();
  };

  /** `other`: the modifier was held, which does what plain Enter doesn't. */
  const submit = (other = false) => {
    if (attaching) return;
    // Attachment paths ride along after the typed text (quoted if they contain
    // spaces), then the chips are cleared.
    const atts = attachments.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
    const compose = (base: string) => (atts ? (base ? `${base} ${atts}` : atts) : base);
    if (agent) {
      const composed = compose(value);
      if (!composed.trim()) {
        // Nothing typed: the modifier sends the first waiting message.
        if (other && agentQueue.length) controller.sendQueued(agentQueue[0].id);
        return;
      }
      record(composed.trim());
      controller.runAgent(composed, { now: enterQueues === other });
      controller.setInput("");
      setAttachments([]);
      return;
    }
    if (busy) {
      controller.sendRaw(value + "\r"); // answer a running command's prompt
      controller.setInput("");
      return;
    }
    const v = compose(value.trim()).trim();
    if (!v) return;
    // Hybrid detection: a server command pauses for the managed-vs-plain choice.
    if (isServerCommand(v)) {
      setServerOffer(v);
      return;
    }
    runShell(v);
    setAttachments([]);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Completion menu navigation takes precedence while it's open.
    if (menu) {
      if (e.key === "Tab" && menu.commands) {
        e.preventDefault();
        acceptMenu(menu.index);
        return;
      }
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
      // A command typed in full is sent; one picked from the list is written first.
      if (e.key === "Enter" && !(menu.commands && menu.items[menu.index].t === value)) {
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

    const el = e.currentTarget;
    const atEnd = el.selectionStart === value.length && el.selectionEnd === value.length;
    const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
    if (suggestion && atEnd && plain && (e.key === "Tab" || e.key === "ArrowRight" || e.key === "End")) {
      e.preventDefault();
      setValueWithCaret(suggestion.value, suggestion.value.length);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      void doComplete();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit(hasModKey(e));
    } else if (e.key === "c" && e.ctrlKey && !window.getSelection()?.toString()) {
      e.preventDefault();
      controller.interrupt();
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const dir = e.key === "ArrowUp" ? "up" : "down";
      const to = step(dir, historyItems(historyKey), browse.current, value, e.currentTarget.selectionStart, !agent);
      if (!to) return;
      e.preventDefault();
      browse.current = to.browse;
      setValueWithCaret(to.value, to.value.length);
    }
  };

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
      className={`border-t bg-transparent px-3 py-2 transition-colors ${
        dropping ? "border-accent bg-accent/5" : "border-edge"
      }`}
    >
      {/* Controls: Shell/Agent switch · attach · TTS · agent options · path · status. */}
      {/* The agent's live reasoning, opened from the "thinking" toggle in the
          status row below. Above the row rather than below it so it grows away
          from the composer instead of shoving it down the screen mid-sentence. */}
      {agent && agentBusy && thoughtOpen && agentThought && (
        <div className="mb-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-edge/70 bg-card px-2 py-1.5 text-[11px] leading-relaxed text-muted">
          {agentThought}
        </div>
      )}

      <div className="relative mb-1 flex flex-wrap items-center gap-2 text-[11px] text-muted">
        {/* Shell ⇄ Agent switch — tinted to the active mode (blue / purple). */}
        <div
          className={`inline-flex h-6 shrink-0 items-center rounded-full border p-0.5 text-[11px] font-medium transition-colors ${
            agent ? "border-accent/40 bg-accent/10" : "border-sky-500/40 bg-sky-500/10"
          }`}
        >
          <button
            onClick={() => controller.setMode("shell")}
            className={`flex h-full items-center rounded-full px-2 transition-colors ${
              !agent ? "bg-sky-500/30 text-sky-100" : "text-muted hover:text-gray-200"
            }`}
          >
            <ShellIcon /> Shell
          </button>
          <button
            onClick={() => controller.setMode("agent")}
            className={`flex h-full items-center rounded-full px-2 transition-colors ${
              agent ? "bg-accent/30 text-accent" : "text-muted hover:text-gray-200"
            }`}
          >
            <AgentIcon /> Agent
          </button>
        </div>

        {/* Attach a file → its path rides along as an attachment chip. */}
        <button
          onClick={() => void pickFiles()}
          title="Attach a file (path)"
          className="shrink-0 rounded-md transition-opacity hover:opacity-80"
        >
          <Neon src={attachIcon} Icon={AttachIcon} tile className="h-6 w-6 rounded-md" />
        </button>
        {/* Speech-to-text — dictate into the input. */}
        <button
          onClick={dictation.toggle}
          title={
            dictation.error ??
            (dictation.recording ? "Stop dictation" : "Dictate (speech-to-text)")
          }
          className={`shrink-0 rounded-md transition-opacity hover:opacity-80 ${
            dictation.recording ? "ring-2 ring-pink-400 animate-pulse" : ""
          } ${dictation.error ? "ring-2 ring-red-400" : ""}`}
        >
          <Neon src={micIcon} Icon={MicIcon} tile className="h-6 w-6 rounded-md" />
        </button>


        {agent && agentLent && (
          <span className="rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-muted" title="The orchestrator gave this task to Codex. The project goes back to its own agent when it ends.">
            Codex, for this task
          </span>
        )}
        {agent && !agentLent && (
          <div data-menu className="relative">
            <button
              onClick={() => setProviderMenu((o) => !o)}
              title="Agent provider (CLI)"
              className="flex items-center gap-1 rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
            >
              {prov.label}
            </button>
            {providerMenu && (
              <div
                className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel shadow-xl"
                style={{ minWidth: "11rem" }}
              >
                {/* Native CLIs vs ACP adapters — two labelled sections, so it's
                    clear which integration path each agent runs on. */}
                {[
                  { header: "Native CLI", items: PROVIDERS.filter((p) => !isAcp(p.value)) },
                  { header: "ACP agents", items: PROVIDERS.filter((p) => isAcp(p.value)) },
                ].map((sec) => (
                  <div key={sec.header} className="border-b border-edge/60 py-1 last:border-b-0">
                    <div className="px-2.5 pb-0.5 pt-1 text-[9px] font-semibold uppercase tracking-widest text-muted">
                      {sec.header}
                    </div>
                    <ul>
                      {sec.items.map((p) => (
                        <li key={p.value}>
                          <button
                            onClick={() => { controller.setAgentProvider(p.value); setProviderMenu(false); }}
                            className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors ${
                              p.value === agentProvider
                                ? "bg-accent/15 font-medium text-accent"
                                : "text-gray-200 hover:bg-edge"
                            }`}
                          >
                            <span className="flex-1">{p.label.replace(" (ACP)", "")}</span>
                            {p.value === agentProvider && <CheckIcon />}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {agent && !agentLent && (
          <div data-menu className="relative">
            <button
              onClick={() => setModelMenu((o) => !o)}
              title="Agent model (applies from the next turn)"
              className="flex items-center gap-1 rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
            >
              <ModelIcon /> {modelLabel}
            </button>
            {modelMenu && (
              <ul
                className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel shadow-lg"
                style={{ minWidth: "8rem" }}
              >
                {models.map((m) => (
                  <li key={m.label}>
                    <button
                      onClick={() => { controller.setAgentModel(m.value); setModelMenu(false); }}
                      className={`flex w-full items-center justify-between px-2 py-1 text-left text-xs hover:bg-edge ${
                        m.value === agentModel ? "text-accent" : "text-gray-200"
                      }`}
                    >
                      {m.label}
                      {m.value === agentModel && <CheckIcon />}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {agent && !agentLent && supportsEffort(agentProvider) && (
          <div data-menu className="relative">
            <button
              onClick={() => setEffortMenu((o) => !o)}
              title="How hard the agent thinks (applies from the next turn)"
              className="flex items-center gap-1 rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
            >
              <EffortIcon /> {effortLabel}
            </button>
            {effortMenu && (
              <ul
                className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel shadow-lg"
                style={{ minWidth: "8rem" }}
              >
                {EFFORT_LEVELS.map((e) => (
                  <li key={e.label}>
                    <button
                      onClick={() => { controller.setAgentEffort(e.value); setEffortMenu(false); }}
                      className={`flex w-full items-center justify-between px-2 py-1 text-left text-xs hover:bg-edge ${
                        e.value === agentEffort ? "text-accent" : "text-gray-200"
                      }`}
                    >
                      {e.label}
                      {e.value === agentEffort && <CheckIcon />}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {agent && !agentLent && supportsProfile(agentProvider) && (
          <div data-menu className="relative">
            <button
              onClick={() => setProfileMenu((o) => !o)}
              title="Profile (account/config dir) — applies from the next turn"
              className="flex items-center gap-1 rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
            >
              <AccountIcon /> {agentProfileName}
            </button>
            {profileMenu && (
              <ul
                className="absolute bottom-full left-0 z-30 mb-1 overflow-hidden rounded-lg border border-edge bg-panel shadow-lg"
                style={{ minWidth: "11rem" }}
              >
                <li>
                  <button
                    onClick={() => { controller.setAgentConfigDir(null); setProfileMenu(false); }}
                    className={`flex w-full items-center justify-between px-2 py-1 text-left text-xs hover:bg-edge ${
                      !agentConfigDir ? "text-accent" : "text-gray-200"
                    }`}
                  >
                    Default (home)
                    {!agentConfigDir && <CheckIcon />}
                  </button>
                </li>
                {accounts.map((p) => (
                  <li key={p.id}>
                    <button
                      onClick={() => { controller.setAgentConfigDir(p.configDir); setProfileMenu(false); }}
                      title={p.configDir}
                      className={`flex w-full items-center justify-between px-2 py-1 text-left text-xs hover:bg-edge ${
                        p.configDir === agentConfigDir ? "text-accent" : "text-gray-200"
                      }`}
                    >
                      <span className="truncate">{p.name}</span>
                      {p.configDir === agentConfigDir && <CheckIcon />}
                    </button>
                  </li>
                ))}
                <li className="border-t border-edge">
                  <button
                    onClick={() => void addAgentProfile()}
                    className="w-full px-2 py-1 text-left text-xs text-accent hover:bg-edge"
                  >
                    + Add profile…
                  </button>
                </li>
              </ul>
            )}
          </div>
        )}

        {agent && (agentProvider === "claude" || isAcp(agentProvider)) && (
          <button
            onClick={() => controller.setAgentApproval(!agentApproval)}
            title={
              agentApproval
                ? "Approval: the agent asks before Bash/Edit/Write"
                : "Auto: the agent runs without approval"
            }
            className={`flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[11px] ${
              agentApproval
                ? "border-amber-400/50 bg-amber-500/15 text-amber-300"
                : "border-edge text-muted hover:bg-edge hover:text-gray-200"
            }`}
          >
            {agentApproval ? <><ApproveIcon /> Approve</> : <><AutoIcon /> Auto</>}
          </button>
        )}

        {agent && agentTokens && (agentTokens.input > 0 || agentTokens.output > 0) && (
          <span
            className="flex shrink-0 items-center gap-1 rounded-sm border border-edge px-1.5 py-0.5 text-[10px] text-muted"
            title="Session token totals (sent / received)"
          >
            <TokensIcon /> ↑{fmtTokens(agentTokens.input)} ↓{fmtTokens(agentTokens.output)}
            {/* Cost is meaningful only on per-token (API key) billing. */}
            {agentApiKey && agentTokens.costUsd > 0 && (
              <span className="text-accent">
                · ${agentTokens.costUsd.toFixed(agentTokens.costUsd < 1 ? 3 : 2)}
              </span>
            )}
          </span>
        )}
        {agent && agentContext && agentContext.used > 0 && agentContext.window > 0 && (
          <ContextMeter
            {...meter("context")}
            context={agentContext}
            canCompact={agentProvider === "claude"}
            idle={!!agentSessionId && !agentBusy}
            onCompact={() => {
              setOpenMenu(null);
              controller.runAgent("/compact");
              ref.current?.focus();
            }}
          />
        )}
        {/* Sits next to the occupancy meter on purpose: this button is what the
            meter makes you want when it climbs. Hidden until there IS a session
            to reset, so it can't imply an action that would do nothing. */}
        {agent && agentSessionId && !agentBusy && (
          <button
            onClick={() => controller.newAgentSession()}
            title="New agent session — the next task starts with an empty context window. Your visible history is kept."
            className="flex shrink-0 items-center gap-1 rounded-sm border border-edge px-1.5 py-0.5 text-[10px] text-muted hover:bg-edge hover:text-gray-200"
          >
            <NewSessionIcon /> New session
          </button>
        )}
        {agent && agentSessionId && !agentBusy && controller.canOpenInTerminal() && (
          <button
            onClick={() => controller.openInTerminal()}
            disabled={busy}
            title={busy ? "The terminal of this project is running a command." : "Carry on this conversation in Claude's own screen, in this project's terminal. Quit it there to come back."}
            className="shrink-0 rounded-sm border border-edge px-1.5 py-0.5 text-[10px] text-muted hover:bg-edge hover:text-gray-200 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
          >
            Open in terminal
          </button>
        )}
        {agent && (agentProvider === "acp-codex" || (agentProvider === "claude" && !agentApiKey)) && (
          <LimitsMeter {...meter("limits")} provider={agentProvider} configDir={agentConfigDir} sandboxed={settings.system.sandboxAgentCommands} />
        )}
        {agent && agentProvider === "claude" && (
          <McpMeter
            {...meter("mcp")}
            servers={agentMcp}
            busy={busy}
            canSignIn={(name) => controller.canSignInMcp(name)}
            onDrop={(name) => void controller.dropMcp(name)}
            onSignIn={(name) => {
              setOpenMenu(null);
              controller.signInMcp(name);
            }}
          />
        )}
        <span className="flex-1" />
        {agent ? (
          (agentBusy || agentChecking) && (
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-accent" title={agentBusy ? undefined : agentChecking?.command}>
                ● {agentBusy ? `${prov.label} is thinking…` : agentChecking?.command ? `Testing the work: ${agentChecking.command}` : "Checking the work…"}
              </span>
              {/* The reasoning itself, when the provider streams it. Folded away
                  by default: it is long, it arrives faster than anyone reads,
                  and it is working-out rather than an answer — useful when you
                  want to know WHY the agent went somewhere, noise otherwise. */}
              {agentThought && (
                <button
                  onClick={() => setThoughtOpen((o) => !o)}
                  title="Show what the agent is reasoning about"
                  className="rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200"
                >
                  {thoughtOpen ? <DownIcon /> : <RightIcon />} thinking
                </button>
              )}
              <button
                onClick={() => controller.stop()}
                title={agentBusy ? "Stop the agent (also releases the orchestrator's live-watch hold)" : "Stop the check. The task stays unverified."}
                className="flex shrink-0 items-center gap-1 rounded-sm border border-red-400/50 bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-red-300 hover:bg-red-500/25"
              >
                <StopIcon /> Stop
              </button>
            </span>
          )
        ) : altScreen || interacting ? (
          <span className="shrink-0 text-accent"><KeyboardIcon /> click for a new command</span>
        ) : (
          busy && (
            <span className="flex shrink-0 items-center gap-2">
              <span className="text-yellow-400">● running…</span>
              <button
                onClick={() => void controller.killCommand()}
                title="Kill the running command (use when Ctrl+C won't stop it — e.g. a dev server)"
                className="flex items-center gap-1 rounded-sm border border-red-400/50 bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-red-300 hover:bg-red-500/25"
              >
                <StopIcon /> Kill
              </button>
            </span>
          )
        )}
      </div>

      {/* Path row — under the switcher. Click to copy the working directory. */}
      <button
        onClick={copyPath}
        title="Click to copy the path"
        className="mb-1.5 flex min-w-0 max-w-full items-center gap-1 text-[11px] text-muted hover:text-gray-200"
      >
        <FolderIcon />
        <span className="truncate">{cwd || "~"}</span>
        {copied && <CheckIcon className="text-accent" />}
      </button>

      {serverOffer && (
        <div className="mb-1.5 flex flex-wrap items-center gap-2 rounded-sm border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px]">
          <span className="text-sky-200"><ServerIcon /> Looks like a server — run it managed (own port, own logs)?</span>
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
            <CloseIcon />
          </button>
        </div>
      )}

      {dropErr && (
        <div className="mb-1.5 flex items-center gap-2 rounded-sm border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-300">
          <span className="flex-1">{dropErr}</span>
          <button onClick={() => setDropErr(null)} title="Dismiss" className="text-red-300/70 hover:text-red-200">
            <CloseIcon />
          </button>
        </div>
      )}

      {agent && agentQueue.length > 0 && (
        <div className="mb-1.5 rounded-sm border border-edge bg-card px-2 py-1 text-[11px]">
          <div className={waiting ? "text-muted" : "text-amber-300"} role="status">
            {waiting
              ? agentInTerminal
                ? `Waiting for you to quit the agent in the terminal (${waiting})`
                : `Waiting for the agent to finish (${waiting})`
              : "The turn did not finish, so this was not sent"}
          </div>
          <ul aria-label="Queued messages" className="max-h-32 overflow-y-auto">
            {agentQueue.map((q) => (
              <li key={q.id} className="flex items-center gap-2 py-0.5">
                {q.held && waiting > 0 && <span className="shrink-0 text-amber-300">not sent</span>}
                <span className="min-w-0 flex-1 truncate text-gray-200" title={q.text}>{q.text}</span>
                {!agentInTerminal && (
                  <button
                    onClick={() => controller.sendQueued(q.id)}
                    title={!agentBusy ? "Send this now" : steers(agentProvider) ? "The agent reads it at its next step, without stopping" : "Stop the current turn and send this now"}
                    className="shrink-0 rounded-sm border border-edge px-1.5 text-gray-200 hover:bg-edge"
                  >
                    Send now
                  </button>
                )}
                <button
                  onClick={() => editQueued(q.id)}
                  title="Take it back into the input"
                  className="shrink-0 rounded-sm border border-edge px-1.5 text-gray-200 hover:bg-edge"
                >
                  Edit
                </button>
                <button
                  onClick={() => controller.unqueue(q.id)}
                  aria-label="Remove from the queue"
                  title="Remove from the queue"
                  className="shrink-0 px-1 text-gray-300 hover:text-red-300"
                >
                  <CloseIcon />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(attachments.length > 0 || attaching > 0) && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {attaching > 0 && <span className="px-1.5 py-0.5 text-[11px] text-muted"><AttachIcon /> attaching…</span>}
          {attachments.map((p, i) => (
            <span
              key={`${p}-${i}`}
              className="flex items-center gap-1 rounded-sm border border-edge bg-card px-1.5 py-0.5 text-[11px] text-gray-200"
            >
              <AttachIcon />
              <span className="max-w-[160px] truncate" title={p}>{p.split(/[\\/]/).pop() || p}</span>
              <button
                onClick={() => setAttachments((a) => a.filter((_, j) => j !== i))}
                title="Remove"
                className="text-muted hover:text-red-300"
              >
                <CloseIcon />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="relative">
        {menu && (
          <OptionList
            id={menuId}
            commands={menu.commands}
            items={menu.items.map((it) => ({ label: it.l || it.t, note: menu.commands ? it.k : kindLabel(it.k) }))}
            index={menu.index}
            onPick={acceptMenu}
          />
        )}

        <div
          className={`flex items-start gap-2 rounded-lg border bg-card px-3 py-2.5 ${
            agent ? "border-accent/40 focus-within:border-accent" : "border-edge focus-within:border-accent/60"
          }`}
        >
          {/* Same font-size + line-height as the textarea, so the icon sits level
              with the first line on any rendering engine (no hand-tuned nudge). */}
          <span className="select-none text-sm font-semibold leading-relaxed text-accent">
            {agent ? "✦" : "❯"}
          </span>
          <div className="relative flex min-w-0 flex-1">
          {suggestion && (
            // The typed text again, unseen, so that the rest lands right after it.
            <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-sm leading-relaxed text-muted">
              <span className="invisible">{value}</span><span data-suggestion>{suggestion.rest}</span>
            </div>
          )}
          <textarea
            ref={ref}
            rows={5}
            value={value}
            onChange={(e) => {
              setMenu(commandMenu(e.target.value));
              browse.current = NOT_BROWSING; // an edited entry is a new message
              controller.setInput(e.target.value);
            }}
            onKeyDown={onKeyDown}
            onBlur={() => setMenu(null)}
            aria-controls={menu ? menuId : undefined}
            aria-activedescendant={menu ? `${menuId}-${menu.index}` : undefined}
            spellCheck={false}
            placeholder={
              agent
                ? agentInTerminal
                  ? "Add to the queue…  (sent when you quit the agent in the terminal)"
                  : agentBusy
                  ? enterQueues
                    ? `Add to the queue…  (Enter = send when the agent finishes, ${modKeyLabel()}+Enter = ${steers(agentProvider) ? "send now, without stopping it" : "interrupt and send now"})`
                    : `${steers(agentProvider) ? "Send while it works…  (Enter = send now, without stopping it" : "Send to take over…  (Enter = interrupt and send now"}, ${modKeyLabel()}+Enter = send when the agent finishes)`
                  : `Ask or delegate to the agent…  (Enter = send, Tab = path complete${agentProvider === "claude" ? ", / = commands" : ""})`
                : busy
                  ? "Answer the running command…  (Enter = send it, empty too, Ctrl+C = interrupt)"
                  : "Type a command…  (Enter = run, Tab = complete, Shift+Tab = all choices, Shift+Enter = new line)"
            }
            className="max-h-[364px] min-h-[5.6rem] flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-relaxed text-gray-100 caret-accent outline-hidden placeholder:text-muted"
            autoFocus
          />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Neon terminal-prompt tile for Shell mode / chat-bubble tile for Agent mode. */
const ShellIcon = () => (
  <Neon src={shellIcon} Icon={ShellModeIcon} className="mr-1 h-4 w-4 rounded-[3px]" />
);
const AgentIcon = () => (
  <Neon src={agentIcon} Icon={CommentsIcon} className="mr-1 h-4 w-4 rounded-[3px]" />
);
