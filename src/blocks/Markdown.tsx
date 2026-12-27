import { Children, Fragment, memo, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import { CodeBlock } from "./CodeBlock";
import { Diagram } from "./Diagram";
import { HtmlPage } from "./HtmlPage";
import { isHtml } from "./pageDoc";
import { asWritten, isWebLink, pictureFile } from "./markdownText";
import { Picture } from "./Picture";
import { CheckIcon, CloseIcon, CompactedIcon, DeleteIcon, HaltIcon, NewSessionIcon, QaIcon, SendIcon, StopIcon, TestsIcon, WarningIcon } from "../ui/icons";

/** A plain `<a>` would take the app's own window to the page. */
function Link({ href, children }: { href?: string; children?: ReactNode }) {
  if (!isWebLink(href)) return <span title={href}>{children}</span>;
  return (
    <a
      href={href}
      title={href}
      onClick={(e) => {
        e.preventDefault();
        invoke("open_url", { url: href }).catch((err) => console.warn("couldn't open the link", err));
      }}
      className="text-accent underline underline-offset-2 hover:opacity-80"
    >
      {children}
    </a>
  );
}

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true), () => {})}
      aria-label="Copy code"
      className="absolute right-1 top-1 rounded-sm border border-edge bg-panel px-1.5 py-0.5 text-[11px] text-gray-200 opacity-0 transition-opacity hover:bg-edge focus-visible:opacity-100 group-hover:opacity-100"
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function FencedCode({ code, lang }: { code: string; lang: string }) {
  const block = (
    <div className="group relative my-2">
      <CodeBlock code={code} lang={lang} className="overflow-x-auto rounded-sm bg-well px-2 py-1.5 text-[14px] text-gray-200" />
      <CopyCode code={code} />
    </div>
  );
  if (isHtml(lang) && code.trim()) return <HtmlPage code={code} copy={<CopyCode code={code} />}>{block}</HtmlPage>;
  return lang === "mermaid" ? <Diagram code={code} copy={<CopyCode code={code} />}>{block}</Diagram> : block;
}

/** A reply is a message, not a document: its headings are all one size. */
const heading = ({ children }: { children?: ReactNode }) => <div className="mb-1 mt-3 font-semibold text-gray-100">{children}</div>;

const ITEM = "my-0.5 whitespace-pre-wrap [&>ol]:my-0.5 [&>p]:my-1 [&>ul]:my-0.5";

// Out here, so a render does not make them anew and mount every block again.
const COMPONENTS: Components = {
  h1: heading, h2: heading, h3: heading, h4: heading, h5: heading, h6: heading,
  // Agents break lines on purpose, where Markdown would join them.
  p: ({ children }) => <p className="my-2 whitespace-pre-wrap">{children}</p>,
  strong: ({ children }) => <strong className="font-medium text-gray-100">{children}</strong>,
  blockquote: ({ children }) => <blockquote className="my-2 border-l-2 border-edge pl-2 text-muted">{children}</blockquote>,
  ul: ({ className, children }) => (
    <ul className={`my-2 whitespace-normal ${className?.includes("contains-task-list") ? "list-none pl-1" : "list-disc pl-5"}`}>{children}</ul>
  ),
  ol: ({ start, children }) => <ol start={start} className="my-2 list-decimal whitespace-normal pl-7">{children}</ol>,
  // The line breaks between its parts would be drawn too.
  li: ({ children }) => <li className={ITEM}>{Children.toArray(children).filter((c) => c !== "\n")}</li>,
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled className="mr-1.5 align-middle accent-accent" />,
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  // The window loads no pictures from outside: those are links.
  img: ({ src, alt }) => {
    const url = typeof src === "string" ? src : undefined;
    const file = pictureFile(url);
    return file ? <Picture path={file} alt={alt} /> : <Link href={url}>{alt || (url ?? "")}</Link>;
  },
  hr: () => <hr className="my-3 border-edge" />,
  table: ({ children }) => <div className="my-2 overflow-x-auto"><table className="border-collapse">{children}</table></div>,
  th: ({ style, children }) => <th style={style} className="border border-edge bg-edge/30 px-2 py-1 text-left font-semibold text-gray-100">{children}</th>,
  td: ({ style, children }) => <td style={style} className="border border-edge px-2 py-1 align-top">{children}</td>,
  code: ({ children }) => <code className="rounded-sm bg-well px-1 text-[0.9em] text-accentfill">{children}</code>,
  pre: ({ node }) => {
    const el = node?.children[0];
    if (el?.type !== "element") return null;
    const names = Array.isArray(el.properties.className) ? el.properties.className.map(String) : [];
    const code = el.children.map((c) => (c.type === "text" ? c.value : "")).join("").replace(/\n$/, "");
    return <FencedCode code={code} lang={names.find((c) => c.startsWith("language-"))?.slice(9) ?? ""} />;
  },
};
/** The signs OctoShell starts its own messages with. They stay in the text, which the
 *  orchestrator reads, and are drawn as icons. */
