import { memo, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import { CodeBlock } from "./CodeBlock";
import { CopyButton } from "./CopyButton";

const WEB_LINK = /^(https?:|mailto:)/i;

/** A link in a reply. A click on a plain `<a>` would navigate the app's own
 *  window away, so web and mail links go to the default browser instead, and
 *  anything else (a file path, a relative link) stays text with its target on
 *  hover. */
function Link({ href, children }: { href?: string; children: ReactNode }) {
  if (!href || !WEB_LINK.test(href)) return <span title={href}>{children}</span>;
  const open = (e: MouseEvent) => {
    e.preventDefault();
    invoke("open_url", { url: href }).catch((err) => console.warn("open link failed", err));
  };
  return (
    <a href={href} title={href} onClick={open} className="text-accent underline underline-offset-2 hover:opacity-80">
      {children}
    </a>
  );
}

/** Every heading level looks the same: a reply is a message, not a document. */
const heading = ({ children }: { children?: ReactNode }) => (
  <div className="mb-1 mt-2 font-semibold text-gray-100">{children}</div>
);

// Defined once, outside the component, so react-markdown doesn't see a new set
// of components on every render. Sizes are relative so each caller's text size
// (the feed's 14px, a tool result's 13px) carries through.
const COMPONENTS: Components = {
  h1: heading,
  h2: heading,
  h3: heading,
  h4: heading,
  h5: heading,
  h6: heading,
  // Keep single line breaks: agents lay out short lines on purpose.
  p: ({ children }) => <p className="my-2 whitespace-pre-wrap">{children}</p>,
  strong: ({ children }) => <strong className="font-medium text-gray-100">{children}</strong>,
  blockquote: ({ children }) => <blockquote className="my-2 border-l-2 border-edge pl-2 text-muted">{children}</blockquote>,
  ul: ({ className, children }) => (
    // GFM task lists carry their own checkboxes, so no bullet as well.
    <ul className={`my-2 ${className === "contains-task-list" ? "list-none pl-1" : "list-disc pl-5"}`}>{children}</ul>
  ),
  ol: ({ start, children }) => (
    <ol start={start} className="my-2 list-decimal pl-5">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="my-0.5 [&>ol]:my-0.5 [&>ul]:my-0.5">{children}</li>,
  input: ({ type, checked }) => <input type={type} checked={checked} disabled className="mr-1.5 align-middle accent-accent" />,
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  // The window's CSP blocks remote images, so an image shows as a link to it.
  img: ({ src, alt }) => {
    const url = typeof src === "string" ? src : undefined;
    return <Link href={url}>{alt || url}</Link>;
  },
  hr: () => <hr className="my-3 border-edge" />,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="border-collapse">{children}</table>
    </div>
  ),
  th: ({ style, children }) => (
    <th style={style} className="border border-edge bg-edge/30 px-2 py-1 text-left font-semibold text-gray-100">
      {children}
    </th>
  ),
  td: ({ style, children }) => (
    <td style={style} className="border border-edge px-2 py-1 align-top">
      {children}
    </td>
  ),
  code: ({ children }) => <code className="rounded-sm bg-well px-1 text-[0.9em] text-accentfill">{children}</code>,
  // A fenced block arrives as <pre><code class="language-x">. Take its text and
  // language and hand them to CodeBlock, which highlights with the theme.
  pre: ({ node }) => {
    const el = node?.children[0];
    if (!el || el.type !== "element") return null;
    const cls = el.properties.className;
    const lang = Array.isArray(cls) ? (cls.map(String).find((c) => c.startsWith("language-"))?.slice(9) ?? "") : "";
    const code = el.children
      .map((c) => (c.type === "text" ? c.value : ""))
      .join("")
      .replace(/\n$/, "");
    return (
      <div className="relative my-1">
        <CodeBlock
          code={code}
          lang={lang}
          className="overflow-x-auto rounded-sm bg-well py-1.5 pl-2 pr-8 text-[14px] text-gray-200"
        />
        <CopyButton text={code} label="Copy code" className="absolute right-1 top-1" />
      </div>
    );
  },
};

const PLUGINS = [remarkGfm];

/**
 * Markdown renderer shared by the agent feed, the orchestrator and the
 * strategy panel: GitHub-flavoured Markdown (lists, tables, links, task lists,
 * strikethrough) through react-markdown, with fenced code highlighted in the
 * selected theme. Raw HTML in a message is shown as text, never run.
 */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0 ${className ?? "text-sm text-gray-100"}`}>
      <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
