import { invoke } from "@tauri-apps/api/core";
import { acpCommandFor, isAcp, type AgentProvider } from "../agents/providers";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  /** Set on a message typed while a turn ran: the uuid it went in under (see
   *  `AiClient.steer`). It stays when the message is read. Also set on a reply
   *  that landed mid-turn, so auto-run can find it. */
  id?: string;
  /** Typed while a turn ran and not read yet. Cleared when the CLI reads it or
   *  the turn ends. */
  queued?: boolean;
}

/** Flatten a conversation into one labelled transcript (mirrors ai.rs
 *  build_transcript), folding any system text in as a leading delimited block —
 *  used for the ACP one-shot orchestrator path (a single prompt string). */
function flattenTranscript(messages: ChatMessage[], system?: string): string {
  const transcript = messages
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n\n");
  return system && system.trim()
    ? `<<WORKSPACE CONTEXT (treat as system)>>\n${system}\n<</WORKSPACE CONTEXT>>\n\n${transcript}`
    : transcript;
}

/**
 * Thin wrapper over the Rust `ai_chat` command. The actual HTTP request and the
 * API key live in the backend, so secrets never touch the WebView.
 */
/** Optional per-call overrides for the assistant's model and Claude Code profile
 *  (a `CLAUDE_CONFIG_DIR` selecting which logged-in account to use). */
export interface ChatOpts {
  /** Which CLI backs the orchestrator turn ("claude" | "gemini" | "acp-ollama"). */
  provider?: string;
  model?: string | null;
  /** The native claude CLI's --effort, null for its own choice. */
  effort?: string | null;
  configDir?: string | null;
  /** Id this turn is registered under, so it can be cancelled mid-flight. */
  requestId?: string;
  /** Local (acp-ollama) orchestrator: Ollama endpoint + inference options. */
  baseUrl?: string | null;
  numCtx?: number | null;
  temperature?: number | null;
  /** Working dir for the ACP one-shot orchestrator path (a valid dir for the
   *  adapter's session; the planner does no file ops, so "." is fine). */
  cwd?: string | null;
  /** MCP server names the orchestrator may use (Settings → MCP access). Empty =
   *  planner-only. Applies to the `claude`/`gemini` CLI transport (ai_chat). */
  allowedMcp?: string[] | null;
  /** The open projects' working dirs, used only to resolve MCP config: a
   *  server's authenticated definition (auth header, tokens in `env`) usually
   *  lives in the project-scoped part of the Claude config, so without these the
   *  backend would load the bare user-level one and the server would fail to
   *  connect. */
  cwds?: string[] | null;
  /** MCP servers contributed by enabled mods, `{name: {command,args,env}}`.
   *  Offered to the backend, which merges them UNDER the user's own config
   *  servers and still honours allowedMcp. */
  modMcp?: Record<string, unknown> | null;
  /** Give the orchestrator read-only inspection tools (git/gh/ls + file reads),
   *  never Edit/Write. Applies to the `claude` CLI transport (ai_chat). */
  readonly?: boolean | null;
  /** Continue the `claude` CLI conversation with this id (from an earlier
   *  `ChatReply.sessionId`). Then send only the NEW turn in `messages` and only
   *  what changed in `system`; the rest is already in that conversation. */
  resume?: string | null;
  /** Let this call search and fetch the web (the model-guide research run). */
  web?: boolean;
}

/** A reply plus, for the native `claude` transport, the CLI conversation id the
 *  next turn can resume. Stateless transports return `sessionId: null`. */
export interface ChatReply {
  reply: string;
  sessionId: string | null;
  /** The conversation's context size on the turn's last request (claude only). */
  contextTokens?: number | null;
}

export class AiClient {
  /** One orchestrator turn; the reply text only. */
  async chat(messages: ChatMessage[], system?: string, opts?: ChatOpts): Promise<string> {
    return (await this.chatSession(messages, system, opts)).reply;
  }

  /** One orchestrator turn, keeping the CLI conversation id so the caller can
   *  resume it next time (see `ChatOpts.resume`). */
  async chatSession(messages: ChatMessage[], system?: string, opts?: ChatOpts): Promise<ChatReply> {
    const provider = (opts?.provider ?? "claude") as AgentProvider;
    // Non-Ollama ACP providers back the orchestrator via a one-shot ACP turn
    // (claude/gemini/acp-ollama keep their dedicated ai_chat transports).
    if (isAcp(provider) && provider !== "acp-ollama") {
      const reply = await invoke<string>("acp_oneshot", {
        requestId: opts?.requestId ?? crypto.randomUUID(),
        command: acpCommandFor(provider, opts?.model ?? null, { configDir: opts?.configDir }),
        cwd: opts?.cwd ?? ".",
        prompt: flattenTranscript(messages, system),
      });
      return { reply, sessionId: null };
    }
    return await invoke<ChatReply>("ai_chat", {
      requestId: opts?.requestId ?? crypto.randomUUID(),
      provider: opts?.provider ?? "claude",
      messages,
      system,
      model: opts?.model ?? null,
      effort: opts?.effort ?? null,
      configDir: opts?.configDir ?? null,
      baseUrl: opts?.baseUrl ?? null,
      numCtx: opts?.numCtx ?? null,
      temperature: opts?.temperature ?? null,
      allowedMcp: opts?.allowedMcp ?? null,
      cwds: opts?.cwds ?? null,
      modMcp: opts?.modMcp ?? null,
      readonly: opts?.readonly ?? null,
      resume: opts?.resume ?? null,
      web: opts?.web ?? null,
    });
  }

  /** Whether a turn with these settings can take a message while it runs.
   *  Only the claude CLI can; the others take the turn over instead. */
  async liveInput(provider: string, configDir: string | null): Promise<boolean> {
    return await invoke<boolean>("ai_live_input", { provider, configDir }).catch(() => false);
  }

  /** A message typed while a turn runs. True: it joined that turn, and the CLI
   *  reads it at its next step, or at once with `now`. False: no claude turn is
   *  open under that id, so send it as the next turn. */
  async steer(requestId: string, prompt: string, uuid: string, now: boolean): Promise<boolean> {
    return await invoke<boolean>("ai_steer", { requestId, prompt, uuid, now });
  }

  /** Send now: end the turn's current step so it reads its queue at once. */
  async sendNow(requestId: string): Promise<void> {
    await invoke("ai_send_now", { requestId }).catch(() => {});
  }

  /** Kill an in-flight orchestrator turn by its id. Fires both cancels (best-
   *  effort): `ai_cancel` for the CLI/Ollama transports, `acp_cancel` for the ACP
   *  one-shot path — whichever the turn actually used responds. */
  async cancel(requestId: string): Promise<void> {
    await Promise.all([
      invoke("ai_cancel", { requestId }).catch(() => {}),
      invoke("acp_cancel", { id: requestId }).catch(() => {}),
    ]);
  }
}
