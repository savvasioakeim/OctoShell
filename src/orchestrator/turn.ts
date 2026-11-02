import type { ChatMessage } from "../ai/AiClient.ts";
import { landing, read } from "./chatState.ts";
import type { ChatSession } from "./chatState.ts";
import { HANDOFF_MESSAGES } from "./digest.ts";

/** Past this context size (tokens) the orchestrator's next turn starts a fresh
 *  conversation from a hand-off instead of resuming. Every turn re-reads the
 *  whole context, so a 800k conversation costs 800k per live-watch ping. */
export const HANDOFF_TOKENS = 250_000;

/** The `claude` CLI could not find the conversation we asked it to resume.
 *  Narrow on purpose: it used to match any error with "session" in it, which
 *  includes "session limit" and the JSON's own `session_id`, so a usage limit
 *  replayed the whole chat into a fresh conversation that hit the same limit. */
export function looksLikeLostSession(err: unknown): boolean {
  return /no conversation found/i.test(String(err));
}

/** Where a message typed while the orchestrator thinks goes. Until the turn's
 *  transport is known (a few ms after it starts) it waits for the next turn.
 *  The claude CLI takes it into the running turn (`steer`). The API and the other
 *  transports can't take input mid-turn, so the running turn is cancelled and
 *  asked again with this message added (`restart`).
 *
 *  `live` is the turn's transport flag as the caller read it from its ref at
 *  the moment of the send; a flag that belongs to another request is stale and
 *  counts as unknown. */
export type SteerRoute = "next" | "restart" | "steer";
export function steerRoute(currentReq: string | null, live: { reqId: string; live: boolean } | null): SteerRoute {
  const known = currentReq && live?.reqId === currentReq ? live.live : null;
  if (!currentReq || known === null) return "next";
  if (!known) return "restart";
  return "steer";
}

/** The CLI read a queued message: drop its mark. */
export function markDelivered(m: ChatMessage[], uuid: string): ChatMessage[] {
  return m.map((x) => (x.queued && x.id === uuid ? read(x) : x));
}

/** An answer the CLI gave before reading a queued message goes above it, so the
 *  chat reads in the order things happened. */
export function insertMidTurnReply(m: ChatMessage[], reply: ChatMessage): ChatMessage[] {
  const at = m.findIndex((x) => x.queued);
  return at < 0 ? [...m, reply] : [...m.slice(0, at), reply, ...m.slice(at)];
}

/** How the turn goes out. `full` is the full instructions + full digests; `resume`
 *  set = inside the existing conversation (a mode changed, its rules must be
 *  restated), unset = a fresh conversation. A fresh claude conversation gets a
 *  hand-off (`handoff`), never the whole chat: replaying 155k chars is what the
 *  epic did on a limit. Stateless transports still need the chat itself, every
 *  turn. `delta` resumes the conversation and sends only what changed. */
export type SendPlan =
  | { kind: "full"; resume: string | null; handoff: boolean; tooBig: boolean }
  | { kind: "delta"; resume: string };

export function chooseSend(i: {
  resumable: boolean;
  session?: Pick<ChatSession, "cliSessionId" | "cliContext" | "sentModes">;
  modes: string;
  chatLength: number;
}): SendPlan {
  const { resumable, session, modes, chatLength } = i;
  // A conversation past the hand-off size is closed, not resumed: the next
  // turn opens a fresh one from a short hand-off. Stateless transports have
  // no conversation to close.
  const tooBig = resumable && !!session?.cliSessionId && (session.cliContext ?? 0) > HANDOFF_TOKENS;
  const handoff = resumable && chatLength > HANDOFF_MESSAGES;
  if (tooBig) return { kind: "full", resume: null, handoff, tooBig };
  if (resumable && session?.cliSessionId && session.sentModes === modes) return { kind: "delta", resume: session.cliSessionId };
  if (resumable && session?.cliSessionId) return { kind: "full", resume: session.cliSessionId, handoff: false, tooBig: false };
  return { kind: "full", resume: null, handoff, tooBig: false };
}

/** The chat after a turn's answer: what the turn sent plus whatever was typed
 *  meanwhile, then the answer (unless it is already shown), then any notes. */
export function appendReply(cur: ChatMessage[], sent: ChatMessage[], reply: string, notes: ChatMessage[]): ChatMessage[] {
  const base = landing(cur, sent);
  // Already shown: the answer to a message read mid-turn was the turn's last text.
  const last = base[base.length - 1];
  const shown = last?.role === "assistant" && last.content.trim() === reply.trim();
  return [...base, ...(shown ? [] : [{ role: "assistant" as const, content: reply }]), ...notes];
}

/** A turn that proposed nothing is the orchestrator saying "your move":
 *  either the plan is done or it is asking you something. The pending
 *  strip announces the cards, so a turn that dispatched work only paints the dot
 *  (`announce: false`). */
export function endOfTurnNotice(
  reply: string,
  actionCount: number,
): { event: "orchestratorQuestion" | "orchestratorDone"; title: string; announce: boolean } {
  if (actionCount > 0) return { event: "orchestratorDone", title: "The orchestrator dispatched work", announce: false };
  const asksYou = /\?\s*$|\?["')\]]?\s*$/m.test(reply.trim());
  return asksYou
    ? { event: "orchestratorQuestion", title: "The orchestrator is asking you something", announce: true }
    : { event: "orchestratorDone", title: "The orchestrator has nothing left to dispatch", announce: true };
}

/** A resend is a parked turn going out again: its user message is already
 *  the last one in the chat, so it must not be added twice (`resendAsIs`).
 *  Something newer went out since it parked: that turn replaced it, and
 *  sending the old one now would be the duplicate this guards against (`drop`). */
export function resendDecision(last: ChatMessage | undefined, text: string, resend: boolean): "send" | "resendAsIs" | "drop" {
  if (!resend) return "send";
  return last?.role === "user" && last.content === text ? "resendAsIs" : "drop";
}
