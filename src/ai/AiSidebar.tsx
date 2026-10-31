import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatMessage } from "./AiClient";
import type { CommandBlock, ShellController, ShellSnapshot } from "../shell/ShellController";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { Markdown } from "../blocks/Markdown";
import { WorkingNode } from "../blocks/WorkingNode";
import { AgentVitals, useNow } from "../blocks/Vitals";
import strategyIcon from "../assets/strategy.png";
import { parseActions, type OrchestratorAction } from "./actions";
import { parseQa } from "../qa/parseQa";
import { isOpen as isQaOpen, qaHistory, qaKey, tally as qaTally, useQaHistory } from "../qa/qaHistory";
import { QaHistoryButton } from "../qa/QaHistoryButton";
import { usePromptHistory } from "../util/promptHistory";
import { HoverHint, HintRow } from "./HoverHint";
import { OrchestratorStatus } from "../blocks/StatusRow";
import { PendingStrip, type PendingItem } from "./PendingStrip";
import { UsagePane } from "./UsagePane";
import { notifyEvent } from "../notifications/notify";
import type { QaItem } from "../qa/qaTypes";
import { aggregateReviews, type ReviewSnapshot } from "../review/ReviewAgentController";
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
  STATUS_ORDER,
  isRunning,
  needsYou,
  type AgentStatus,
} from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import type { ActionState, Autonomy } from "../orchestrator/chatState";
import { sessionRegistry } from "../orchestrator/engineDeps";
import {
  lastAgentReport,
  lastDispatchAt,
  REPORT_CAP,
  truncate,
} from "../orchestrator/digest";
import { WatchState, type WatchTab } from "../orchestrator/liveWatch";
import { isWorktreeCwd } from "../orchestrator/resolve";

/** Write into the chat in front. The chats live in the session registry; a
 *  turn writes into the chat that asked instead (see `ask`). */
function setMessages(fn: (m: ChatMessage[]) => ChatMessage[]): void {
  sessionRegistry.foreground().update(fn);
}

/** A turn the live watch still waits on: the agent is working, or its Done
 *  gate (Settings, Review) is still deciding whether its done counts. */
function inFlight(s: ShellSnapshot | undefined): boolean {
  return !!s?.agentBusy || s?.agentDoneGate?.state === "running";
}

/** A tab as live watch sees it, read from the controller NOW (not from the
 *  render-time snapshot map). The report and dispatch time are read lazily: the
 *  watch only asks for them on a busy to idle edge, as before the move. */
function watchTab(p: ProjectRef): WatchTab {
  const snap = p.controller.getSnapshot();
  return {
    id: p.id,
    name: p.name,
    inFlight: inFlight(snap),
    halted: !!snap.agentHalt,
    get report() {
      return lastAgentReport(snap.blocks, REPORT_CAP);
    },
    get lastDispatchAt() {
      return lastDispatchAt(snap.blocks);
    },
  };
}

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

/** Subscribe to every project's REVIEW-agent store and re-render on any change —
 *  so the QA-handoff watcher sees verdicts land in real time. */
