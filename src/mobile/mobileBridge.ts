// Answers the mobile server's questions about live app state.
//
// The server can't read this itself, and that isn't an oversight. The project
// list lives in localStorage, and everything that matters on a phone — which
// agent is busy, what it just said, what the last command printed — lives only in
// memory in the ShellControllers. The database has none of it. So the server asks
// the running app, exactly the way approval.rs asks the user for a decision.
//
// Answers are DERIVED here rather than shipped raw: a session's blocks are a
// single JSON blob of hundreds of KB, which is fine on the desktop and
// unacceptable over mobile data. Every reply is trimmed and paginated.

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { storedAgent, type Block, type ShellController } from "../shell/ShellController";
import { settingsStore } from "../settings/settingsStore";
import { orchestratorControl, sendPlanToOrchestrator } from "../strategy/orchestratorBridge";

/** What the server sends us. */
interface AskEvent {
  id: string;
  kind: string;
  params: Record<string, unknown>;
}

/** The projects the bridge can see, supplied by App. A tab not built yet
 *  (Task 4.3b) has no controller: it lists from its data, and opening it or
 *  sending it a task builds it first. */
export interface BridgeProject {
  id: string;
  name: string;
  cwd: string;
  controller?: ShellController;
}

/** Longest single text we'll send. A phone shows a few lines; the rest is noise
 *  that costs the user's data plan. */
const TEXT_CAP = 1500;
/** Command output is the worst offender — a build log is megabytes. */
const OUTPUT_CAP = 800;

function truncate(s: string, max: number): string {
  const t = s ?? "";
  return t.length > max ? t.slice(0, max) + "…" : t;
}

/** One block, flattened to what a phone can actually show. Deliberately not the
 *  Block union: the wire shape should stay stable while the internal one moves. */
export function wireBlock(b: Block, index: number): Record<string, unknown> {
  const base = { index, kind: b.kind, at: b.startedAt };
  switch (b.kind) {
    case "command":
      return {
        ...base,
        command: truncate(b.command, 300),
        status: b.status,
        exitCode: b.exitCode ?? null,
        output: truncate(b.outputText ?? "", OUTPUT_CAP),
      };
    case "agentText":
      // `via` travels so the phone can show which tasks came from a phone — the
      // same audit mark the desktop shows, rather than two different truths.
      return { ...base, role: b.role, text: truncate(b.text, TEXT_CAP), via: b.via ?? null };
    case "agentTool":
      return {
        ...base,
        tool: b.toolName,
        status: b.status,
        input: truncate(b.toolInput ?? "", 200),
      };
    case "agentApproval":
      return { ...base, tool: b.toolName, status: b.status, input: truncate(b.toolInput ?? "", 200) };
    default:
      return base;
  }
}

/** One page of a feed, addressed by INDEX rather than by an offset from the end.
 *
 *  That choice matters: an agent writing new blocks grows the array while the
 *  phone is paging back through it, and an end-relative offset would slide under
 *  the reader — showing the same block twice, or skipping one. Indices don't move.
 *
 *  Exported for tests; the off-by-ones here are the kind that look right. */
export function pageBlocks(
  total: number,
  before: number | null | undefined,
  limit: number,
): { start: number; end: number; nextBefore: number | null } {
  const end = before === undefined || before === null
    ? total
    : Math.max(0, Math.min(before, total));
  const start = Math.max(0, end - Math.max(1, limit));
  return { start, end, nextBefore: start > 0 ? start : null };
}

