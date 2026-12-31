import { useState } from "react";
import type { AgentApprovalBlock, AgentTextBlock, AgentToolBlock } from "../shell/ShellController";
import { CodeBlock } from "./CodeBlock";
import { Markdown } from "./Markdown";
import { Picture } from "./Picture";
import { PROVIDERS } from "../agents/providers";
import { ApproveIcon, CheckIcon, CloseIcon, DownIcon, PhoneIcon, RefuseIcon, UpIcon, WarningIcon } from "../ui/icons";

/** Tool result collapses past this height with an inner scrollbar. */
const RESULT_MAX_PX = 280;
/** Until expanded, only this many chars of a result are put in the DOM — a huge
 *  result would otherwise be an expensive text node to lay out on mount. */
const RESULT_CHARS_CAP = 4000;
/** Until expanded, agent prose is capped to this many lines, so a very long
 *  message doesn't build thousands of React nodes the instant it scrolls in. */
const TEXT_LINES_CAP = 160;

export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** A user prompt or an assistant reply. */
export function AgentTextBlockView({ block }: { block: AgentTextBlock }) {
  const [expanded, setExpanded] = useState(false);
  const isUser = block.role === "user";
  const prov = PROVIDERS.find((p) => p.value === block.provider) ?? PROVIDERS[0];

  // Cap very long messages: rendering thousands of markdown nodes on mount is a
  // scroll-stalling cost. Show the head, with a button to reveal the rest.
  const lines = block.text.split("\n");
  const long = lines.length > TEXT_LINES_CAP;
  const text = expanded || !long ? block.text : lines.slice(0, TEXT_LINES_CAP).join("\n");

  return (
    <div
      className={`rounded-lg border px-3 py-2 ${
        isUser ? "border-edge bg-edge/30" : "border-accent/30 bg-card"
      }`}
    >
      <div className="mb-1 flex items-center gap-2 text-[11px]">
        <span className={isUser ? "font-semibold text-gray-300" : "font-semibold text-accent"}>
          {isUser ? "you" : prov.label.toLowerCase()}
        </span>
        {/* A task that arrived over the network must never look like one typed
            here. The mark is the audit trail for a feature that lets a phone make
            this machine run code. */}
        {block.via === "phone" && (
          <span
            className="rounded-sm border border-amber-400/40 bg-amber-500/10 px-1 text-[10px] text-amber-300"
            title="Sent from the phone companion"
          >
            <PhoneIcon /> phone
          </span>
        )}
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
        {block.choice && <span className="truncate text-muted" title={`Chosen by the orchestrator for this task: ${block.choice}`}>{block.choice}</span>}
      </div>
      <Markdown text={text} />
      {long && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="mt-1 rounded-sm bg-edge/80 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-accent/40"
        >
          {expanded ? <><UpIcon /> Less</> : <><DownIcon /> {lines.length - TEXT_LINES_CAP} more lines</>}
        </button>
      )}
    </div>
  );
}