const SIGNS: [sign: string, icon: ComponentType<{ className?: string }>, tone: string][] = [
  ["⚠️", WarningIcon, "text-amber-300"], ["🛑", HaltIcon, "text-red-300"], ["⏹️", StopIcon, "text-red-300"],
  ["🔍", QaIcon, "text-emerald-300"], ["🚀", SendIcon, "text-accent"], ["🧪", TestsIcon, "text-accent"],
  ["🗜", CompactedIcon, "text-accent"], ["🧠", NewSessionIcon, "text-accent"], ["🧹", DeleteIcon, "text-muted"],
];
/** The verdict in a line of the QA's summary: "**title** — ✓ approve · note: …". */
const verdict = (part: ReactNode) => {
  const m = typeof part === "string" ? /^ — ([✓✗]) (.*)$/s.exec(part) : null;
  if (!m) return part;
  return <Fragment key="verdict"> — {m[1] === "✓" ? <CheckIcon className="text-emerald-300" /> : <CloseIcon className="text-red-300" />} {m[2]}</Fragment>;
};
const signOf = (text: unknown) => (typeof text === "string" ? SIGNS.find(([sign]) => text.startsWith(`${sign} `)) : undefined);

/** For a message that starts with such a sign: its other paragraphs can have one too. */
const SIGNED: Components = {
  ...COMPONENTS,
  li: ({ children }) => <li className={ITEM}>{Children.toArray(children).filter((c) => c !== "\n").map(verdict)}</li>,
  p: ({ children }) => {
    const [first, ...rest] = Children.toArray(children);
    const found = signOf(first);
    if (!found) return <p className="my-2 whitespace-pre-wrap">{children}</p>;
    const [sign, Icon, tone] = found;
    return <p className="my-2 whitespace-pre-wrap"><Icon className={tone} />{String(first).slice(sign.length)}{rest}</p>;
  },
};
// "~5 ms" is about 5 ms, not struck out.
const PLUGINS: Options["remarkPlugins"] = [[remarkGfm, { singleTilde: false }], asWritten];

/** The usual filter takes `C:` for a scheme and empties the address. A picture's is
 *  read by `pictureFile` instead. */
const address: Options["urlTransform"] = (url, key) => (key === "src" ? url : defaultUrlTransform(url));

/** A reply grows many times a second and is parsed whole each time, so take it
 *  at most ten times a second. */
function useCalm(text: string): string {
  const [shown, setShown] = useState(text);
  const last = useRef(0);
  useEffect(() => {
    if (text === shown) return;
    const t = setTimeout(() => {
      last.current = Date.now();
      setShown(text);
    }, Math.max(0, last.current + 100 - Date.now()));
    return () => clearTimeout(t);
  }, [text, shown]);
  return shown;
}

/** Messages of the feed, the assistant and Strategy, as GitHub's Markdown. HTML in
 *  one is shown as text and never run. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const shown = useCalm(text);
  return (
    <div className={`font-chat break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0 ${className ?? "text-sm text-gray-100"}`}>
      <ReactMarkdown remarkPlugins={PLUGINS} urlTransform={address} components={signOf(shown) ? SIGNED : COMPONENTS}>{shown}</ReactMarkdown>
    </div>
  );
});