/** Start answering the server's questions. Returns an unsubscribe. */
export function startMobileBridge(
  getProjects: () => BridgeProject[],
  build: (id: string) => Promise<{ controller: ShellController } | null>,
): () => void {
  let unlisten: UnlistenFn | undefined;
  let stopped = false;

  const answer = (id: string, data: unknown) => {
    void invoke("mobile_respond", { id, data }).catch(() => {
      /* the server may have stopped mid-question; nothing to do */
    });
  };

  const handle = (e: AskEvent) => {
    const projects = getProjects();
    try {
      if (e.kind === "projects") {
        answer(
          e.id,
          {
            // The phone hides its input when this is false, but the check that
            // matters is the one in the "dispatch" branch: a client can be
            // modified, a server-side refusal cannot.
            canDispatch: settingsStore.getSnapshot().mobile.allowDispatch,
            // Glanceable on the list, so you can see the orchestrator is mid-turn
            // without opening it.
            orchestratorThinking: orchestratorControl()?.view().thinking ?? false,
            projects: projects.map((p) => {
              if (!p.controller) {
                // Not started yet: nothing runs there, and its feed loads when opened.
                return { id: p.id, name: p.name, cwd: p.cwd, agentBusy: false, shellBusy: false, blocks: 0, idle: true, lastAt: null, provider: storedAgent(p.id).provider };
              }
              const s = p.controller.getSnapshot();
              const last = s.blocks[s.blocks.length - 1];
              return {
                id: p.id,
                name: p.name,
                cwd: s.cwd,
                agentBusy: s.agentBusy,
                shellBusy: s.busy,
                blocks: s.blocks.length,
                idle: !s.agentBusy,
                // Enough for a list row: what is this project doing right now.
                lastAt: last?.startedAt ?? null,
                provider: s.agentProvider,
              };
            }),
          },
        );
        return;
      }

      if (e.kind === "session") {
        const id = String(e.params.id ?? "");
        const project = projects.find((p) => p.id === id);
        if (!project) {
          answer(e.id, { error: `no open project with id ${id}` });
          return;
        }
        const page = (c: ShellController) => {
          const blocks = c.getSnapshot().blocks;
          const before = e.params.before === undefined || e.params.before === null
            ? null
            : Number(e.params.before);
          const { start, end, nextBefore } = pageBlocks(blocks.length, before, Number(e.params.limit ?? 20));
          answer(e.id, {
            id,
            name: project.name,
            total: blocks.length,
            from: start,
            to: end,
            // null when there is nothing older, so the phone can hide "load more".
            nextBefore,
            blocks: blocks.slice(start, end).map((b, i) => wireBlock(b, start + i)),
          });
        };
        if (project.controller) page(project.controller);
        // Opened from the phone: its history is read as the tab starts.
        else void build(id).then((t) => (t ? page(t.controller) : answer(e.id, { error: `couldn't start ${project.name}` })));
        return;
      }

      if (e.kind === "approvals") {
        // Every agent that is currently blocked waiting for a human. This is the
        // reason the companion exists: without it an agent that hits an approval
        // stops dead until someone is back at the desk.
        const items: Record<string, unknown>[] = [];
        for (const p of projects) {
          for (const b of p.controller?.getSnapshot().blocks ?? []) {
            if (b.kind === "agentApproval" && b.status === "pending") {
              items.push({
                requestId: b.requestId,
                projectId: p.id,
                projectName: p.name,
                tool: b.toolName,
                input: truncate(b.toolInput ?? "", TEXT_CAP),
                // A question the agent asked: the phone renders the options
                // instead of an Approve/Deny over raw JSON.
                questions: b.questions?.map((q) => ({
                  question: q.question, // whole: it is the key the answer goes back under
                  header: q.header,
                  options: q.options.map((o) => o.label),
                  multiSelect: q.multiSelect,
                })),
                at: b.startedAt,
              });
            }
          }
        }
        answer(e.id, { approvals: items });
        return;
      }

      if (e.kind === "approve") {
        const requestId = String(e.params.requestId ?? "");
        const allow = e.params.allow === true;
        const raw = e.params.answers;
        const answers =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? Object.fromEntries(
                Object.entries(raw as Record<string, unknown>).filter((kv): kv is [string, string] => typeof kv[1] === "string"),
              )
            : undefined;
        // Route the decision through the SAME path the desktop uses. Two
        // consequences worth having: the block's status updates in the UI as if
        // you had clicked it, and whoever answers first wins — approval_respond
        // resolves the waiting channel once, so a second answer is a no-op rather
        // than a conflict between the phone and the desk.
        const owner = projects.find((p) =>
          p.controller
            ?.getSnapshot()
            .blocks.some((b) => b.kind === "agentApproval" && b.requestId === requestId),
        );
        if (!owner?.controller) {
          answer(e.id, { error: "that request is no longer waiting" });
          return;
        }
        owner.controller.respondApproval(requestId, allow, answers);
        answer(e.id, { ok: true, requestId, allow });
        return;
      }

      if (e.kind === "dispatch") {
        // Enforced HERE, not on the phone: this is the setting's real boundary.
        if (!settingsStore.getSnapshot().mobile.allowDispatch) {
          answer(e.id, { error: "Sending tasks from a phone is turned off in OctoShell." });
          return;
        }
        const projectId = String(e.params.projectId ?? "");
        const prompt = String(e.params.prompt ?? "").trim();
        if (!prompt) {
          answer(e.id, { error: "empty task" });
          return;
        }
        const target = projects.find((p) => p.id === projectId);
        if (!target) {
          answer(e.id, { error: "that project is no longer open" });
          return;
        }
        const run = (c: ShellController) => {
          // Refuse rather than interrupt. On the desktop a typed message cancels a
          // running turn and queues itself, which is fine when you can see what you
          // just cut short; from a phone it would silently kill work you can't see.
          if (c.getSnapshot().agentBusy) {
            answer(e.id, { error: "that agent is busy — wait for it to finish" });
            return;
          }
          c.setMode("agent");
          const ok = c.runAgent(prompt, { via: "phone" });
          answer(e.id, ok ? { ok: true, project: target.name } : { error: "the agent refused the task" });
        };
        if (target.controller) run(target.controller);
        // Not started yet: it starts, then gets the task.
        else void build(projectId).then((t) => (t ? run(t.controller) : answer(e.id, { error: `couldn't start ${target.name}` })));
        return;
      }

      if (e.kind === "orchestrator") {
        const view = orchestratorControl()?.view();
        if (!view) {
          answer(e.id, { error: "the orchestrator isn't open on the desktop" });
          return;
        }
        // Live-watch breadcrumbs are machine pings the orchestrator sends itself
        // while following an agent. On the desktop they are visible context; on a
        // phone they would bury the actual conversation, so they stay behind.
        const visible = view.messages.filter((m) => !(m.role === "user" && m.content.startsWith("👁")));
        // Only the tail: an orchestrator chat runs for hours, and a phone wants
        // the end of it, not a full transcript over a tunnel.
        const TAIL = 30;
        answer(e.id, {
          messages: visible.slice(-TAIL),
          truncated: visible.length > TAIL,
          thinking: view.thinking,
          chats: view.chats,
          canSend: settingsStore.getSnapshot().mobile.allowDispatch,
        });
        return;
      }

      if (e.kind === "orchestratorSend") {
        // Same switch as dispatching to an agent, and for a stronger reason: the
        // orchestrator can dispatch work to EVERY project at once.
        if (!settingsStore.getSnapshot().mobile.allowDispatch) {
          answer(e.id, { error: "Sending tasks from a phone is turned off in OctoShell." });
          return;
        }
        const text = String(e.params.text ?? "").trim();
        if (!text) {
          answer(e.id, { error: "empty message" });
          return;
        }
        const view = orchestratorControl()?.view();
        if (!view) {
          answer(e.id, { error: "the orchestrator isn't open on the desktop" });
          return;
        }
        // Refuse rather than interrupt, exactly as project dispatch does: a turn
        // cut short from a phone is work you never saw start.
        if (view.thinking) {
          answer(e.id, { error: "the orchestrator is thinking — wait for it to finish" });
          return;
        }
        // Appended to the CURRENT chat, never a fresh one. Starting a new chat
        // from a phone would silently drop the context the person at the desk is
        // working in.
        const ok = sendPlanToOrchestrator({ text, newChat: false });
        answer(e.id, ok ? { ok: true } : { error: "the orchestrator isn't listening" });
        return;
      }

      if (e.kind === "orchestratorChat") {
        // Switching and starting chats is steering, not reading, so it sits
        // behind the same switch as sending. Picking a different conversation
        // changes what the person at the desk sees too.
        if (!settingsStore.getSnapshot().mobile.allowDispatch) {
          answer(e.id, { error: "Sending tasks from a phone is turned off in OctoShell." });
          return;
        }
        const control = orchestratorControl();
        if (!control) {
          answer(e.id, { error: "the orchestrator isn't open on the desktop" });
          return;
        }
        // Never mid-turn: switching away would leave the reply landing in a
        // conversation nobody is looking at.
        if (control.view().thinking) {
          answer(e.id, { error: "the orchestrator is thinking — wait for it to finish" });
          return;
        }
        if (e.params.fresh === true) {
          control.newChat();
          answer(e.id, { ok: true });
          return;
        }
        const chatId = String(e.params.chatId ?? "");
        answer(e.id, control.switchChat(chatId) ? { ok: true } : { error: "that chat no longer exists" });
        return;
      }

      if (e.kind === "orchestratorStop") {
        if (!settingsStore.getSnapshot().mobile.allowDispatch) {
          answer(e.id, { error: "Sending tasks from a phone is turned off in OctoShell." });
          return;
        }
        const control = orchestratorControl();
        if (!control) {
          answer(e.id, { error: "the orchestrator isn't open on the desktop" });
          return;
        }
        // Only the orchestrator's own turn. The agents it already dispatched
        // keep running — stopping those is a desktop decision.
        control.stop();
        answer(e.id, { ok: true });
        return;
      }

      if (e.kind === "pushKey") {
        void invoke<string>("push_public_key")
          .then((key) => answer(e.id, { key }))
          .catch((err) => answer(e.id, { error: String(err) }));
        return;
      }

      if (e.kind === "pushSubscribe") {
        const sub = {
          endpoint: String(e.params.endpoint ?? ""),
          p256dh: String(e.params.p256dh ?? ""),
          auth: String(e.params.auth ?? ""),
        };
        if (!sub.endpoint || !sub.p256dh || !sub.auth) {
          answer(e.id, { error: "incomplete subscription" });
          return;
        }
        void invoke<number>("push_subscribe", { sub })
          .then((count) => answer(e.id, { ok: true, devices: count }))
          .catch((err) => answer(e.id, { error: String(err) }));
        return;
      }

      answer(e.id, { error: `unknown request "${e.kind}"` });
    } catch (err) {
      // Always answer. An unanswered question ties up a phone request until the
      // server's timeout, and tells the user nothing about why.
      answer(e.id, { error: String(err) });
    }
  };

  void listen<AskEvent>("mobile://request", (ev) => {
    if (!stopped) handle(ev.payload);
  }).then((fn) => {
    if (stopped) fn();
    else unlisten = fn;
  });

  return () => {
    stopped = true;
    unlisten?.();
  };
}
