import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ShellController, ShellSnapshot } from "../shell/ShellController";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { Markdown } from "../blocks/Markdown";
import { WorkingNode } from "../blocks/WorkingNode";
import { AgentVitals, useNow } from "../blocks/Vitals";
import { parseActions, type OrchestratorAction } from "./actions";
import { parseQa } from "../qa/parseQa";
import { isOpen as isQaOpen, qaHistory, qaKey, tally as qaTally, useQaHistory } from "../qa/qaHistory";
import { QaHistoryButton } from "../qa/QaHistoryButton";
import { usePromptHistory } from "../util/promptHistory";
import { HoverHint, HintRow } from "./HoverHint";
import { OrchestratorStatus } from "../blocks/StatusRow";
import { PendingStrip, type PendingItem } from "./PendingStrip";
import { Icon, type IconName } from "../ui/icons";
import { AGENTS_PANE_MAX, UsagePane } from "./UsagePane";
import { notifyEvent } from "../notifications/notify";
import type { QaItem } from "../qa/qaTypes";
import { modelsFor, supportsProfile } from "../agents/providers";
import { modelLabelFor } from "../agents/modelLabel";
import { useSettings } from "../settings/settingsStore";
import { dragHasFiles, filesFromDrop, filesFromPaste, saveDroppedFile } from "../util/drop";
import { memoryStore } from "../memory/memoryStore";
import { fmtResume } from "./limits";
import { setTaskbarDot } from "../util/taskbarDot";
import {
  statusOf,
  STATUS_COLOR,
  STATUS_SHORT,
  STATUS_LABEL,
  STATUS_ORDER,
  isRunning,
  needsYou,
  type AgentStatus,
} from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import { NEON_TILE, ORCHESTRATOR_HEX } from "../blocks/InputBar";
import { platform } from "../platform/platform";
import { DRAFT } from "../util/drafts";
import { launchPlace } from "../util/place";
import { usePlacePart } from "../util/usePlacePart";
import { useDraft } from "../util/useDraft";
import type { ActionState, Autonomy } from "../orchestrator/chatState";
import { sessionRegistry } from "../orchestrator/engineDeps";
import { useSessions } from "../sessions/sessionHooks";
import { FoldButton, type FoldControl } from "../chrome/Rails";
import { MARK_CONTRAST, TEXT_CONTRAST } from "../util/theme";
import { SEND_NOW_KEYS, keyText } from "../settings/shortcuts";

/** What the orchestrator asked for, for the card ("codex · work · gpt-6-sol ·
 *  medium"); OctoShell may adjust it when it runs, and the tab's pills show the
 *  result. "" when the dispatch carries no choice. */
function turnLabel(a: OrchestratorAction): string {
  if (a.kind !== "dispatch") return "";
  const parts = [a.provider, a.account, a.model ?? a.tier, a.effort].filter(Boolean);
  return parts.join(" · ");
}

export interface ProjectRef {
  id: string;
  name: string;
  controller: ShellController;
}

interface Props {
  tabs: ProjectRef[];
  activeId: string;
  onSelect: (id: string) => void;
  /** Branch a fresh worktree off `sourceProjectId` and return it as its own
   *  session (its own controller/agent), or `{error}` with the git failure reason.
   *  Lets the orchestrator dispatch isolated work into a real, visible per-worktree
   *  agent. */
  onCreateWorktree?: (
    sourceProjectId: string,
    branch: string,
  ) => Promise<ProjectRef | { error: string } | null>;
  /** Close + git-remove a project/worktree by id (used by QA auto-clean). */
  onCloseProject?: (id: string) => void;
  /** Open the Strategy Mode planning workspace (overlay owned by App). */
  onOpenStrategy?: () => void;
  /** Width in px (user-resizable). */
  width: number;
  /** The panel's own fold button. */
  fold?: FoldControl;
}

