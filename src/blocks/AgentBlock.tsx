import { useEffect, useState } from "react";
import type { AgentApprovalBlock, AgentCommandBlock, AgentCompactBlock, AgentTextBlock, AgentToolBlock } from "../shell/ShellController";
import { CodeBlock } from "./CodeBlock";
import { Markdown } from "./Markdown";
import { LocalImage } from "./LocalImage";
import { fmtTokens } from "./InputBar";
import { PROVIDERS } from "../agents/providers";
import { Icon } from "../ui/icons";
import { DRAFT, dropDrafts, keepDraft, readDraft } from "../util/drafts";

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
export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function AgentTextBlockView({ block, onSendNow }: { block: AgentTextBlock; onSendNow?: () => void }) {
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
            className="inline-flex items-center gap-1.5 rounded-sm border border-amber-400/40 bg-amber-500/10 px-1 text-[10px] text-amber-300"
            title="Sent from the phone companion"
          >
            <Icon name="smartphone" className="h-3 w-3" /> phone
          </span>
        )}
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
        {block.queued && (
          <>
            <span className="rounded-sm border border-edge px-1 text-[10px] text-muted" title="The agent reads this at its next step">
              queued
            </span>
            {onSendNow && (
              <button
                onClick={onSendNow}
                className="rounded-sm bg-edge/80 px-1.5 text-[10px] text-gray-300 hover:bg-accent/40"
                title="End the agent's current step so it reads this now"
              >
                Send now
              </button>
            )}
          </>
        )}
      </div>
      <Markdown text={text} />
      {block.turnMs !== undefined && block.finishedAt !== undefined && (
        <div className="mt-1 text-[10px] text-muted">
          worked {fmtDuration(block.turnMs)} · finished {fmtTime(block.finishedAt)}
          {block.backgroundLeft
            ? ` · ${block.backgroundLeft} ${block.backgroundLeft === 1 ? "task" : "tasks"} still running`
            : ""}
        </div>
      )}
      {long && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="mt-1 inline-flex items-center gap-1.5 rounded-sm bg-edge/80 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-accent/40"
        >
          {expanded ? (
            <>
              <Icon name="chevron-up" className="h-3 w-3" /> Less
            </>
          ) : (
            <>
              <Icon name="chevron-down" className="h-3 w-3" /> {lines.length - TEXT_LINES_CAP} more lines
            </>
          )}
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
  onRespond: (requestId: string, allow: boolean, answers?: Record<string, string>) => void;
}) {
  if (block.questions) return <AgentQuestionBlockView block={block} onRespond={onRespond} />;
  const isBash = block.toolName === "Bash";
  const pending = block.status === "pending";
  const border =
    block.status === "approved"
      ? "border-emerald-500/40"
      : block.status === "denied"
      ? "border-red-500/40"
      : "border-amber-400/60";
  return (
    <div className={`rounded-lg border bg-card ${border}`}>
      <div className="flex items-center gap-2 border-b border-edge/70 px-3 py-1.5 text-xs">
        {pending ? (
          <Icon name="shield-question-mark" className="h-3.5 w-3.5 text-amber-300" />
        ) : block.status === "approved" ? (
          <Icon name="circle-check" className="h-3.5 w-3.5 text-emerald-400" />
        ) : (
          <Icon name="circle-x" className="h-3.5 w-3.5 text-red-400" />
        )}
        <span className="font-semibold text-amber-300">
          {pending ? "Tool approval" : block.status === "approved" ? "Approved" : "Denied"}
        </span>
        <span className="font-semibold text-accent">{block.toolName}</span>
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
      </div>
      <div className="px-3 py-2">
        {isBash ? (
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
              className="inline-flex items-center gap-1.5 rounded-sm bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-800"
            >
              <Icon name="check" className="h-3.5 w-3.5" /> Approve
            </button>
            <button
              onClick={() => onRespond(block.requestId, false)}
              className="inline-flex items-center gap-1.5 rounded-sm border border-red-400/50 px-3 py-1 text-xs font-medium text-red-300 hover:bg-red-500/20"
            >
              <Icon name="x" className="h-3.5 w-3.5" /> Deny
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Free-text answer marker: the option list is a suggestion, not a fence. */
const OTHER = "__other__";

/** The agent asked a question (AskUserQuestion) and is blocked until it is
 *  answered. One picker per question (radio, or checkboxes for multi-select),
 *  each with a free-text "Other" line; answers go back as `question → text`,
 *  multi-select joined with ", " — the shape the CLI hands the model. */
function AgentQuestionBlockView({
  block,
  onRespond,
}: {
  block: AgentApprovalBlock;
  onRespond: (requestId: string, allow: boolean, answers?: Record<string, string>) => void;
}) {
  const questions = block.questions ?? [];
  const pending = block.status === "pending";
  // Per question: the chosen option labels (OTHER = free text) and the free text.
  // The Other text is a memory-only draft: it survives the Coding/Review switch
  // (which unmounts the feed) but never a restart, as the question doesn't.
  // Text kept from before the feed last unmounted comes back with Other picked.
  const [other, setOtherState] = useState<Record<number, string>>(() => {
    const kept: Record<number, string> = {};
    questions.forEach((_, qi) => {
      const t = readDraft(DRAFT.question(block.requestId, qi));
      if (t) kept[qi] = t;
    });
    return kept;
  });
  const [picked, setPicked] = useState<Record<number, string[]>>(() =>
    Object.fromEntries(Object.keys(other).map((qi) => [qi, [OTHER]])),
  );
  const setOther = (qi: number, v: string) => {
    keepDraft(DRAFT.question(block.requestId, qi), v, "session");
    setOtherState((p) => ({ ...p, [qi]: v }));
  };
  const respond = (allow: boolean, answers?: Record<string, string>) => {
    dropDrafts(DRAFT.questionPrefix(block.requestId));
    onRespond(block.requestId, allow, answers);
  };
  // Answered some other way (the phone, a timeout): the text has nothing left to answer.
  useEffect(() => {
    if (!pending) dropDrafts(DRAFT.questionPrefix(block.requestId));
  }, [pending, block.requestId]);

  const toggle = (qi: number, label: string, multi: boolean) =>
    setPicked((p) => {
      const cur = p[qi] ?? [];
      const next = multi
        ? cur.includes(label)
          ? cur.filter((l) => l !== label)
          : [...cur, label]
        : [label];
      return { ...p, [qi]: next };
    });

  const answerFor = (qi: number): string => {
    const labels = (picked[qi] ?? []).filter((l) => l !== OTHER);
    const free = (picked[qi] ?? []).includes(OTHER) ? (other[qi] ?? "").trim() : "";
    return [...labels, free].filter(Boolean).join(", ");
  };
  const complete = questions.every((_, qi) => answerFor(qi).length > 0);

  const submit = () => {
    const answers: Record<string, string> = {};
    questions.forEach((q, qi) => {
      answers[q.question] = answerFor(qi);
    });
    respond(true, answers);
  };

  const border =
    block.status === "approved"
      ? "border-emerald-500/40"
      : block.status === "denied"
      ? "border-red-500/40"
      : "border-sky-400/60";
  return (
    <div className={`rounded-lg border bg-card ${border}`}>
      <div className="flex items-center gap-2 border-b border-edge/70 px-3 py-1.5 text-xs">
        {pending ? (
          <Icon name="message-circle-question-mark" className="h-3.5 w-3.5 text-sky-300" />
        ) : block.status === "approved" ? (
          <Icon name="circle-check" className="h-3.5 w-3.5 text-emerald-400" />
        ) : (
          <Icon name="circle-x" className="h-3.5 w-3.5 text-red-400" />
        )}
        <span className="font-semibold text-sky-300">
          {pending ? "The agent has a question" : block.status === "approved" ? "Answered" : "Declined"}
        </span>
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
      </div>
      <div className="space-y-3 px-3 py-2">
        {questions.map((q, qi) => {
          const chosen = picked[qi] ?? [];
          const given = block.answers?.[q.question];
          return (
            <div key={qi}>
              <div className="mb-1 flex items-baseline gap-2">
                {q.header && (
                  <span className="rounded-sm bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-300">
                    {q.header}
                  </span>
                )}
                <span className="text-sm text-gray-100">{q.question}</span>
              </div>
              {!pending ? (
                <div className="text-sm text-gray-300">
                  → <span className="font-medium text-gray-100">{given ?? "(no answer)"}</span>
                </div>
              ) : (
                <div className="space-y-1">
                  {q.options.map((o) => {
                    const on = chosen.includes(o.label);
                    return (
                      <button
                        key={o.label}
                        onClick={() => toggle(qi, o.label, q.multiSelect)}
                        className={`flex w-full items-start gap-2 rounded-sm border px-2 py-1.5 text-left ${
                          on ? "border-sky-400/70 bg-sky-500/15" : "border-edge/70 hover:border-sky-400/40"
                        }`}
                      >
                        <span className="mt-0.5 select-none text-xs text-sky-300">
                          <Icon name={q.multiSelect ? (on ? "square-check" : "box") : on ? "circle-dot" : "circle"} className="h-3.5 w-3.5" />
                        </span>
                        <span className="flex-1">
                          <span className="block text-sm text-gray-100">{o.label}</span>
                          {o.description && <span className="block text-[12px] text-muted">{o.description}</span>}
                        </span>
                      </button>
                    );
                  })}
                  <div
                    className={`flex items-center gap-2 rounded-sm border px-2 py-1.5 ${
                      chosen.includes(OTHER) ? "border-sky-400/70 bg-sky-500/15" : "border-edge/70"
                    }`}
                  >
                    <button
                      onClick={() => toggle(qi, OTHER, q.multiSelect)}
                      className="select-none text-xs text-sky-300"
                      title="Answer in your own words"
                    >
                      <Icon name={q.multiSelect ? (chosen.includes(OTHER) ? "square-check" : "box") : chosen.includes(OTHER) ? "circle-dot" : "circle"} className="h-3.5 w-3.5" />
                    </button>
                    <input
                      value={other[qi] ?? ""}
                      onChange={(e) => setOther(qi, e.target.value)}
                      onFocus={() => {
                        if (!chosen.includes(OTHER)) toggle(qi, OTHER, q.multiSelect);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && complete) submit();
                      }}
                      placeholder="Other…"
                      className="flex-1 bg-transparent text-sm text-gray-100 outline-hidden placeholder:text-muted"
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {pending && (
          <div className="flex gap-2">
            <button
              onClick={submit}
              disabled={!complete}
              className="inline-flex items-center gap-1.5 rounded-sm bg-sky-700 px-3 py-1 text-xs font-medium text-white hover:bg-sky-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="corner-down-left" className="h-3.5 w-3.5" /> Send answer{questions.length > 1 ? "s" : ""}
            </button>
            <button
              onClick={() => respond(false)}
              className="rounded-sm border border-edge px-3 py-1 text-xs font-medium text-gray-300 hover:bg-edge/60"
              title="The agent will decide on its own and say what it assumed"
            >
              Skip, let it decide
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
  const silentFailure = !result && !block.images?.length && (block.isError || block.status === "error");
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
            <Icon name="triangle-alert" className="mr-1 inline-block h-3 w-3 align-[-0.15em]" />
            {block.toolName} failed but returned no output — check the agent's next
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
                className="mt-1 inline-flex items-center gap-1.5 rounded-sm bg-edge/80 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-accent/40"
              >
                {expanded ? (
                  <>
                    <Icon name="chevron-up" className="h-3 w-3" /> Collapse
                  </>
                ) : (
                  <>
                    <Icon name="chevron-down" className="h-3 w-3" /> Show all
                  </>
                )}
              </button>
            )}
          </div>
        )}
        {/* Rust writes a path only for a Read it noted (any `octo` the agent
            wrote itself is stripped) or for a file in the tab's image dir, so
            each one is its own allowed root. */}
        {block.images?.map((img, i) =>
          img.path ? (
            <div key={`${img.path}:${i}`} className="mt-1.5">
              <LocalImage
                path={img.path}
                roots={[img.path]}
                alt={img.path.split(/[\\/]/).pop() || "Image"}
                w={img.w}
                h={img.h}
                owned={img.owned}
                seen={img.mtime !== undefined && img.len !== undefined ? { mtime: img.mtime, len: img.len } : undefined}
              />
            </div>
          ) : (
            <div key={`err:${i}`} className="mt-1.5 text-[12px] text-muted">
              {img.mb !== undefined
                ? `Image too large to show (${img.mb} MB)`
                : `Image not kept: ${img.error || "unknown reason"}`}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** A slash command the CLI ran itself: /context, /usage, /model, /recap. */
export function AgentCommandBlockView({ block }: { block: AgentCommandBlock }) {
  const [expanded, setExpanded] = useState(false);
  const ctx = block.context;
  // A recap OctoShell asked for sits under the turn it sums up, as one line.
  if (block.recap) {
    return (
      <div
        className="px-1 text-[12px] leading-relaxed text-muted"
        title={block.recap === "away" ? "Recap from when you came back" : "Recap of a long turn"}
      >
        <span className="mr-1.5 font-semibold text-accent">Recap</span>
        {block.text || "No recap."}
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-edge bg-card">
      <div className="flex items-center gap-2 border-b border-edge/70 px-3 py-1.5 text-xs">
        <span className="font-mono font-semibold text-accent">
          /{block.command}
          {block.args && ` ${block.args}`}
        </span>
        <span className="text-muted">{fmtTime(block.startedAt)}</span>
      </div>
      <div className="px-3 py-2">
        {ctx ? (
          <>
            <ContextUsageView used={ctx.used} window={ctx.window} categories={ctx.categories} />
            <button
              onClick={() => setExpanded((e) => !e)}
              className="mt-2 inline-flex items-center gap-1.5 rounded-sm bg-edge/80 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-accent/40"
            >
              {expanded ? (
                <>
                  <Icon name="chevron-up" className="h-3 w-3" /> Hide the full report
                </>
              ) : (
                <>
                  <Icon name="chevron-down" className="h-3 w-3" /> Full report
                </>
              )}
            </button>
            {expanded && (
              <pre
                className="mt-1.5 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-well/60 px-2 py-1.5 text-[12px] text-gray-300"
                style={{ maxHeight: RESULT_MAX_PX }}
              >
                {block.text}
              </pre>
            )}
          </>
        ) : block.text ? (
          <Markdown text={block.text} className="text-[13px] text-gray-200" />
        ) : (
          <div className="text-[12px] text-muted">No output.</div>
        )}
      </div>
    </div>
  );
}

/** /context: how full the window is, then what fills it. */
function ContextUsageView({ used, window, categories }: NonNullable<AgentCommandBlock["context"]>) {
  const pct = window > 0 ? Math.min(100, Math.round((used / window) * 100)) : 0;
  return (
    <div className="text-[12px]">
      <div className="flex items-baseline gap-2 text-gray-200">
        <span className="font-semibold">
          {fmtTokens(used)} of {fmtTokens(window)} tokens
        </span>
        <span className="text-muted">{pct}% used</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-edge">
        <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
      </div>
      {categories.length > 0 && (
        <table className="mt-2 w-full">
          <tbody>
            {categories.map((c) => (
              <tr key={c.name} className={c.kind === "used" ? "text-gray-300" : "text-muted"}>
                <td className="py-0.5 pr-3">{c.name}</td>
                <td className="py-0.5 pr-3 text-right tabular-nums">{fmtTokens(c.tokens)}</td>
                <td className="w-12 py-0.5 text-right tabular-nums">
                  {window > 0 ? `${((c.tokens / window) * 100).toFixed(1)}%` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** The conversation was compacted: how much it held before and after. */
export function AgentCompactBlockView({ block }: { block: AgentCompactBlock }) {
  const title = `${block.before.toLocaleString()} → ${block.after.toLocaleString()} tokens`;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-edge bg-card px-3 py-1.5 text-xs">
      {block.trigger === "idle" ? (
        <span className="text-gray-200" title={`${title}. A prompt sent after the cache expired would have re-sent all of it.`}>
          <span className="font-semibold text-accent">Compacted while idle, before the cache expired</span>{" "}
          <span className="tabular-nums">({fmtTokens(block.before)} → {fmtTokens(block.after)})</span>
        </span>
      ) : (
        <>
          <span className="font-semibold text-accent">
            {block.trigger === "auto" ? "Compacted automatically" : "Compacted"}
          </span>
          <span className="tabular-nums text-gray-200" title={title}>
            {fmtTokens(block.before)} → {fmtTokens(block.after)} tokens
          </span>
        </>
      )}
      {block.durationMs !== undefined && <span className="text-muted">in {fmtDuration(block.durationMs)}</span>}
      <span className="text-muted">{fmtTime(block.startedAt)}</span>
    </div>
  );
}
