import { useState } from "react";
import type { ContextUsage } from "../agents/slash";
import { fmtTime } from "./AgentBlock";
import { Markdown } from "./Markdown";
import { Bar, fmtTokens } from "./StatusMeters";
import { DownIcon, UpIcon } from "../ui/icons";

/** What the CLI answered to a slash command such as /context. */
export function CommandBlockView({ text, at, command }: { text: string; at?: number; command: { name: string; context?: ContextUsage } }) {
  const [full, setFull] = useState(false);
  return (
    <div className="rounded-lg border border-edge bg-card px-3 py-2">
      <div className="mb-1 flex items-center gap-2 text-[11px]">
        <span className="font-semibold text-accent">/{command.name}</span>
        {at !== undefined && <span className="text-muted">{fmtTime(at)}</span>}
      </div>
      {command.context ? (
        <>
          <ContextParts context={command.context} />
          <button
            onClick={() => setFull((f) => !f)}
            aria-expanded={full}
            className="mt-2 rounded-sm bg-edge/80 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-accent/40"
          >
            {full ? <><UpIcon /> Hide the full report</> : <><DownIcon /> Full report</>}
          </button>
          {full && (
            <pre className="mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-well px-2 py-1.5 text-xs text-gray-200">
              {text}
            </pre>
          )}
        </>
      ) : (
        <Markdown text={text || "It printed nothing."} />
      )}
    </div>
  );
}

function ContextParts({ context }: { context: ContextUsage }) {
  const { used, window, parts } = context;
  const pct = Math.round((used / window) * 100);
  const sum = (kind: string) => parts.filter((p) => p.kind === kind).reduce((n, p) => n + p.tokens, 0);
  const rest = [
    [sum("free"), "free"],
    [sum("buffer"), "kept for automatic compacting"],
    [sum("deferred"), "of tools that load only when needed"],
  ].filter(([n]) => n);
  return (
    <div className="max-w-md text-xs text-gray-200">
      <div>
        {fmtTokens(used)} of {fmtTokens(window)} tokens, {pct}%
      </div>
      <Bar pct={pct} tone="" />
      <table className="mt-2 w-full">
        <tbody>
          {parts.filter((p) => p.kind === "used").map((p) => (
            <tr key={p.name}>
              <th scope="row" className="py-0.5 text-left font-normal">{p.name}</th>
              <td className="py-0.5 text-right tabular-nums">{fmtTokens(p.tokens)}</td>
              <td className="w-14 py-0.5 text-right tabular-nums text-muted">{((p.tokens / window) * 100).toFixed(1)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rest.length > 0 && <p className="mt-1.5 text-muted">{rest.map(([n, what]) => `${fmtTokens(n as number)} ${what}`).join(" · ")}</p>}
    </div>
  );
}