/** Subscribe to every project's store and re-render on any change. */
function useAllSnapshots(projects: ProjectRef[]): Map<string, ShellSnapshot> {
  const [, force] = useReducer((x) => x + 1, 0);
  const ids = projects.map((p) => p.id).join(",");
  useEffect(() => {
    const unsubs = projects.map((p) => p.controller.subscribe(force));
    return () => unsubs.forEach((u) => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  const map = new Map<string, ShellSnapshot>();
  for (const p of projects) map.set(p.id, p.controller.getSnapshot());
  return map;
}

/**
 * Workspace-wide AI assistant. It has live context of EVERY open project — the
 * terminal blocks and the agent's messages/tool-calls — so the user can ask
 * about and coordinate work across all of them from one place. The "Agents"
 * overview lets the user jump to a project or cancel a running agent.
 */

/** What the agent list says when the picked filter has nobody in it. */
const EMPTY_FILTER: Record<AgentStatus | "all", string> = {
  all: "No agents yet.",
  active: "No agents working.",
  quiet: "No agents working.",
  stuck: "No agents working.",
  waiting: "No agents waiting on you.",
  blocked: "No agents waiting on you.",
  error: "No agents with an error.",
  done: "No finished agents.",
  idle: "No idle agents.",
};
export function AiSidebar({ tabs, onSelect, onOpenStrategy, width, fold }: Props) {
  // The status colours are drawn through inline styles, so they are adapted
  // here rather than by the light-mode rules in styles.css.
  const adapt = useAdapt();
  const snaps = useAllSnapshots(tabs);
  // Chat sessions live in the registry (loaded, merged and stored there), and
  // their rows in the session store, which only changes when something the
  // Chats list shows does. The chat in front is what this panel shows.
  const { rows: sessions, foregroundId: chatId } = useSessions();
  const front = sessionRegistry.foreground();
  const frontSnap = useSyncExternalStore(front.subscribe, front.getSnapshot);
  const [sessionMenu, setSessionMenu] = useState(false);
  // A switch from anywhere (the phone too) closes the Chats popover.
  useEffect(() => setSessionMenu(false), [chatId]);
  const [chatSearch, setChatSearch] = useState("");
  /** The chat whose Delete was clicked once; a second click deletes it. */
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  const messages = frontSnap.messages;
  // One draft per chat: it follows the chat in front, and is written when
  // the chat is left, on blur and on quit.
  // Before the chats load there is no chat yet: that text stays in memory.
  const [input, setInput, clearInput] = useDraft(chatId ? DRAFT.chat(chatId) : "chat.none", chatId ? "disk" : "session");
  // The chat in front's turn: whether one runs, since when (vitals clock; the
  // CLI answers in one piece, so "last output" is the start until the reply
  // lands), and a turn parked on a usage limit or a lost login. The turns
  // themselves run in the session (OrchestratorSession.ask).
  const thinking = frontSnap.thinking;
  const thinkingSince = frontSnap.thinkingSince;
  const parked = frontSnap.parked;
  // Files dropped onto the composer. Every orchestrator transport is text-only
  // (the claude/gemini CLIs and the ACP one-shot all take a single prompt
  // string), so an attachment rides along as its scratch-file PATH — which those
  // CLIs can actually open — rather than as inline image data.
  const [drops, setDrops] = useState<string[]>([]);
  const history = usePromptHistory("octoshell.history.orchestrator");
  const [dropping, setDropping] = useState(false);
  const [dropErr, setDropErr] = useState<string | null>(null);
  const onDropFiles = async (e: React.DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDropping(false);
    await attachFiles(filesFromDrop(e.dataTransfer));
  };
  // A pasted screenshot attaches the same way; a text paste is left alone.
  const onPasteFiles = (e: React.ClipboardEvent) => {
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
      setDrops((d) => [...d, ...paths.filter((p) => p && !d.includes(p))]);
      inputRef.current?.focus();
    } catch (err) {
      setDropErr(`Couldn't attach the file: ${err}`);
    }
  };
  /** Append the dropped paths to the outgoing text (quoted if they have spaces). */
  const withDrops = (text: string): string => {
    if (!drops.length) return text;
    const atts = drops.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
    return text ? `${text}\n\n${atts}` : atts;
  };
  // Which proposed actions the user already confirmed/dismissed — persisted so a
  // restart never re-shows a handled action as pending (and risks re-dispatch).
  const actionState = frontSnap.actionState;
  // Why an action failed, keyed like actionState. Kept by the session, not
  // stored: a reason is only meaningful next to the run that produced it.
  const actionErr = frontSnap.actionErr;
  // Autonomy and live watch (the chat in front's own pair, Task 4.3). `confirm`:
  // every proposed action waits for a click. `auto`: proposed actions run on
  // their own, and the orchestrator decides for itself when to start, stop or
  // re-dispatch agents instead of asking. `liveWatch`: after a dispatch, keep
  // driving the plan — each time a watched agent finishes a turn, the chat that
  // dispatched it is auto-pinged to take the next step.
  const { autonomy, liveWatch, watchingNow, watchStep } = frontSnap;
  const setAutonomy = (f: (v: Autonomy) => Autonomy) => front.setAutonomy(f(autonomy));
  const setLiveWatch = (f: (v: boolean) => boolean) => front.setLiveWatch(f(liveWatch));
  // The agents pane marks the tabs the chat in front follows.
  const watchRef = { current: { watched: { has: (id: string) => front.isWatching(id) } } };
  // Orchestrator model + Claude Code profile come from the shared settings store
  // (so the Settings page and this picker stay in sync).
  const settings = useSettings();
  const profiles = settings.profiles;
  const aiProvider = settings.orchestrator.provider;
  const aiModel = settings.orchestrator.model;
  const profileId = settings.orchestrator.profileId;
  // Height of the Agents status panel — drag the divider below it to resize, so a
  // long agent list and the chat can share the column however the user wants.
  const [agentsPanelH, setAgentsPanelH] = useState<number>(() => loadJSON(KEY.agentsPanelH, 180));
  // The agents pane doubles as a machine monitor: same box, two views. Agents
  // are heavy neighbours, and the question "why is everything crawling?" is
  // answered a few pixels from the list of what is running.
  const [pane, setPane] = useState<"agents" | "system" | "usage">(() => launchPlace().pane ?? "agents");
  usePlacePart({ pane });
  // Status filter for the Agents panel ("all" = no filter).
  const [agentFilter, setAgentFilter] = useState<AgentStatus | "all">("all");
  useEffect(() => { saveJSON(KEY.agentsPanelH, agentsPanelH); }, [agentsPanelH]);
  // The orchestrator's account (CLAUDE_CONFIG_DIR) for the claude transport — its
  // provider/model/profile are configured in Settings, not from a header picker.
  const activeProfile = profiles.find((p) => p.id === profileId) ?? null;

  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Keep the newest orchestrator message in view. Markdown/code highlighting can
  // grow the content a frame or two AFTER this runs, so scroll now and again on
  // the next frame + a short delay, otherwise we land short of the real bottom.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const toBottom = () => el.scrollTo({ top: el.scrollHeight });
    toBottom();
    const raf = requestAnimationFrame(toBottom);
    const t = setTimeout(toBottom, 140);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [messages, thinking]);

  // Auto-grow the input like the main InputBar (chat-style, capped then scrolls).
  // A folded column stays mounted with display:none, where scrollHeight reads 0:
  // measuring there left the box 0 px tall and impossible to type in once the
  // column came back. So it skips while hidden and measures when shown.
  const sizeInput = useCallback(() => {
    const el = inputRef.current;
    if (!el || !el.offsetParent) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, []);
  // The placeholder changes with the turn (and the chat in front), and a long
  // one wraps, so it sizes the empty box too.
  useEffect(sizeInput, [input, thinking, chatId, sizeInput]);
  // A new width re-wraps the text, and being shown is a new width. Only the
  // width: the height is ours, and reacting to it would loop.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    let width = el.offsetWidth;
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth === width) return;
      width = el.offsetWidth;
      sizeInput();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [sizeInput]);

  // Keep the memory store in step with settings. It owns the resident index, so
  // switching the toggle off frees the RAM rather than merely stopping writes.
  useEffect(() => {
    memoryStore.configure({
      enabled: settings.memory.enabled,
      retentionMonths: settings.memory.retentionMonths,
    });
  }, [settings.memory.enabled, settings.memory.retentionMonths]);

  /** Start a fresh conversation (the current one stays saved in the list). */
  const newChat = useCallback(() => {
    sessionRegistry.newSession();
    setSessionMenu(false);
  }, []);

  /** Switch to an existing session (each chat stores itself as it changes). */
  const switchChat = useCallback((id: string) => {
    setSessionMenu(false);
    sessionRegistry.setForeground(id);
  }, []);

  /** Delete a session; if it was active, fall back to the newest remaining one. */
  const deleteChat = useCallback((id: string) => {
    sessionRegistry.deleteSession(id);
    setSessionMenu(false);
  }, []);

  /** Ask the chat in front. The turn runs in that chat's session and lands
   *  there even if another chat is in front by then. */
  const ask = useCallback(
    (text: string, o?: { resend?: boolean }) => sessionRegistry.foreground().ask(text, o),
    [],
  );

  // The taskbar dot. The agents finishing one by one is not the event worth
  // leaving the window for; the orchestrator landing is, so that is what the
  // app icon reports: pulsing blue while it thinks, a green dot when the turn
  // lands, red when it failed or parked. The settled colours are painted by
  // the session's `ask` through `notifyEvent`, in the same call as the banner
  // for that turn, so the two can't disagree or fire twice. Here: the pulse
  // while any chat's turn runs, and stopping a turn yourself, which is not a
  // result, so it clears instead (a Stop counts in `stopCount` before the
  // effect below sees the turn end).
  const anyThinking = useSyncExternalStore(sessionRegistry.subscribeThinking, sessionRegistry.anyThinking);
  const stopCount = sessionRegistry.stopCount();
  const stopsSeenRef = useRef(stopCount);
  const wasThinkingRef = useRef(false);
  useEffect(() => {
    if (anyThinking) {
      setTaskbarDot("working");
    } else if (wasThinkingRef.current && stopsSeenRef.current !== stopCount) {
      setTaskbarDot("none");
    }
    stopsSeenRef.current = stopCount;
    wasThinkingRef.current = anyThinking;
  }, [anyThinking, stopCount]);
  // Send now on a queued message: end the turn's current step so it reads it.
  const sendNow = () => front.sendNow();

  /** Emergency stop — like hitting Escape on the whole workspace. Cancels the
   *  orchestrator's in-flight turn AND every running agent, and stops the live-
   *  watch loop so nothing auto-continues. */
  const stopAll = useCallback(() => sessionRegistry.stopAll(), []);

  // The cards and QA run in the chat in front's session.
  const runAction = useCallback((key: string, a: OrchestratorAction) => void front.runAction(key, a), [front]);
  const dismissAction = useCallback((key: string) => front.dismissAction(key), [front]);
  const startQa = useCallback((items: QaItem[], qaId?: string) => front.startQa(items, qaId), [front]);

  const qaSessions = useQaHistory();
  // Each message's QA fingerprint: a QA belongs to the chats whose messages fed
  // it. Nothing is stored for it, so QA from before this works the same way.
  const msgAt = useMemo(() => new Map(messages.map((m, i) => [qaKey(m.content), i])), [messages]);
  const inThisChat = useCallback(
    (s: { key?: string; keys?: string[] }) => [s.key, ...(s.keys ?? [])].some((k) => !!k && msgAt.has(k)),
    [msgAt],
  );
  const jumpTo = useCallback((i: number) => {
    const el = logRef.current?.querySelector<HTMLElement>(`[data-msg="${i}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("octo-flash");
    void el.offsetWidth; // restart the animation
    el.classList.add("octo-flash");
  }, []);

  /** What this chat is waiting on you for, so it isn't lost as the conversation
   *  scrolls on: unanswered action cards, actions that failed, its QA not yet
   *  finished, and the agents it follows that the watchdog flagged. Recomputed
   *  from the chat and the tabs. Dismissals live in the chat's action state, so
   *  they survive a restart. */
  // What the strip showed last render, so a newly-arrived item announces itself
  // once. Keyed, not counted: dismissing one and gaining another is not "new".
  const announcedRef = useRef<Set<string>>(new Set());

  const chatItems = useMemo<PendingItem[]>(() => {
    const out: PendingItem[] = [];
    messages.forEach((m, i) => {
      if (m.role !== "assistant") return;
      const parsed = parseActions(m.content);
      parsed.actions.forEach((a, j) => {
        const key = `${i}:${j}`;
        const st = actionState[key];
        if (st && st !== "error") return;
        const verb = a.kind === "dispatch" ? "dispatch" : a.kind === "review" ? "review" : "stop";
        const target = a.branch ? `${a.project} (${a.branch})` : a.project;
        out.push({
          key,
          icon: st === "error" ? "circle-x" : a.kind === "dispatch" ? "send" : a.kind === "review" ? "list-checks" : "square",
          label: st === "error" ? `${verb} ${target} failed${actionErr[key] ? `: ${actionErr[key]}` : ""}` : `${verb} ${target}`,
          state: st === "error" ? "error" : "pending",
          batchable: true,
          onJump: () => jumpTo(i),
          onConfirm: st === "error" ? undefined : () => runAction(key, a),
          onDismiss: () => dismissAction(key),
        });
      });
    });
    // QA comes from history, not from messages: history already stacks every
    // proposal for the same projects into one session, so this is one row per
    // project group with something left to decide, and the row stays until every
    // feature in it has a verdict. Jumping goes to the newest message that fed it.
    for (const sess of qaSessions) {
      const msgIdx = [sess.key, ...(sess.keys ?? [])]
        .map((k) => (k ? msgAt.get(k) : undefined))
        .filter((i): i is number => i !== undefined);
      if (!isQaOpen(sess) || !msgIdx.length) continue;
      const newest = Math.max(...msgIdx);
      const left = qaTally(sess).pending;
      const n = sess.items.length;
      // The count is part of the key so a session that grows asks again, even
      // after you dismissed it at its old size.
      const key = `qa:${sess.id}:${n}`;
      if (actionState[key]) continue;
      out.push({
        key,
        icon: "qa",
        label: `QA ${n} feature${n > 1 ? "s" : ""}${sess.results && left < n ? ` (${left} left)` : ""}: ${sess.items.map((q) => q.title).join(", ")}`,
        state: "pending",
        confirmLabel: "Open this QA",
        onJump: () => jumpTo(newest),
        onConfirm: () => startQa(sess.items, sess.id),
        onDismiss: () => dismissAction(key),
      });
    }
    if (parked) {
      out.push({
        key: `parked:${parked.text.slice(0, 40)}`,
        icon: "pause",
        label:
          parked.kind === "limit"
            ? `Orchestrator paused on a usage limit: ${parked.until ? `resends at ${fmtResume(parked.until)}` : "switch its account"} (Confirm resends now)`
            : "Orchestrator's account is not logged in: log in or switch its account (Confirm resends now)",
        state: "pending",
        onJump: () => jumpTo(messages.length - 1),
        onConfirm: () => void ask(parked.text, { resend: true }),
        onDismiss: () => sessionRegistry.foreground().dismissParked(),
      });
    }
    return out;
  }, [messages, msgAt, actionState, actionErr, qaSessions, jumpTo, runAction, dismissAction, startQa, parked, ask]);

  // Tabs the watchdog flagged. `snaps` is new on every render, so the rows are
  // rebuilt only when the set of flags (or a flagged tab's name) changes. The
  // tab told you itself (agentWaiting), so these never announce here.
  const waiting = tabs.flatMap((t) => {
    const w = snaps.get(t.id)?.agentWaiting;
    return w && front.isWatching(t.id) ? [{ t, w }] : [];
  });
  const waitingSig = waiting.map(({ t, w }) => `${t.id}:${w.at}:${t.name}`).join("|");
  const waitingItems = useMemo<PendingItem[]>(
    () =>
      waiting.map(({ t, w }) => ({
        key: `wait:${t.id}:${w.at}`,
        icon: "hourglass",
        label: `${t.name} is waiting${w.on ? ` (${w.on})` : ""} with nothing running to wake it`,
        state: "pending" as const,
        title: `Open ${t.name}`,
        onJump: () => onSelect(t.id),
        onDismiss: () => t.controller.dismissWaiting(),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [waitingSig, onSelect, chatId],
  );
  const pendingItems = useMemo(() => [...chatItems, ...waitingItems], [chatItems, waitingItems]);

  // Announce a new thing to answer. Only in Ask mode for action cards: in
  // Auto they run themselves, and a banner for something that
  // needs no click is exactly the noise that trains people to ignore banners.
  useEffect(() => {
    const seen = announcedRef.current;
    for (const item of pendingItems) {
      if (seen.has(item.key) || item.state === "error") continue;
      seen.add(item.key);
      if (item.key.startsWith("wait:")) continue;
      if (item.key.startsWith("qa:")) {
        notifyEvent("qaReady", "🔍", "QA is ready", item.label, { project: "Orchestrator" });
      } else if (autonomy === "confirm") {
        notifyEvent("orchestratorAction", "🚀", "An action is waiting for your OK", item.label, { project: "Orchestrator" });
      }
    }
    for (const key of [...seen]) {
      if (!pendingItems.some((i) => i.key === key)) seen.delete(key);
    }
  }, [pendingItems, autonomy]);

  // Anything in flight to stop: any chat's orchestrator turn, or any busy agent.
  const anyAgentBusy = tabs.some((p) => snaps.get(p.id)?.agentBusy);
  // Something Stop all would end besides this chat's turn: an agent, or
  // another chat's turn.
  const othersBusy = anyAgentBusy || (anyThinking && !thinking);

  // Agents panel: tag each project with its status, count per status (for the
  // filter tabs), then filter + float the important ones up (active → error →
  // done → idle). Idle rows render dimmed so the working ones read first.
  const rowsNow = useNow(tabs.some((p) => snaps.get(p.id)?.agentBusy), 5000);
  const agentRows = tabs.map((p) => ({ p, status: statusOf(snaps.get(p.id), rowsNow) }));
  const agentCounts = agentRows.reduce(
    (acc, r) => ((acc[r.status] += 1), acc),
    { active: 0, quiet: 0, stuck: 0, waiting: 0, blocked: 0, error: 0, done: 0, idle: 0 } as Record<AgentStatus, number>,
  );
  // "Working" covers every running state; quiet and stuck are shades of it.
  // "Waiting" covers both ends that need you: waiting and blocked.
  const visibleAgents = agentRows
    .filter(
      (r) =>
        agentFilter === "all" ||
        (agentFilter === "active" ? isRunning(r.status) : agentFilter === "waiting" ? needsYou(r.status) : r.status === agentFilter),
    )
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  const agentTabs: { id: AgentStatus | "all"; label: string; count: number }[] = [
    { id: "all", label: "All", count: agentRows.length },
    { id: "active", label: "Working", count: agentCounts.active + agentCounts.quiet + agentCounts.stuck },
    { id: "waiting", label: "Waiting", count: agentCounts.waiting + agentCounts.blocked },
    { id: "error", label: "Error", count: agentCounts.error },
    { id: "done", label: "Done", count: agentCounts.done },
    { id: "idle", label: "Idle", count: agentCounts.idle },
  ];

  // Watch's label: how many agents it follows and the step, or just its name.
  const watchLabel =
    liveWatch && watchingNow > 0 ? `${watchingNow} working${watchStep > 0 ? ` · #${watchStep}` : ""}` : "Watch";

  return (
    <aside
      className="flex shrink-0 flex-col gap-2 overflow-hidden rounded-xl border border-edge bg-panel p-2"
      style={{ width }}
    >
      {/* Title row: the name, the chat in front's list, the account readout and
          the fold. Below it one control row that never wraps: labels drop by
          container query as the column narrows (round 12, option B). Stop
          lives on the input box's edge, where the turn it ends is typed. */}
      <div className="@container px-1">
        <div className="flex items-center gap-1.5">
          <span className="text-grad text-sm font-semibold">Orchestrator</span>
          <button
            onClick={() => {
              setChatSearch("");
              setSessionMenu(true);
            }}
            title={`Chats (${sessions.length}): start a new one or switch`}
            aria-label={`Chats, ${sessions.length}`}
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-accent/40 px-1 text-[10px] text-muted transition-colors hover:bg-accent/15 hover:text-gray-200"
          >
            <Icon name="messages-square" className="h-3.5 w-3.5" />
            <span className="@max-[350px]:hidden">Chats</span>
            <span className="tabular-nums">{sessions.length}</span>
            <Icon name="chevron-down" className="h-3 w-3" />
          </button>
          <OrchestratorStatus
            provider={aiProvider}
            profile={supportsProfile(aiProvider) ? activeProfile : null}
            model={modelLabelFor(modelsFor(aiProvider), aiModel) ?? aiModel ?? "Default"}
          />
          <FoldButton fold={fold} />
        </div>
        <div className="mt-1 flex items-stretch overflow-hidden rounded-lg border border-edge bg-card">
          {onOpenStrategy && (
            <>
              <div className="flex shrink-0 items-center px-1 py-1 @max-[300px]:px-0.5">
                <button
                  onClick={onOpenStrategy}
                  title="Strategy mode: plan complex work with a moderated multi-agent discussion before coding"
                  className="inline-flex h-6 items-center gap-1.5 rounded-sm border border-accent/40 px-1.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/15"
                >
                  <Icon name="strategy" brand className="h-4 w-4" />
                  Strategy
                </button>
              </div>
              <div className="w-px self-stretch bg-edge" />
            </>
          )}
          <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 px-1.5 py-1 @max-[300px]:px-1">
          <QaHistoryButton onOpen={(s) => startQa(s.items, s.id)} inThisChat={inThisChat} labelClass="@max-[350px]:hidden" className="@max-[350px]:min-w-[round(1.5rem,2px)] @max-[350px]:justify-center @max-[350px]:px-0" />
          <span className="flex-1" />
          <HoverHint
            hint={
              <>
                <span className="mb-1 block text-muted">Click to switch. How much the orchestrator does on its own:</span>
                <HintRow icon="lock" label="Ask" active={autonomy === "confirm"}>Every dispatch, review or stop it proposes waits as a card for your click.</HintRow>
                <HintRow icon="lock-open" label="Auto" active={autonomy === "auto"}>Proposed actions run without a click, and it decides by itself when to start, stop or re-dispatch agents. It stops to ask only for a product decision it can't work out.</HintRow>
              </>
            }
          >
            <button
              onClick={() => setAutonomy((v) => (v === "confirm" ? "auto" : "confirm"))}
              aria-label={autonomy === "auto" ? "Auto" : "Ask"}
              className={`inline-flex h-[round(1.5rem,2px)] shrink-0 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium transition-colors @max-[330px]:min-w-[round(1.5rem,2px)] @max-[330px]:justify-center @max-[330px]:px-0 ${
                autonomy === "auto" ? "bg-amber-500/20 text-amber-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
              }`}
            >
              <Icon name={autonomy === "auto" ? "lock-open" : "lock"} className="h-4 w-4" />
              <span className="@max-[330px]:hidden">{autonomy === "auto" ? "Auto" : "Ask"}</span>
            </button>
          </HoverHint>
          <HoverHint
            className="min-w-0"
            hint={
              <>
                {watchLabel !== "Watch" && <span className="mb-1 block text-gray-200">{watchLabel}</span>}
                <HintRow icon="eye" label="Watch" active={liveWatch}>Live watch: each time an agent it dispatched finishes a turn, the orchestrator is pinged to take the next step, until it says the plan is done. Shows how many agents it is following and the step count.</HintRow>
                <HintRow icon="eye" label="Watch off" active={!liveWatch}>Agents finish into silence; you bring the results back yourself.</HintRow>
              </>
            }
          >
            <button
              onClick={() => setLiveWatch((v) => !v)}
              aria-label={watchLabel}
              className={`inline-flex h-[round(1.5rem,2px)] max-w-full min-w-0 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium transition-colors @max-[330px]:min-w-[round(1.5rem,2px)] @max-[330px]:justify-center @max-[330px]:px-0 ${
                liveWatch ? "bg-emerald-500/20 text-emerald-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
              }`}
            >
              {liveWatch && watchingNow > 0 && <WorkingNode />}
              <Icon name="eye" className="h-4 w-4 shrink-0" />
              <span className="min-w-0 truncate @max-[330px]:hidden">{watchLabel}</span>
            </button>
          </HoverHint>
          </div>
        </div>
      </div>

      {/* Chats modal — new chat at the top, searchable list below (replaces the
          old clipped dropdown). */}
      {sessionMenu && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setSessionMenu(false)}
        >
          <div
            className="flex max-h-[70vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-edge px-3 py-2">
              <span className="text-sm font-semibold text-gray-100">Chats</span>
              <span className="text-[11px] text-muted">{sessions.length}</span>
              <button
                onClick={() => setSessionMenu(false)}
                className="ml-auto rounded-sm px-2 py-0.5 text-sm text-muted hover:bg-edge hover:text-gray-200"
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>
            <button
              onClick={newChat}
              className="flex items-center gap-2 border-b border-edge px-3 py-2.5 text-left text-sm font-medium text-accent hover:bg-edge/50"
            >
              <Icon name="plus" className="h-4 w-4" /> New chat
            </button>
            <div className="border-b border-edge p-2">
              <input
                value={chatSearch}
                onChange={(e) => setChatSearch(e.target.value)}
                autoFocus
                placeholder="Search chats…"
                className="w-full rounded-lg border border-edge bg-card px-3 py-1.5 text-sm text-gray-100 outline-hidden placeholder:text-muted focus:border-accent"
              />
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto py-1">
              {sessions
                .filter((s) => (s.title || "New chat").toLowerCase().includes(chatSearch.toLowerCase().trim()))
                .map((s) => {
                  // Two clicks to delete: a stray click on a row's edge used to
                  // drop the whole chat, and its ✕ matched the popover's close.
                  const armed = armedDelete === s.id;
                  // Deleting a chat forgets its projects too, open and closed (Task 4.3).
                  const owns = s.projects.length + s.closed.length;
                  return (
                    <li key={s.id} className="group flex items-center hover:bg-edge/50" onMouseLeave={() => setArmedDelete(null)}>
                      <button
                        onClick={() => switchChat(s.id)}
                        className={`flex-1 truncate px-3 py-2 text-left text-sm ${s.id === chatId ? "text-accent" : "text-gray-200"}`}
                      >
                        {s.id === chatId && "● "}
                        {s.title || "New chat"}
                      </button>
                      <button
                        onClick={() => (armed ? deleteChat(s.id) : setArmedDelete(s.id))}
                        onBlur={() => setArmedDelete(null)}
                        onKeyDown={(e) => e.key === "Escape" && setArmedDelete(null)}
                        aria-label={armed ? `Click again to delete "${s.title || "New chat"}"` : `Delete "${s.title || "New chat"}"`}
                        className={`mx-2 shrink-0 rounded-sm px-1.5 py-0.5 text-[10px] font-medium ${
                          armed
                            ? "border border-red-400/40 bg-red-500/10 text-red-300 hover:bg-red-500/20"
                            : "border border-transparent text-muted opacity-0 transition-opacity hover:text-red-300 focus:opacity-100 group-hover:opacity-100"
                        }`}
                      >
                        {armed ? (owns ? `Delete with ${owns} project${owns === 1 ? "" : "s"}?` : "Delete?") : "Delete"}
                      </button>
                    </li>
                  );
                })}
              {sessions.filter((s) => (s.title || "New chat").toLowerCase().includes(chatSearch.toLowerCase().trim())).length === 0 && (
                <li className="px-3 py-6 text-center text-xs text-muted">No matching chats.</li>
              )}
            </ul>
          </div>
        </div>
      )}

      {/* Agents pane: the view switch on top, then, in Agents only, the status
          filters (live counts) and the list. */}
      <div className="shrink-0 overflow-hidden rounded-lg border border-edge bg-card px-2 pt-2">
        <div role="tablist" aria-label="Orchestrator pane" className="mb-1.5 flex gap-0.5 rounded-md border border-edge p-0.5">
          {([
            ["agents", "Agents", "The agent list"],
            ["usage", "Usage", "Session and weekly usage for every account"],
            ["system", "System", "This machine's CPU, memory and disk"],
          ] as const).map(([id, label, title]) => (
            <button
              key={id}
              role="tab"
              aria-selected={pane === id}
              onClick={() => setPane(id)}
              title={title}
              className={`flex-1 rounded-sm py-0.5 text-[11px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
                pane === id ? "bg-edge text-gray-100" : "text-muted hover:text-gray-200"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {pane === "system" ? (
          <SystemPane height={agentsPanelH} />
        ) : pane === "usage" ? (
          <UsagePane height={agentsPanelH} />
        ) : (
        <div className="flex flex-col" style={{ height: agentsPanelH, maxHeight: AGENTS_PANE_MAX }}>
        {/* Filters. A chip with nothing in it stays readable and clickable: the
            list then says there's nothing there, rather than the chip going
            dead and pale. */}
        <div className="mb-1 flex shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5">
          {agentTabs.map((t) => {
            const active = agentFilter === t.id;
            return (
              <button
                key={t.id}
                onClick={() => setAgentFilter(t.id)}
                aria-pressed={active}
                className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                  active ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50 hover:text-gray-200"
                }`}
              >
                {t.id !== "all" && (
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: adapt(STATUS_COLOR[t.id], MARK_CONTRAST) }} />
                )}
                {t.label}
                <span className={`tabular-nums ${active ? "text-accent" : ""}`}>{t.count}</span>
              </button>
            );
          })}
        </div>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
          {visibleAgents.length === 0 && (
            <div className="px-1.5 py-2 text-[11px] text-muted">{EMPTY_FILTER[agentFilter]}</div>
          )}
          {visibleAgents.map(({ p, status }) => {
            const running = isRunning(status);
            return (
              <div
                key={p.id}
                className="flex items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-edge/50"
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? "animate-pulse" : ""}`}
                  style={{ background: adapt(STATUS_COLOR[status], MARK_CONTRAST) }}
                />
                {/* An idle row is quieter by its name's colour, not by fading the whole
                    row, which took its status word below 4.5:1. */}
                <button onClick={() => onSelect(p.id)} className={`flex-1 truncate text-left ${status === "idle" ? "text-muted" : "text-gray-200"}`}>
                  {p.name}
                </button>
                {watchRef.current.watched.has(p.id) && (
                  <span title="Being watched (live watch)" className="text-[10px] text-emerald-300/80">
                    <Icon name="eye" className="h-3 w-3" />
                  </span>
                )}
                {/* 10px text, so it asks for the ratio text needs rather than
                    the lower one that suits the dot above. */}
                <span className="text-[10px]" style={{ color: adapt(STATUS_COLOR[status], TEXT_CONTRAST) }}>
                  {status === "waiting" ? STATUS_LABEL.waiting : STATUS_SHORT[status]}
                </span>
                {running && (
                  <button
                    onClick={() => p.controller.cancelAgent()}
                    title="Cancel agent"
                    className="rounded-sm px-1 text-red-300 hover:bg-red-500/20"
                  >
                    <Icon name="square" className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        </div>
        )}
        {/* Drag to resize the agents panel vs. the chat below it. */}
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            const startY = e.clientY;
            const startH = agentsPanelH;
            const onMove = (ev: MouseEvent) =>
              setAgentsPanelH(Math.max(60, Math.min(600, startH + (ev.clientY - startY))));
            const onUp = () => {
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
          title="Drag to resize"
          className="group -mx-2 mt-0.5 flex h-3 cursor-row-resize items-center justify-center"
        >
          <span className="h-0.5 w-8 rounded-full bg-edge group-hover:bg-accent/60" />
        </div>
      </div>

      {/* Chat pane — log (scrolls), what's waiting on you pinned under it, then
          the prompt as its footer. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-edge bg-card">
      <div ref={logRef} data-feed="orchestrator" className="flex-1 space-y-3 overflow-y-auto px-2.5 py-2.5 text-sm">
        {messages.length === 0 && (
          <div className="text-muted">
            Ask me about any project — I can see what's running in every terminal and agent.
          </div>
        )}
        {messages.map((m, i) => {
          if (m.role === "user") {
            // Live-watch continuations are internal plumbing — collapse them to a
            // tiny breadcrumb (expandable for debugging) so they aren't noise.
            if (m.content.startsWith("👁")) {
              return <WatchTick key={i} content={m.content} />;
            }
            return (
              <div
                key={i}
                className="whitespace-pre-wrap break-words rounded-lg bg-edge/35 px-3 py-2"
              >
                {m.content}
                {m.queued && thinking && (
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <span className="rounded-sm border border-edge px-1 text-[10px] text-muted" title="The orchestrator reads this at its next step">
                      queued
                    </span>
                    <button
                      onClick={sendNow}
                      className="rounded-sm bg-edge/80 px-1.5 text-[10px] text-gray-300 hover:bg-accent/40"
                      title="End the orchestrator's current step so it reads this now"
                    >
                      Send now
                    </button>
                  </div>
                )}
              </div>
            );
          }
          const parsed = parseActions(m.content);
          const qa = parseQa(parsed.clean);
          const clean = qa.clean;
          const actions = parsed.actions;
          const pending = actions.filter((_, j) => !actionState[`${i}:${j}`]);
          return (
            <div key={i} data-msg={i} className="rounded-sm px-0.5 leading-relaxed">
              {/* The context-reset note keeps its 🔁 in the stored text; it is drawn as an icon. */}
              {clean && clean.startsWith("🔁 ") ? (
                <div className="flex items-start gap-1.5">
                  <Icon name="rotate-cw" className="mt-1 h-4 w-4" />
                  <Markdown text={clean.slice("🔁 ".length)} className="min-w-0 flex-1 text-sm text-gray-100" />
                </div>
              ) : (
                clean && <Markdown text={clean} />
              )}
              {qa.items.length > 0 && (
                <button
                  onClick={() => startQa(qa.items, qaHistory.add({ items: qa.items, key: qaKey(m.content) }))}
                  className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-sm bg-emerald-500/20 px-2 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/30"
                >
                  <Icon name="qa" brand className="h-3.5 w-3.5" /> Open QA Mode ({qa.items.length} feature{qa.items.length > 1 ? "s" : ""})
                </button>
              )}
              {actions.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  {actions.map((a, j) => {
                    const key = `${i}:${j}`;
                    return (
                      <ActionCard
                        key={key}
                        action={a}
                        state={actionState[key]}
                        reason={actionErr[key]}
                        onConfirm={() => runAction(key, a)}
                        onDismiss={() => dismissAction(key)}
                      />
                    );
                  })}
                  {pending.length > 1 && (
                    <button
                      onClick={() =>
                        actions.forEach((a, j) => {
                          const key = `${i}:${j}`;
                          if (!actionState[key]) runAction(key, a);
                        })
                      }
                      className="flex w-full items-center justify-center gap-1.5 rounded-sm bg-accent/20 px-2 py-1 text-xs font-medium text-accent hover:bg-accent/30"
                    >
                      <Icon name="play" className="h-3.5 w-3.5" /> Run all ({pending.length})
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <PendingStrip items={pendingItems} onRunAll={(rows) => rows.forEach((it) => it.onConfirm?.())} />

      <div
        className="border-t border-edge p-2 pt-3"
        onDragOver={(e) => {
          if (!dragHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDropping(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDropping(false);
        }}
        onDrop={(e) => void onDropFiles(e)}
        onPaste={onPasteFiles}
      >
        {dropErr && (
          <div className="mb-1.5 flex items-center gap-2 rounded-sm border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-300">
            <span className="flex-1">{dropErr}</span>
            <button onClick={() => setDropErr(null)} title="Dismiss" className="text-red-300/70 hover:text-red-200">
              <Icon name="x" className="h-3 w-3" />
            </button>
          </div>
        )}
        {drops.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-1.5">
            {drops.map((p, i) => (
              <span
                key={`${p}-${i}`}
                className="flex items-center gap-1 rounded-sm border border-edge bg-card px-1.5 py-0.5 text-[11px] text-gray-200"
              >
                <Icon name="paperclip" className="h-3 w-3" />
                <span className="max-w-[160px] truncate" title={p}>{p.split(/[\\/]/).pop() || p}</span>
                <button
                  onClick={() => setDrops((d) => d.filter((_, j) => j !== i))}
                  title="Remove"
                  className="text-muted hover:text-red-300"
                >
                  <Icon name="x" className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
        <div
          className={`relative flex items-start gap-2 rounded-lg border bg-panel px-3 pb-2.5 pt-3.5 focus-within:border-accent ${
            dropping ? "border-accent bg-accent/5" : "border-accent/90"
          }`}
          style={{ "--cut-in": "var(--color-panel)", "--cut-out": "var(--color-card)" } as React.CSSProperties}
        >
          {/* The box's top edge while something runs: the turn's clock and a
              Stop for this chat's turn and its watch, plus Stop all while any
              agent works (the same as Escape). Nothing shows at rest. It sits
              on the border, in the padding kept for it, so it never moves the
              text being typed. The orchestrator turn is one blocking CLI call,
              so quiet and stuck are wall-clock only, with longer thresholds
              than an agent's (it reads the whole workspace first). */}
          {(thinking || othersBusy) && (
            <div className="edge-cut-top absolute right-2 flex max-w-[calc(100%-5.5rem)] items-center gap-1.5 px-1.5 text-[11px]">
              {thinking && (
                <>
                  <AgentVitals label="orchestrator" startedAt={thinkingSince} lastEventAt={thinkingSince} quietMs={180_000} stuckMs={420_000} compact />
                  <button
                    onClick={() => {
                      front.stopTurn();
                      front.clearWatch();
                    }}
                    title="Stop the orchestrator's turn and its watch. Agents keep working."
                    aria-label="Stop"
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-red-400/50 bg-red-500/15 px-1.5 font-medium text-red-300 transition-colors hover:bg-red-500/25 active:bg-red-500/35"
                  >
                    <Icon name="square" className="h-3 w-3" /> Stop
                  </button>
                </>
              )}
              {othersBusy && (
                <button
                  onClick={stopAll}
                  title="Stop the orchestrator and every agent (Escape)"
                  aria-label="Stop all"
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-edge px-1.5 font-medium text-muted transition-colors hover:border-red-400/50 hover:bg-red-500/15 hover:text-red-300 active:bg-red-500/25"
                >
                  <Icon name="square" className="h-3 w-3" /> Stop all
                </button>
              )}
            </div>
          )}
          {/* The box's mark on its top edge, where a tab's input has its Agent or Shell
              mark, so the two inputs tell apart at a glance. A plain mark: this box
              has no modes to switch. */}
          <div className="edge-cut-top absolute left-3 flex items-center px-1.5">
            <span
              title="Orchestrator"
              style={{ color: adapt(ORCHESTRATOR_HEX, TEXT_CONTRAST) }}
              className={`${NEON_TILE} h-6 w-6`}
            >
              <Icon name="orchestrator" brand className="h-4 w-4" />
            </span>
          </div>
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                const v = withDrops(input.trim());
                // While a turn runs, Enter queues the message for its next step
                // and Ctrl+Enter (or Cmd+Enter) has it read now. On an empty
                // input, Ctrl+Enter sends the queue. Shift+Enter is a new line.
                const now = e.metaKey || e.ctrlKey;
                if (!v) {
                  if (thinking && now && messages.some((m) => m.queued)) sendNow();
                  return;
                }
                history.push(input);
                front.resetWatchSteps();
                front.send(v, now);
                clearInput();
                setDrops([]);
              } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                history.onArrow(e, input, setInput);
              }
            }}
            aria-label="Message the orchestrator"
            placeholder={
              !thinking
                ? "Ask about all your projects…"
                : aiProvider === "claude"
                  ? `Enter = the orchestrator reads it at its next step · ${keyText(SEND_NOW_KEYS, platform().os === "macos" ? "mac" : "other")} = read it now`
                  : "Enter = stop this turn and ask again with this added"
            }
            className="max-h-[220px] flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-relaxed text-gray-100 caret-accent outline-hidden placeholder:text-muted"
          />
        </div>
      </div>
      </div>
    </aside>
  );
}

/** One sample of the machine's vitals, from the `system_stats` command. */
interface SystemStats {
  cpu: number;
  memUsed: number;
  memTotal: number;
  swapUsed: number;
  swapTotal: number;
  diskUsed: number;
  diskTotal: number;
  load1: number;
  uptimeSecs: number;
  cores: number;
  memAvailable: number;
  /** "normal", "warn" or "critical", as the OS grades it. */
  pressure: string;
}

/** Bytes as the largest unit that still reads as a small number. */
function fmtBytes(n: number): string {
  const GB = 1024 ** 3;
  if (n >= GB) return `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)}G`;
  return `${Math.round(n / 1024 ** 2)}M`;
}

function fmtUptime(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Green below the first threshold, amber below the second, red above it. */
function pressure(pct: number, warn: number, bad: number): string {
  return pct >= bad ? "#f87171" : pct >= warn ? "#fbbf24" : "#4ade80";
}

/** One labelled bar: the number that matters, drawn as well as written. */
function Meter({ label, pct, detail, warn = 75, bad = 90 }: {
  label: string;
  pct: number;
  detail: string;
  warn?: number;
  bad?: number;
}) {
  const color = pressure(pct, warn, bad);
  return (
    <div className="px-1.5 py-1">
      <div className="flex items-baseline gap-2 text-[11px]">
        <span className="w-10 shrink-0 text-muted">{label}</span>
        <span className="font-medium tabular-nums" style={{ color }}>
          {Math.round(pct)}%
        </span>
        <span className="ml-auto truncate text-[10px] text-muted">{detail}</span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-edge">
        <div
          className="h-full rounded-full transition-[width] duration-500"
          style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }}
        />
      </div>
    </div>
  );
}

/**
 * The machine, in the same box as the agents that are loading it.
 *
 * Polls only while it is the visible pane and the window has focus — this sits
 * next to a list of agents that are already competing for the CPU, so a monitor
 * that keeps sampling behind a game would be part of the problem it reports.
 */
function SystemPane({ height }: { height: number }) {
  const [s, setS] = useState<SystemStats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    let sampled = false;
    const tick = () => {
      // Not while the window is away or this column is folded (display:none),
      // but always once, or opening the tab unfocused says "Sampling…" for good.
      if (sampled && (!document.hasFocus() || (root.current && !root.current.offsetParent))) return;
      sampled = true;
      invoke<SystemStats>("system_stats")
        .then((v) => live && (setS(v), setErr(null)))
        .catch((e) => live && setErr(String(e)));
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, []);

  const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);

  return (
    <div ref={root} className="overflow-y-auto pr-0.5" style={{ height, maxHeight: AGENTS_PANE_MAX }}>
      {err && <div className="px-1.5 py-2 text-[11px] text-red-300">Couldn't read system stats: {err}</div>}
      {!err && !s && <div className="px-1.5 py-2 text-[11px] text-muted">Sampling…</div>}
      {s && (
        <>
          <Meter
            label="CPU"
            pct={s.cpu}
            detail={s.cores > 0 ? `${s.cores} cores` : ""}
          />
          <Meter
            label="RAM"
            pct={pct(s.memUsed, s.memTotal)}
            detail={`${fmtBytes(s.memAvailable)} free of ${fmtBytes(s.memTotal)}`}
          />
          {/* Swap is the one that actually predicts a stalled machine, so it
              turns amber far earlier than memory does. macOS sizes it on demand,
              so a total of 0 means none in use, which is worth seeing too. */}
          <Meter
            label="Swap"
            pct={pct(s.swapUsed, s.swapTotal)}
            detail={s.swapTotal > 0 ? `${fmtBytes(s.swapUsed)} / ${fmtBytes(s.swapTotal)}` : "none in use"}
            warn={25}
            bad={60}
          />
          <Meter
            label="Disk"
            pct={pct(s.diskUsed, s.diskTotal)}
            detail={`${fmtBytes(s.diskTotal - s.diskUsed)} free`}
            warn={85}
            bad={95}
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-1.5 pt-1.5 text-[11px] text-muted">
            <span className={s.pressure === "critical" ? "text-red-300" : s.pressure === "warn" ? "text-amber-300" : ""}>
              Memory pressure: {s.pressure}
            </span>
            {/* Windows has no load average; a permanent 0 would only mislead. */}
            {s.load1 > 0 && <span className="tabular-nums">Load {s.load1.toFixed(1)} on {s.cores} cores</span>}
            <span>Up {fmtUptime(s.uptimeSecs)}</span>
          </div>
        </>
      )}
    </div>
  );
}

/** A collapsed breadcrumb for an internal live-watch continuation — one muted
 *  line, click to reveal the full prompt (debugging only). */
function WatchTick({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-1">
      <button
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 text-[10px] text-muted hover:text-muted"
        title="Internal live-watch step — click for details"
      >
        <Icon name="eye" className="h-3 w-3" /> live watch · continuation <Icon name="chevron-right" className={`h-3 w-3 ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap break-words rounded-sm bg-well/40 px-2 py-1 text-[10px] text-muted">
          {content}
        </div>
      )}
    </div>
  );
}

/** A single proposed orchestration action — a confirm/dismiss card, or its
 *  resolved outcome. Nothing runs until the user clicks Confirm. */
function ActionCard({
  action,
  state,
  reason,
  onConfirm,
  onDismiss,
}: {
  action: OrchestratorAction;
  state?: ActionState;
  /** Why it failed, when known — shown verbatim so a dead dispatch is diagnosable. */
  reason?: string;
  onConfirm: () => void;
  onDismiss: () => void;
}) {
  const isDispatch = action.kind === "dispatch";
  const isReview = action.kind === "review";
  // Show the branch alongside the project so the user can see exactly which
  // worktree an action targets before confirming it — and, with Smart dispatch,
  // the model/effort the orchestrator chose, so a wrong tier is caught here.
  const choice = turnLabel(action);
  const target = `${action.branch ? `${action.project} (${action.branch})` : action.project}${choice ? ` · ${choice}` : ""}`;
  const doneLabel = isDispatch ? "Sent a task to" : isReview ? "Started review on" : "Stopped the agent in";
  const dismissLabel = isDispatch ? (
    <>
      Dispatch <Icon name="send" className="inline-block h-3.5 w-3.5 align-[-0.15em]" />
    </>
  ) : isReview ? "Review" : "Cancel";
  const verbLabel = isDispatch ? "Send task to" : isReview ? "Start review on" : "Stop the agent in";
  const verbIcon: IconName = isDispatch ? "send" : isReview ? "list-checks" : "square";

  // In flight. Worktree dispatch can sit here for seconds (git + dependency copy),
  // and silence is what made people click Confirm again, so say so plainly.
  if (state === "running") {
    return (
      <div className="flex items-center gap-1.5 rounded-sm border border-accent/30 bg-accent/10 px-2 py-1.5 text-xs text-accent">
        <span className="animate-pulse">●</span>
        <span>
          {isDispatch ? "Dispatching to" : isReview ? "Starting review on" : "Stopping"} <b>{target}</b>…
        </span>
      </div>
    );
  }
  if (state === "done") {
    return (
      <div className="rounded-sm border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-xs text-emerald-300">
        <Icon name="circle-check" className="inline-block h-3.5 w-3.5 align-[-0.15em]" /> {doneLabel} <b>{target}</b>
      </div>
    );
  }
  if (state === "dismissed") {
    return (
      <div className="rounded-sm border border-edge bg-edge/30 px-2 py-1.5 text-xs text-muted line-through">
        {dismissLabel} {target}
      </div>
    );
  }
  if (state === "error") {
    return (
      <div className="rounded-sm border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-xs text-red-300">
        <div>
          <Icon name="triangle-alert" className="inline-block h-3.5 w-3.5 align-[-0.15em]" /> Couldn't {isDispatch ? "dispatch to" : isReview ? "review" : "cancel"} "{target}".
        </div>
        {reason && <div className="mt-0.5 break-words text-[11px] text-red-300/80">{reason}</div>}
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-accent/40 bg-card px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Icon name={verbIcon} className="h-3.5 w-3.5" />
        <span className="text-grad">
          {verbLabel} {target}
        </span>
      </div>
      {isDispatch && (
        <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-sm bg-well/60 px-2 py-1 text-xs text-gray-300">
          {action.prompt}
        </div>
      )}
      <div className="mt-2 flex gap-2">
        <button
          onClick={onConfirm}
          className="inline-flex items-center gap-1.5 rounded-sm bg-accentfill px-2.5 py-1 text-xs font-medium text-onaccent hover:bg-accent/80"
        >
          <Icon name="check" className="h-3.5 w-3.5" /> Confirm
        </button>
        <button
          onClick={onDismiss}
          className="rounded-sm border border-edge px-2.5 py-1 text-xs text-muted hover:bg-edge/50"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