function useAllReviews(projects: ProjectRef[]): Map<string, ReviewSnapshot> {
  const [, force] = useReducer((x) => x + 1, 0);
  const ids = projects.map((p) => p.id).join(",");
  useEffect(() => {
    const unsubs = projects.map((p) => p.controller.review.subscribe(force));
    return () => unsubs.forEach((u) => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  const map = new Map<string, ReviewSnapshot>();
  for (const p of projects) map.set(p.id, p.controller.review.getSnapshot());
  return map;
}

/**
 * Workspace-wide AI assistant. It has live context of EVERY open project — the
 * terminal blocks and the agent's messages/tool-calls — so the user can ask
 * about and coordinate work across all of them from one place. The "Agents"
 * overview lets the user jump to a project or cancel a running agent.
 */
export function AiSidebar({ tabs, onSelect, onOpenStrategy, width }: Props) {
  // The status colours are drawn through inline styles, so they are adapted
  // here rather than by the light-mode rules in styles.css.
  const adapt = useAdapt();
  const snaps = useAllSnapshots(tabs);
  const reviews = useAllReviews(tabs);
  // Chat sessions live in the registry (loaded, merged and stored there); the
  // chat in front is what this panel shows.
  const registry = useSyncExternalStore(sessionRegistry.subscribe, sessionRegistry.getSnapshot);
  const sessions = registry.chats;
  const chatId = registry.foregroundId;
  const front = sessionRegistry.foreground();
  const frontSnap = useSyncExternalStore(front.subscribe, front.getSnapshot);
  const [sessionMenu, setSessionMenu] = useState(false);
  // A switch from anywhere (the phone too) closes the Chats popover.
  useEffect(() => setSessionMenu(false), [chatId]);
  const [chatSearch, setChatSearch] = useState("");
  /** The chat whose Delete was clicked once; a second click deletes it. */
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  const messages = frontSnap.messages;
  const [input, setInput] = useState("");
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
  // Autonomy (persisted). `confirm`: every proposed action waits for a click.
  // `auto`: proposed actions run on their own, and the orchestrator decides
  // for itself when to start, stop or re-dispatch agents instead of asking.
  // `liveWatch`: after a dispatch, keep driving the plan — each time a watched
  // agent finishes a turn, the assistant is auto-pinged to take the next step.
  const flags0 = loadJSON<{ autoRun?: boolean; autonomy?: string; liveWatch?: boolean }>(KEY.orchestrator, {});
  const [autonomy, setAutonomy] = useState<Autonomy>(
    // `autoRun` is the old boolean; "autonomous" was a short-lived third state
    // that is now what Auto means.
    flags0.autonomy === "confirm" || (!flags0.autonomy && !flags0.autoRun) ? "confirm" : "auto",
  );
  const [liveWatch, setLiveWatch] = useState(!!flags0.liveWatch);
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
  const [pane, setPane] = useState<"agents" | "system" | "usage">("agents");
  // Status filter for the Agents panel ("all" = no filter).
  const [agentFilter, setAgentFilter] = useState<AgentStatus | "all">("all");
  useEffect(() => { saveJSON(KEY.agentsPanelH, agentsPanelH); }, [agentsPanelH]);
  // The orchestrator's account (CLAUDE_CONFIG_DIR) for the claude transport — its
  // provider/model/profile are configured in Settings, not from a header picker.
  const activeProfile = profiles.find((p) => p.id === profileId) ?? null;

  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Live watch's bookkeeping: the watched ids, the busy to idle edges, the
  // reports already pinged, the step counter and the continuation flag.
  const watchRef = useRef(new WatchState());
  // Latest liveWatch, read when a session reports a dispatch.
  const liveWatchRef = useRef(liveWatch);
  liveWatchRef.current = liveWatch;
  // Guards the one-shot reconcile so it runs once per mount, after tabs exist.
  const reconciledRef = useRef(false);
  // One-shot guard so the spend brake fires stopAll once (re-arms when back under).
  const spendTrippedRef = useRef(false);

  // Persist the live-watch set + step counter so a dev-server reload or crash
  // doesn't silently drop the agents we're following (the refs themselves are
  // ephemeral). Call after every mutation of watchRef.
  const saveWatch = useCallback(() => {
    saveJSON(KEY.watch, watchRef.current.toSaved());
  }, []);

  useEffect(() => {
    saveJSON(KEY.orchestrator, { autonomy, liveWatch });
    watchRef.current.setEnabled(liveWatch, liveWatch ? tabs.map(watchTab) : []);
    saveWatch();
    // Switching to Auto runs the newest reply's open cards in the chat in front.
    sessionRegistry.foreground().flagsChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autonomy, liveWatch]);

  // Reconcile after a reload/crash: the busy→idle edge the watcher relies on can
  // be lost if the component remounts while a watched agent runs (or finishes
  // while we're gone). Restore the persisted watch set, re-seed prevBusy from the
  // agents' REAL current state, and if a watched agent already went idle while we
  // were away, resume the plan now instead of stalling silently.
  useEffect(() => {
    if (reconciledRef.current || !tabs.length) return;
    reconciledRef.current = true;
    if (!liveWatch) return;
    const saved = loadJSON<{ ids: string[]; steps: number }>(KEY.watch, { ids: [], steps: 0 });
    if (!saved.ids.length) return;
    const finished = watchRef.current.reconcile(saved, tabs.map(watchTab));
    saveWatch();
    if (finished && !thinking) continueAfterAgent(finished);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, liveWatch]);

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
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [input]);

  // Keep the memory store in step with settings. It owns the resident index, so
  // switching the toggle off frees the RAM rather than merely stopping writes.
  useEffect(() => {
    memoryStore.configure({
      enabled: settings.memory.enabled,
      retentionMonths: settings.memory.retentionMonths,
    });
  }, [settings.memory.enabled, settings.memory.retentionMonths]);

  /** Start a fresh conversation (the current one stays saved in the list). The
   *  registry tells this panel to reset its live watch (see bindWatch below). */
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
  const anyThinking = sessionRegistry.anyThinking();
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
  // The chat a live-watch continuation was asked in: only its reply can end the plan.
  const watchChatRef = useRef<string | null>(null);
  // This panel's live watch (it moves into the session in 3.4): a plan or a new
  // chat resets it, and the sessions report each dispatch and reply to it.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  useEffect(
    () =>
      sessionRegistry.bindWatch({
        clear: () => {
          watchRef.current.clear();
          saveWatch();
        },
        resetSteps: () => {
          watchRef.current.resetSteps();
          saveWatch();
        },
        /** Start watching a freshly-dispatched agent in live watch (follow to finish). */
        dispatched: (id) => {
          if (!liveWatchRef.current) return;
          watchRef.current.dispatched(id, true);
          saveWatch();
        },
        // A watch continuation that proposes no new step usually just means "nothing
        // more to dispatch right now". Only treat it as plan-complete when NO watched
        // agent is still running — otherwise the agents still in flight must stay in
        // the watch set so their completion re-pings us. (Clearing it unconditionally
        // here was the bug where remaining parallel agents finished into silence.)
        afterReply: (chat, actions) => {
          const watch = watchRef.current;
          if (!watch.consumedContinuation || chat !== watchChatRef.current) return;
          let stillRunning = false;
          if (actions === 0) {
            // A paused agent is still in flight: it resumes on its own, and its
            // report must still ping when it lands.
            stillRunning = [...watch.watched].some((id) => {
              const snap = tabsRef.current.find((t) => t.id === id)?.controller.getSnapshot();
              return inFlight(snap) || !!snap?.agentHalt;
            });
          }
          watch.afterReply(actions, stillRunning);
          if (actions === 0 && !stillRunning) saveWatch();
        },
      }),
    [saveWatch],
  );
  // Send now on a queued message: end the turn's current step so it reads it.
  const sendNow = () => front.sendNow();

  /** Emergency stop — like hitting Escape on the whole workspace. Cancels the
   *  orchestrator's in-flight turn AND every running agent, and stops the live-
   *  watch loop so nothing auto-continues. */
  const stopAll = useCallback(() => {
    // Every chat's turn: the one in front, and any still running behind it.
    // Stop means nothing starts again on its own, the messages waiting for the
    // next turn and a parked turn included.
    for (const id of sessionRegistry.liveIds()) {
      const s = sessionRegistry.get(id)!;
      s.stopTurn();
      s.dismissParked();
    }
    // Halt the autonomy loop so a finished agent can't re-ping the orchestrator.
    watchRef.current.clear();
    saveWatch();
    // Stop every agent that's currently working, and every pause waiting to
    // resume: stop means nothing starts again on its own.
    for (const p of tabs) {
      if (p.controller.getSnapshot().agentBusy) p.controller.cancelAgent();
      p.controller.clearHalt();
    }
  }, [tabs, saveWatch]);


  // The cards and QA run in the chat in front's session.
  const runAction = useCallback((key: string, a: OrchestratorAction) => void front.runAction(key, a), [front]);
  const dismissAction = useCallback((key: string) => front.dismissAction(key), [front]);
  const startQa = useCallback((items: QaItem[], qaId?: string) => front.startQa(items, qaId), [front]);

  // QA sessions waved out of the strip for this run. They stay in QA history
  // (the header button); this only stops them asking again until restart.
  const [qaHidden, setQaHidden] = useState<Set<string>>(() => new Set());
  const qaSessions = useQaHistory();
  const jumpTo = useCallback((i: number) => {
    const el = logRef.current?.querySelector<HTMLElement>(`[data-msg="${i}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("octo-flash");
    void el.offsetWidth; // restart the animation
    el.classList.add("octo-flash");
  }, []);

  /** Everything the orchestrator is waiting on you for: unanswered action
   *  cards, actions that failed, a QA offer not yet opened, and agent tabs the
   *  watchdog flagged (waiting, with nothing running to wake them). Recomputed
   *  from the chat and the tabs, nothing extra is stored. */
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
          icon: st === "error" ? "❌" : a.kind === "dispatch" ? "🚀" : a.kind === "review" ? "🔍" : "🛑",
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
    const keyAt = new Map(messages.map((m, i) => [qaKey(m.content), i]));
    for (const sess of qaSessions) {
      if (!isQaOpen(sess) || qaHidden.has(sess.id)) continue;
      const msgIdx = [sess.key, ...(sess.keys ?? [])]
        .map((k) => (k ? keyAt.get(k) : undefined))
        .filter((i): i is number => i !== undefined);
      const newest = msgIdx.length ? Math.max(...msgIdx) : undefined;
      const left = qaTally(sess).pending;
      const n = sess.items.length;
      out.push({
        // The count is part of the key so a session that grows announces itself again.
        key: `qa:${sess.id}:${n}`,
        icon: "🔍",
        label: `QA ${n} feature${n > 1 ? "s" : ""}${sess.results && left < n ? ` (${left} left)` : ""}: ${sess.items.map((q) => q.title).join(", ")}`,
        state: "pending",
        onJump: () => (newest !== undefined ? jumpTo(newest) : startQa(sess.items, sess.id)),
        onConfirm: () => startQa(sess.items, sess.id),
        onDismiss: () => setQaHidden((h) => new Set(h).add(sess.id)),
      });
    }
    if (parked) {
      out.push({
        key: `parked:${parked.text.slice(0, 40)}`,
        icon: "⏸",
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
  }, [messages, actionState, actionErr, qaSessions, qaHidden, jumpTo, runAction, dismissAction, startQa, parked, ask]);

  // Tabs the watchdog flagged. `snaps` is new on every render, so the rows are
  // rebuilt only when the set of flags (or a flagged tab's name) changes. The
  // tab told you itself (agentWaiting), so these never announce here.
  const waiting = tabs.flatMap((t) => {
    const w = snaps.get(t.id)?.agentWaiting;
    return w ? [{ t, w }] : [];
  });
  const waitingSig = waiting.map(({ t, w }) => `${t.id}:${w.at}:${t.name}`).join("|");
  const waitingItems = useMemo<PendingItem[]>(
    () =>
      waiting.map(({ t, w }) => ({
        key: `wait:${t.id}:${w.at}`,
        icon: "⏳",
        label: `${t.name} is waiting${w.on ? ` (${w.on})` : ""} with nothing running to wake it`,
        state: "pending" as const,
        title: `Open ${t.name}`,
        onJump: () => onSelect(t.id),
        onDismiss: () => t.controller.dismissWaiting(),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [waitingSig, onSelect],
  );
  const pendingItems = useMemo(() => [...chatItems, ...waitingItems], [chatItems, waitingItems]);


  // Announce a new thing to answer. Only in Confirm mode for action cards: in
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
        notifyEvent("orchestratorAction", "🚀", "An action is waiting for your Confirm", item.label, { project: "Orchestrator" });
      }
    }
    for (const key of [...seen]) {
      if (!pendingItems.some((i) => i.key === key)) seen.delete(key);
    }
  }, [pendingItems, autonomy]);

  /** A watched agent finished a turn — ping the assistant to continue the plan. */
  const continueAfterAgent = useCallback(
    (name: string) => {
      // While the orchestrator is parked a ping would hit the same limit and
      // push the parked message out; the resend reads fresh digests anyway.
      if (sessionRegistry.foreground().getSnapshot().parked) return;
      const begun = watchRef.current.beginContinuation();
      saveWatch();
      if (!begun.ok) {
        setMessages((m) => [...m, { role: "assistant", content: begun.stopMessage }]);
        return;
      }
      // Keep this message SHORT — the agent's actual report lives in the freshly
      // rebuilt system digest below (which never accumulates), so embedding it
      // here would bloat the thread every turn (and overflow the CLI prompt).
      watchChatRef.current = sessionRegistry.foreground().id;
      void ask(
        `👁 (live watch) The agent in "${name}" finished a turn. Read its latest report in the projects context, TRUST it, and advance the plan: dispatch ONLY the real next step — or, if everything is complete, reply briefly to the user WITHOUT an actions block.`,
      );
    },
    [ask, saveWatch],
  );


  // Live watch: when a watched agent goes busy→idle, continue the plan. No dep
  // array — it inspects the freshest snapshots on each render (the snapshot store
  // re-renders us whenever an agent's busy state flips).
  useEffect(() => {
    // Read the controllers LIVE, not the render-time `snaps` map (see
    // WatchState.scan for why that was a bug).
    const name = watchRef.current.scan(
      tabs.filter((p) => watchRef.current.watched.has(p.id)).map(watchTab),
      { enabled: liveWatch, thinking },
    );
    if (name !== null) continueAfterAgent(name);
  });

  // Record every finished agent turn into workspace memory. Separate from live
  // watch on purpose: that only tracks agents the orchestrator dispatched, while
  // memory should capture ALL work — including tasks the user ran by hand, which
  // are exactly the ones nothing else in the app remembers.
  const memBusyRef = useRef(new Map<string, boolean>());
  const memSeenRef = useRef(new Set<string>());
  useEffect(() => {
    if (!settings.memory.enabled) return;
    for (const p of tabs) {
      const snap = snaps.get(p.id);
      const busy = !!snap?.agentBusy;
      const prev = memBusyRef.current.get(p.id) ?? false;
      memBusyRef.current.set(p.id, busy);
      if (!(prev && !busy) || !snap) continue;
      const report = lastAgentReport(snap.blocks, 4000);
      if (!report) continue;
      // A turn that ends without producing a new report (cancelled, or a no-op)
      // must not re-store the previous one on every settle.
      const key = `${p.id}:${report.at}`;
      if (memSeenRef.current.has(key)) continue;
      memSeenRef.current.add(key);
      const cwd = snap.cwd || "";
      memoryStore.remember({
        kind: "report",
        project: p.name,
        branch: isWorktreeCwd(cwd) ? p.name : null,
        cwd,
        text: report.text,
        createdAt: report.at,
      });
    }
  });

  // Record review verdicts. Kept separate from reports because a verdict is a
  // judgement about the work ("this was blocked because X"), which is what a
  // later "did we ever hit this problem?" question needs — and it's ranked higher.
  const memVerdictRef = useRef(new Set<string>());
  useEffect(() => {
    if (!settings.memory.enabled) return;
    for (const p of tabs) {
      const rev = p.controller.review.getSnapshot();
      if (!rev.active || rev.busy || !rev.verdict) continue;
      const summary = rev.verdict.summary?.trim();
      if (!summary) continue;
      const key = `${p.id}:${rev.verdict.blocking ? "block" : "pass"}:${summary.slice(0, 80)}`;
      if (memVerdictRef.current.has(key)) continue;
      memVerdictRef.current.add(key);
      const cwd = p.controller.getCwd();
      memoryStore.remember({
        kind: "review",
        project: p.name,
        branch: isWorktreeCwd(cwd) ? p.name : null,
        cwd,
        text: `Review ${rev.verdict.blocking ? "BLOCKED" : "PASSED"}: ${summary}`,
        meta: { blocking: rev.verdict.blocking },
      });
    }
  });

  // QA handoff (event-driven): when the review agent is enabled and EVERY active
  // review has finished with no blocking findings, ping the orchestrator ONCE to
  // offer QA. A blocking finding (or a review still running) holds the gate — the
  // user resolves it in the project's Review view first. No dep array: it reads the
  // freshest review snapshots (the review store re-renders us on every change).
  const reviewReadyRef = useRef(false);
  const blockingSeenRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!settings.reviewAgent.enabled) return;
    const agg = aggregateReviews([...reviews.values()]);
    if (agg.readyForQa && !reviewReadyRef.current && !thinking) {
      reviewReadyRef.current = true;
      void ask(
        "👁 (review agents) All automated code reviews finished with NO blocking issues. If the dispatched work is complete, tell the user briefly and offer QA — emit an ```octo-qa block for the finished features.",
      );
    } else if (!agg.anyActive || agg.pending > 0 || agg.blocking.length > 0) {
      reviewReadyRef.current = false; // re-arm once reviews are running/gone/blocking
    }
    // A blocking verdict stops the lane until someone reads it, so say so once
    // per project rather than on every re-render of the same verdict.
    for (const summary of agg.blocking) {
      if (blockingSeenRef.current.has(summary)) continue;
      blockingSeenRef.current.add(summary);
      notifyEvent("reviewBlocking", "🔎", "A review found a blocking issue", summary);
    }
  });

  // Route every project's per-block "Ask AI" button to this one assistant.
  useEffect(() => {
    for (const p of tabs) {
      // Stop pressed on this agent → drop it from live watch so the busy→idle edge
      // the cancel produces doesn't fire a continuation that re-drives it.
      p.controller.onUserStopped = () => {
        watchRef.current.userStopped(p.id);
        saveWatch();
      };
      p.controller.onAskAi = (block: CommandBlock) => {
        onSelect(p.id);
        const q =
          block.status === "error"
            ? `In project "${p.name}" this command failed (exit ${block.exitCode}). What went wrong and how do I fix it?\n\n$ ${block.command}\n${truncate(block.outputText)}`
            : `In project "${p.name}", explain this output:\n\n$ ${block.command}\n${truncate(block.outputText)}`;
        watchRef.current.resetSteps();
        saveWatch();
        void ask(q);
      };
    }
  }, [tabs, ask, onSelect, saveWatch]);

  // How many watched agents are currently working — the compact live status.
  const watchingNow = liveWatch
    ? watchRef.current.watchingNow(
        tabs.map((p) => ({ id: p.id, name: p.name, inFlight: inFlight(snaps.get(p.id)), halted: false, report: null, lastDispatchAt: 0 })),
      )
    : 0;
  const watchStep = watchRef.current.steps;
  // Anything in flight to stop: any chat's orchestrator turn, or any busy agent.
  const anyAgentBusy = tabs.some((p) => snaps.get(p.id)?.agentBusy);
  const canStop = anyThinking || anyAgentBusy;

  // Session spend brake. Costs accumulate per agent only when billed per-token
  // (API key); on a subscription costUsd stays 0, so the brake is effectively
  // inert there (documented in Settings).
  const totalCostUsd = tabs.reduce((sum, p) => sum + (snaps.get(p.id)?.agentTokens?.costUsd ?? 0), 0);
  const spendLimit = settings.spendLimitUsd;
  const overSpend = spendLimit != null && totalCostUsd >= spendLimit;
  useEffect(() => {
    if (overSpend && !spendTrippedRef.current) {
      spendTrippedRef.current = true;
      stopAll();
      setMessages((m) => [
        ...m,
        {
          role: "assistant",
          content: `🛑 You hit the session cost limit ($${spendLimit?.toFixed(2)} / session, current $${totalCostUsd.toFixed(2)}). Stopped the orchestrator + agents. Raise or remove the limit in Settings to continue.`,
        },
      ]);
    } else if (!overSpend) {
      spendTrippedRef.current = false; // re-arm when back under (e.g. limit raised)
    }
  }, [overSpend, spendLimit, totalCostUsd, stopAll]);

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

  return (
    <aside
      className="flex shrink-0 flex-col gap-2 overflow-hidden rounded-xl border border-edge bg-panel p-2"
      style={{ width }}
    >
      {/* Title, then a compact single-row button strip beneath it. */}
      <div className="px-1">
        <div className="flex items-center gap-1.5">
          <span className="text-grad text-sm font-semibold">Orchestrator</span>
          {thinking && (
            <span className="text-[11px]">
              <AgentVitals label="orchestrator" startedAt={thinkingSince} lastEventAt={thinkingSince} quietMs={180_000} stuckMs={420_000} compact />
            </span>
          )}
          <OrchestratorStatus
            provider={aiProvider}
            profile={supportsProfile(aiProvider) ? activeProfile : null}
            model={modelLabelFor(modelsFor(aiProvider), aiModel) ?? aiModel ?? "Default"}
          />
        </div>
        {/* One panel split by a single centre divider: Strategy (the primary
            planning entry) on the left, the run-controls cluster on the right,
            reading as two glued panels joined by that vertical line. The panel
            can be as narrow as 232px, so the cluster wraps rather than clipping
            its last button. */}
        <div className="mt-1 flex items-stretch overflow-hidden rounded-lg border border-edge bg-card">
          {onOpenStrategy && (
            <div className="flex items-center px-1 py-1">
              <button
                onClick={onOpenStrategy}
                title="Strategy Mode — plan complex work with a moderated multi-agent discussion before coding"
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold text-accent hover:bg-accent/15"
              >
                <img src={strategyIcon} alt="" className="h-6 w-6 object-contain" />
                Strategy
              </button>
            </div>
          )}
          <div className="w-px self-stretch bg-edge" />
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1 px-1.5 py-1">
          <button
            onClick={stopAll}
            disabled={!canStop}
            title="Stop everything — orchestrator + all agents (like Escape)"
            className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-semibold ${
              canStop
                ? "bg-red-500/25 text-red-200 hover:bg-red-500/35"
                : "border border-edge text-muted/50"
            }`}
          >
            <span className="text-sm leading-none">⏹</span> Stop
          </button>
          <QaHistoryButton onOpen={(s) => startQa(s.items, s.id)} />
          <button
            onClick={() => {
              setChatSearch("");
              setSessionMenu(true);
            }}
            title="Chats — new chat + switch/search existing"
            className="inline-flex h-6 items-center gap-1 rounded-sm border border-[#7c5cff]/50 px-1.5 text-[10px] text-muted hover:bg-[#7c5cff]/15 hover:text-gray-200"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="url(#chat-grad)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0" aria-hidden>
              <defs>
                <linearGradient id="chat-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="24">
                  <stop offset="0%" stopColor="#e879f9" />
                  <stop offset="100%" stopColor="#7c5cff" />
                </linearGradient>
              </defs>
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
            </svg>
            {sessions.length}
          </button>
          <HoverHint
            hint={
              <>
                <span className="mb-1 block text-muted">Click to switch. How much the orchestrator does on its own:</span>
                <HintRow icon="🔒" label="Confirm" active={autonomy === "confirm"}>Every proposed action waits for your click.</HintRow>
                <HintRow icon="🔓" label="Auto" active={autonomy === "auto"}>Proposed actions run without a click, and it decides by itself when to start, stop or re-dispatch agents. It stops to ask only for a product decision it can't work out.</HintRow>
              </>
            }
          >
            <button
              onClick={() => setAutonomy((v) => (v === "confirm" ? "auto" : "confirm"))}
              className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium ${
                autonomy === "auto" ? "bg-amber-500/20 text-amber-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
              }`}
            >
              <span className="text-sm leading-none">{autonomy === "auto" ? "🔓" : "🔒"}</span>{" "}
              {autonomy === "auto" ? "Auto" : "Confirm"}
            </button>
          </HoverHint>
          <HoverHint
            hint={
              <>
                <HintRow icon="👁" label="Watch" active={liveWatch}>Live watch: each time an agent it dispatched finishes a turn, the orchestrator is pinged to take the next step, until it says the plan is done. Shows how many agents it is following and the step count.</HintRow>
                <HintRow icon="👁" label="Watch off" active={!liveWatch}>Agents finish into silence; you bring the results back yourself.</HintRow>
              </>
            }
          >
            <button
              onClick={() => setLiveWatch((v) => !v)}
              className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium ${
                liveWatch ? "bg-emerald-500/20 text-emerald-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
              }`}
            >
              {liveWatch && watchingNow > 0 && <WorkingNode />}
              <span className="text-sm leading-none">👁</span>{" "}
              <span className="truncate">
                {liveWatch
                  ? watchingNow > 0
                    ? `${watchingNow} working${watchStep > 0 ? ` · #${watchStep}` : ""}`
                    : "Watch"
                  : "Watch"}
              </span>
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
                ✕
              </button>
            </div>
            <button
              onClick={newChat}
              className="flex items-center gap-2 border-b border-edge px-3 py-2.5 text-left text-sm font-medium text-accent hover:bg-edge/50"
            >
              <span className="text-base leading-none">✚</span> New chat
            </button>
            <div className="border-b border-edge p-2">
              <input
                value={chatSearch}
                onChange={(e) => setChatSearch(e.target.value)}
                autoFocus
                placeholder="Search chats…"
                className="w-full rounded-lg border border-edge bg-card px-3 py-1.5 text-sm text-gray-100 outline-hidden placeholder:text-muted/50 focus:border-accent"
              />
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto py-1">
              {sessions
                .filter((s) => (s.title || "New chat").toLowerCase().includes(chatSearch.toLowerCase().trim()))
                .map((s) => {
                  // Two clicks to delete: a stray click on a row's edge used to
                  // drop the whole chat, and its ✕ matched the popover's close.
                  const armed = armedDelete === s.id;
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
                        {armed ? "Delete?" : "Delete"}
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

      {/* Agents pane — status tabs (filter + live counts) + jump + cancel. */}
      <div className="shrink-0 overflow-hidden rounded-lg border border-edge bg-card px-2 pt-2">
        <div className="mb-1.5 flex flex-wrap items-center gap-1">
          {agentTabs.map((t) => {
            const active = agentFilter === t.id;
            const empty = t.count === 0 && t.id !== "all";
            const dot = t.id === "all" ? null : STATUS_COLOR[t.id];
            return (
              <button
                key={t.id}
                onClick={() => setAgentFilter(t.id)}
                disabled={empty}
                className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  active ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50"
                } ${empty ? "opacity-40" : ""}`}
              >
                {dot && <span className="h-1.5 w-1.5 rounded-full" style={{ background: dot }} />}
                {t.label}
                <span className={active ? "text-accent" : "text-muted/70"}>{t.count}</span>
              </button>
            );
          })}
          <div className="ml-auto flex items-center gap-0.5">
            {([
              ["agents", "☰ Agents", "The agent list"],
              ["usage", "◔ Usage", "Session and weekly usage for every account"],
              ["system", "⌗ System", "This machine's CPU, memory and disk"],
            ] as const).map(([id, label, title]) => (
              <button
                key={id}
                onClick={() => setPane(id)}
                title={title}
                className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  pane === id ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {pane === "system" ? (
          <SystemPane height={agentsPanelH} />
        ) : pane === "usage" ? (
          <UsagePane height={agentsPanelH} />
        ) : (
        <div className="space-y-0.5 overflow-y-auto pr-0.5" style={{ height: agentsPanelH }}>
          {visibleAgents.length === 0 && (
            <div className="px-1.5 py-2 text-[11px] text-muted">No agents here.</div>
          )}
          {visibleAgents.map(({ p, status }) => {
            const running = isRunning(status);
            return (
              <div
                key={p.id}
                className={`flex items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-edge/50 ${
                  status === "idle" ? "opacity-55" : ""
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? "animate-pulse" : ""}`}
                  style={{ background: adapt(STATUS_COLOR[status], 2.2) }}
                />
                <button onClick={() => onSelect(p.id)} className="flex-1 truncate text-left text-gray-200">
                  {p.name}
                </button>
                {watchRef.current.watched.has(p.id) && (
                  <span title="Being watched (live watch)" className="text-[10px] text-emerald-300/80">
                    👁
                  </span>
                )}
                {/* 10px text, so it asks for the ratio text needs rather than
                    the lower one that suits the dot above. */}
                <span className="text-[10px]" style={{ color: adapt(STATUS_COLOR[status], 4) }}>
                  {STATUS_SHORT[status]}
                </span>
                {running && (
                  <button
                    onClick={() => p.controller.cancelAgent()}
                    title="Cancel agent"
                    className="rounded-sm px-1 text-red-300 hover:bg-red-500/20"
                  >
                    ✕
                  </button>
                )}
              </div>
            );
          })}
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
              {clean && <Markdown text={clean} />}
              {qa.items.length > 0 && (
                <button
                  onClick={() => startQa(qa.items, qaHistory.add({ items: qa.items, key: qaKey(m.content) }))}
                  className="mt-2 w-full rounded-sm bg-emerald-500/20 px-2 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/30"
                >
                  🔍 Open QA Mode ({qa.items.length} feature{qa.items.length > 1 ? "s" : ""})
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
                      className="w-full rounded-sm bg-accent/20 px-2 py-1 text-xs font-medium text-accent hover:bg-accent/30"
                    >
                      ▶ Run all ({pending.length})
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {thinking && (
          <div className="px-0.5 text-xs">
            {/* The orchestrator turn is one blocking CLI call, so there is no
                heartbeat: quiet and stuck are wall-clock only, with longer
                thresholds than an agent (it reads the whole workspace first). */}
            <AgentVitals label="orchestrator" startedAt={thinkingSince} lastEventAt={thinkingSince} quietMs={180_000} stuckMs={420_000} onStop={stopAll} />
          </div>
        )}
      </div>

      <PendingStrip items={pendingItems} onRunAll={(rows) => rows.forEach((it) => it.onConfirm?.())} />

      <div
        className="border-t border-edge p-2"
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
              ✕
            </button>
          </div>
        )}
        {drops.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {drops.map((p, i) => (
              <span
                key={`${p}-${i}`}
                className="flex items-center gap-1 rounded-sm border border-edge bg-card px-1.5 py-0.5 text-[11px] text-gray-200"
              >
                <span className="shrink-0">📎</span>
                <span className="max-w-[160px] truncate" title={p}>{p.split(/[\\/]/).pop() || p}</span>
                <button
                  onClick={() => setDrops((d) => d.filter((_, j) => j !== i))}
                  title="Remove"
                  className="text-muted hover:text-red-300"
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
        <div
          className={`flex items-start gap-2 rounded-lg border bg-panel px-3 py-2.5 focus-within:border-accent ${
            dropping ? "border-accent bg-accent/5" : "border-accent/40"
          }`}
        >
          {/* Same font-size + line-height as the textarea: the icon's line box
              equals the text's first line, so they align by construction
              instead of by a hand-tuned offset (which drifted between WebView2
              and WebKit). */}
          <span className="select-none text-sm font-semibold leading-relaxed text-accent">✦</span>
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
                watchRef.current.resetSteps();
                saveWatch();
                front.send(v, now);
                setInput("");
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
                  ? "Enter = the orchestrator reads it at its next step · Cmd+Enter = read it now"
                  : "Enter = stop this turn and ask again with this added"
            }
            className="max-h-[220px] flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-relaxed text-gray-100 caret-accent outline-hidden placeholder:text-muted/50"
          />
        </div>
      </div>
      </div>
    </aside>
  );
}

/** A collapsed breadcrumb for an internal live-watch continuation — one muted
 *  line, click to reveal the full prompt (debugging only). */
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
        <span className="ml-auto truncate text-[10px] text-muted/80">{detail}</span>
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

  useEffect(() => {
    let live = true;
    const tick = () => {
      if (!document.hasFocus()) return;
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
    <div className="overflow-y-auto pr-0.5" style={{ height }}>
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
            detail={`${fmtBytes(s.memUsed)} / ${fmtBytes(s.memTotal)}`}
          />
          {s.swapTotal > 0 && (
            // Swap is the one that actually predicts a stalled machine, so it
            // turns amber far earlier than memory does.
            <Meter
              label="Swap"
              pct={pct(s.swapUsed, s.swapTotal)}
              detail={`${fmtBytes(s.swapUsed)} / ${fmtBytes(s.swapTotal)}`}
              warn={25}
              bad={60}
            />
          )}
          <Meter
            label="Disk"
            pct={pct(s.diskUsed, s.diskTotal)}
            detail={`${fmtBytes(s.diskTotal - s.diskUsed)} free`}
            warn={85}
            bad={95}
          />
          <div className="flex items-center gap-3 px-1.5 pt-1.5 text-[10px] text-muted">
            <span>up {fmtUptime(s.uptimeSecs)}</span>
            {/* Windows has no load average; a permanent 0 would only mislead. */}
            {s.load1 > 0 && <span>load {s.load1.toFixed(2)}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function WatchTick({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-1">
      <button
        onClick={() => setOpen((o) => !o)}
        className="text-[10px] text-muted/60 hover:text-muted"
        title="Internal live-watch step — click for details"
      >
        👁 live watch · continuation {open ? "▾" : "▸"}
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap break-words rounded-sm bg-well/40 px-2 py-1 text-[10px] text-muted/70">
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
  const dismissLabel = isDispatch ? "Dispatch →" : isReview ? "Review" : "Cancel";
  const verbLabel = isDispatch ? "Send task to" : isReview ? "Start review on" : "Stop the agent in";
  const verbIcon = isDispatch ? "🚀" : isReview ? "🔍" : "🛑";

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
        ✓ {doneLabel} <b>{target}</b>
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
          ⚠️ Couldn't {isDispatch ? "dispatch to" : isReview ? "review" : "cancel"} "{target}".
        </div>
        {reason && <div className="mt-0.5 break-words text-[11px] text-red-300/80">{reason}</div>}
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-accent/40 bg-card px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <span>{verbIcon}</span>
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
          className="rounded-sm bg-accentfill px-2.5 py-1 text-xs font-medium text-onaccent hover:bg-accent/80"
        >
          ✓ Confirm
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
