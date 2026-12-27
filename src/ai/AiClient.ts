import { invoke } from "@tauri-apps/api/core";
import { acpCommandFor, isAcp, type AgentProvider } from "../agents/providers";
import type { ContextUsage } from "../agents/slash";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  /** Shown in the chat and never sent as part of it: a slash command that is about
   *  the chat, and its answer. */
  aside?: true;
  /** The command this answers, drawn as a card. */
  command?: { name: string; context?: ContextUsage };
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
  /** The `claude` conversation to go on with (see conversation.ts). */
  resume?: string | null;
  /** The last message is a slash command, to go out as typed. */
  command?: boolean;
  /** Leave this turn out of the conversation. */
  keepOut?: boolean;
  /** Its only tools read files, and only those of this folder. `claude` only. */
  folder?: string;
}

/** A reply, and for the `claude` CLI the conversation it belongs to. */
export interface ChatReply {
  reply: string;
  sessionId?: string | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
  cacheSecs?: number | null;
  /** The CLI's events, as slash.ts reads them. */
  init?: unknown;
  report?: { context_usage?: unknown; usage_report?: unknown } | null;
  limits?: unknown;
  compacted?: boolean;
}

export class AiClient {
  async chat(messages: ChatMessage[], system?: string, opts?: ChatOpts): Promise<string> {
    return (await this.turn(messages, system, opts)).reply;
  }

  async turn(messages: ChatMessage[], system?: string, opts?: ChatOpts): Promise<ChatReply> {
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
      return { reply };
    }
    return await invoke<ChatReply>("ai_chat", {
      requestId: opts?.requestId ?? crypto.randomUUID(),
      provider: opts?.provider ?? "claude",
      messages,
      system,
      model: opts?.model ?? null,
      configDir: opts?.configDir ?? null,
      baseUrl: opts?.baseUrl ?? null,
      numCtx: opts?.numCtx ?? null,
      temperature: opts?.temperature ?? null,
      allowedMcp: opts?.allowedMcp ?? null,
      cwds: opts?.cwds ?? null,
      modMcp: opts?.modMcp ?? null,
      readonly: opts?.readonly ?? null,
      resume: opts?.resume ?? null,
      command: opts?.command ?? null,
      keepOut: opts?.keepOut ?? null,
      folder: opts?.folder ?? null,
    });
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
