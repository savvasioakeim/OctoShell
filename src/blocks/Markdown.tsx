import type { ReactNode } from "react";
import { CodeBlock } from "./CodeBlock";

/** PR and issue numbers (#123) in plain text, not the end of a word (C#7). */
const REF = /(?<!\w)(#\d+)\b/;
/** A code span that holds only a hex id (a task id or a commit), as the
 *  orchestrator writes `6a4e2c67` or `6a4e2c67…`: letters and digits both, so
 *  a plain number stays code. */
const HEX_ID = /^(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}…?$/;
const REF_CLASS = "text-sky-300";

/** Plain text with its PR numbers coloured. */
function renderRefs(text: string, key: () => number): ReactNode[] {
  // The capture group keeps each number in the split, at the odd indexes.
  return text
    .split(REF)
    .map((part, i) => (i % 2 ? <span key={key()} className={REF_CLASS}>{part}</span> : part))
    .filter((part) => part !== "");
}

/** Inline markdown: **bold** and `code`. Returns React nodes for one line.
 *  `tokens`: bold reads as a project or branch name and takes the accent, and
 *  PR numbers and task ids take a colour of their own. */
function renderInline(text: string, tokens = false): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /(\*\*[^*]+?\*\*|`[^`]+?`)/g;
  let last = 0;
  let key = 0;
  const next = () => key++;
  const plain = (t: string) => (tokens ? renderRefs(t, next) : [t]);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push(...plain(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("**")) {
      nodes.push(<strong key={key++} className={`font-medium ${tokens ? "text-accent" : "text-gray-100"}`}>{tok.slice(2, -2)}</strong>);
    } else {
      const id = tokens && HEX_ID.test(tok.slice(1, -1));
      nodes.push(
        <code key={key++} className={`rounded-sm bg-edge px-1 text-[0.9em] ${id ? REF_CLASS : "text-accent"}`}>
          {tok.slice(1, -1)}
        </code>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(...plain(text.slice(last)));
  return nodes;
}

/** Prose between code fences: headings, blockquotes, blank lines, inline marks. */
function Prose({ text, tokens }: { text: string; tokens?: boolean }) {
  const lines = text.split("\n");
  return (
    <>
      {lines.map((line, i) => {
        if (/^#{1,6}\s/.test(line)) {
          return (
            <div key={i} className="mb-1 mt-2 font-semibold text-gray-100">
              {renderInline(line.replace(/^#{1,6}\s/, ""), tokens)}
            </div>
          );
        }
        if (/^>\s?/.test(line)) {
          return (
            <div
              key={i}
              className="border-edge pl-2 text-muted"
              style={{ borderLeftWidth: 2, borderLeftStyle: "solid" }}
            >
              {renderInline(line.replace(/^>\s?/, ""), tokens)}
            </div>
          );
        }
        if (line.trim() === "") return <div key={i} className="h-2" />;
        return (
          <div key={i} className="whitespace-pre-wrap break-words">
            {renderInline(line, tokens)}
          </div>
        );
      })}
    </>
  );
}

/**
 * Lightweight markdown renderer shared by the agent feed and the assistant:
 * fenced code (syntax-highlighted) split from prose, with inline bold/code,
 * headings and blockquotes. Intentionally minimal — not a full CommonMark impl.
 * `tokens` colours names and ids the way the orchestrator writes them.
 */
export function Markdown({ text, className, tokens }: { text: string; className?: string; tokens?: boolean }) {
  const parts = text.split(/```/);
  return (
    <div className={className ?? "text-sm text-gray-100"}>
      {parts.map((part, i) => {
        if (i % 2 === 0) return <Prose key={i} text={part} tokens={tokens} />;
        const nl = part.indexOf("\n");
        const lang = nl >= 0 ? part.slice(0, nl).trim() : "";
        const code = (nl >= 0 ? part.slice(nl + 1) : part).replace(/\n$/, "");
        return (
          <CodeBlock
            key={i}
            code={code}
            lang={lang}
            className="my-1 overflow-x-auto rounded-sm bg-well px-2 py-1.5 text-[14px] text-gray-200"
          />
        );
      })}
    </div>
  );
}