/** A per-tool approval request: the agent is blocked until the user decides. */
export function AgentApprovalBlockView({
  block,
  onRespond,
}: {
  block: AgentApprovalBlock;
  onRespond: (requestId: string, allow: boolean) => void;
}) {
  const isBash = block.toolName === "Bash";
  const pending = block.status === "pending";
  const signIn = block.ours === "signIn";
  const border =
    block.status === "approved"
      ? "border-emerald-500/40"
      : block.status === "denied"
      ? "border-red-500/40"
      : "border-amber-400/60";
  return (
    <div className={`rounded-lg border bg-card ${border}`}>
      <div className="flex items-center gap-2 border-b border-edge/70 px-3 py-1.5 text-xs">
        {pending ? <ApproveIcon className="text-amber-300" /> : block.status === "approved" ? <CheckIcon className="text-emerald-300" /> : <RefuseIcon className="text-red-300" />}
        <span className="font-semibold text-amber-300">
          {pending ? (signIn ? "Your turn" : "Tool approval") : block.status === "approved" ? (signIn ? "Signed in" : "Approved") : signIn ? "Not signed in" : "Denied"}
        </span>
        <span className="font-semibold text-accent">{block.toolName}</span>
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
      </div>
      <div className="px-3 py-2">
        {block.ours ? (
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-gray-200">{block.toolInput}</p>
        ) : isBash ? (
          <div className="flex gap-2 overflow-x-auto rounded-sm bg-well px-2 py-1.5">
            <span className="select-none text-green-300">$</span>
            <CodeBlock code={block.toolInput} lang="bash" className="flex-1 text-[14px]" />
          </div>
        ) : (
          <CodeBlock
            code={block.toolInput}
            lang="json"
            className="overflow-x-auto rounded-sm bg-well px-2 py-1.5 text-[14px] text-gray-200"
          />
        )}
        {pending && (
          <div className="mt-2 flex gap-2">
            <button
              onClick={() => onRespond(block.requestId, true)}
              className="rounded-sm bg-emerald-500/80 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500"
            >
              <CheckIcon /> {signIn ? "Continue" : "Approve"}
            </button>
            <button
              onClick={() => onRespond(block.requestId, false)}
              className="rounded-sm border border-red-400/50 px-3 py-1 text-xs font-medium text-red-300 hover:bg-red-500/20"
            >
              <CloseIcon /> {signIn ? "Not now" : "Deny"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** A tool the agent invoked (command/input) plus its result. */
/** Strip a markdown code fence that wraps an ENTIRE tool result.
 *
 *  ACP adapters hand terminal output back pre-formatted for chat (```console …
 *  ```), but we render results in a <pre> — so the fence markers showed up as
 *  literal ``` lines around every command's output. The payload is already
 *  monospace here, so the fence carries no information: drop it. Anything more
 *  complex (prose plus several fences) is left untouched. */
function unfence(text: string): string {
  const m = text.match(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/);
  return m && !m[1].includes("```") ? m[1] : text;
}

export function AgentToolBlockView({ block }: { block: AgentToolBlock }) {
  const [expanded, setExpanded] = useState(false);
  const isBash = block.toolName === "Bash";
  const result = block.result ? unfence(block.result) : "";
  // A tool can fail with nothing to show (ACP's Terminal reports the failure out
  // of band). An empty red block told the user only that *something* broke, so
  // say that explicitly instead of rendering nothing.
  const silentFailure = !result && (block.isError || block.status === "error");
  const dot =
    block.status === "running"
      ? "bg-yellow-400 animate-pulse"
      : block.status === "error"
      ? "bg-red-400"
      : "bg-green-400";

  return (
    <div className="rounded-lg border border-edge bg-card">
      <div className="flex items-center gap-2 border-b border-edge/70 px-3 py-1.5 text-xs">
        <span className={`inline-block h-2 w-2 rounded-full ${dot}`} />
        <span className="font-semibold text-accent">{block.toolName}</span>
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
      </div>
      <div className="px-3 py-2">
        {/* ACP tool calls can arrive with an empty input (the command travels
            via terminal/create) — a bare "{}" block is just noise, skip it. */}
        {block.toolInput.trim() && block.toolInput.trim() !== "{}" ? (
          isBash ? (
            <div className="flex gap-2 overflow-x-auto rounded-sm bg-well px-2 py-1.5">
              <span className="select-none text-green-300">$</span>
              <CodeBlock code={block.toolInput} lang="bash" className="flex-1 text-[14px]" />
            </div>
          ) : (
            <CodeBlock
              code={block.toolInput}
              lang="json"
              className="overflow-x-auto rounded-sm bg-well px-2 py-1.5 text-[14px] text-gray-200"
            />
          )
        ) : null}
        {silentFailure && (
          <div className="mt-1.5 rounded-sm border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[12px] text-red-300">
            <WarningIcon /> {block.toolName} failed but returned no output — check the agent's next
            message, or run the command yourself in Shell mode to see the error.
          </div>
        )}
        {result !== "" && (
          <div className="relative mt-1.5">
            <pre
              className={`overflow-auto whitespace-pre-wrap break-words rounded-sm px-2 py-1.5 text-[14px] ${
                block.isError ? "bg-red-500/10 text-red-200" : "bg-well/60 text-gray-300"
              }`}
              style={expanded ? undefined : { maxHeight: RESULT_MAX_PX }}
            >
              {expanded ? result : result.slice(0, RESULT_CHARS_CAP)}
            </pre>
            {result.length > 600 && (
              <button
                onClick={() => setExpanded((e) => !e)}
                className="mt-1 rounded-sm bg-edge/80 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-accent/40"
              >
                {expanded ? <><UpIcon /> Collapse</> : <><DownIcon /> Show all</>}
              </button>
            )}
          </div>
        )}
        {block.pictures?.map((p) => <Picture key={p} path={p} alt={`picture from ${block.toolName}`} />)}
      </div>
    </div>
  );
}
