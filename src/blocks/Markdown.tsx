import { memo, useContext, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import { FencedCode } from "./FencedCode";
import { HtmlFence } from "./HtmlFence";
import { isHtmlFence } from "./htmlPreview";
import { ImageRootsContext, LocalImage } from "./LocalImage";
import { mimeForPath, resolveImageSrc } from "./localImageSrc";
import { MermaidDiagram } from "./Mermaid";
import { remarkOpenFence } from "./openFence";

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

/** An image in a reply. A local image file in the tab's folders shows inline,
 *  read through the checked read_image command. Anything else, or anything it
 *  refuses, stays today's link: the window's CSP blocks remote images, and the
 *  orchestrator and Strategy (no context) keep links. */
function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const ctx = useContext(ImageRootsContext);
  const link = <Link href={src}>{alt || src}</Link>;
  const path = ctx && src ? resolveImageSrc(src, ctx.cwd) : null;
  if (!ctx || !path || !mimeForPath(path)) return link;
  return <LocalImage path={path} roots={ctx.roots} alt={alt || path.split(/[\\/]/).pop() || "Image"} fallback={link} />;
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
  img: ({ src, alt }) => <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} />,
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
  // language and hand them to CodeBlock, which highlights with the theme. A
  // mermaid fence is drawn as a diagram instead, and an html fence can render.
  pre: ({ node }) => {
    const el = node?.children[0];
    if (!el || el.type !== "element") return null;
    const cls = el.properties.className;
    const lang = Array.isArray(cls) ? (cls.map(String).find((c) => c.startsWith("language-"))?.slice(9) ?? "") : "";
    const code = el.children
      .map((c) => (c.type === "text" ? c.value : ""))
      .join("")
      .replace(/\n$/, "");
    if (lang.toLowerCase() === "mermaid") return <MermaidDiagram code={code} />;
    if (isHtmlFence(lang) && code.trim()) {
      return <HtmlFence code={code} lang={lang} streaming={el.properties.dataOpen === "true"} />;
    }
    return <FencedCode code={code} lang={lang} />;
  },
};

const PLUGINS = [remarkGfm, remarkOpenFence];

// The default transform empties `file://` URLs. An image's src is only ever
// resolved to a path for read_image or shown as text, so it passes as written;
// every other URL keeps the default.
const URL_TRANSFORM: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" ? url : defaultUrlTransform(url);

/**
 * Markdown renderer shared by the agent feed, the orchestrator and the
 * strategy panel: GitHub-flavoured Markdown (lists, tables, links, task lists,
 * strikethrough) through react-markdown, with fenced code highlighted in the
 * selected theme. Raw HTML in a message is shown as text, never run.
 */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0 ${className ?? "text-sm text-gray-100"}`}>
      <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS} urlTransform={URL_TRANSFORM}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
