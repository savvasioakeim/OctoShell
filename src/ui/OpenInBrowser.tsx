import { invoke } from "@tauri-apps/api/core";

// Round 9 swaps this for <Icon name="external-link" />.
const OpenIcon = () => (
  <svg viewBox="0 0 14 14" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 2.5H3A1.5 1.5 0 0 0 1.5 4v7A1.5 1.5 0 0 0 3 12.5h7a1.5 1.5 0 0 0 1.5-1.5V8" />
    <path d="M8.5 1.5h4v4M12.5 1.5 6.5 7.5" />
  </svg>
);

/** Opens a local dev server in the default browser, or, given `html`, an
 *  agent's page saved to the previews folder. Same box and states as
 *  CopyButton, so the two sit side by side in a row. Callers pass a URL that
 *  already went through `httpOnly` / `portUrl`. `onResult` hears the error
 *  text, or null once a page opened. */
export function OpenInBrowserButton({
  url,
  html,
  onResult,
  className = "",
}: {
  url?: string;
  html?: string;
  onResult?: (error: string | null) => void;
  className?: string;
}) {
  const open = () => {
    const call = html !== undefined ? invoke("open_html_preview", { html }) : invoke("open_url", { url });
    void call.then(
      () => onResult?.(null),
      (e) => {
        console.warn("open in browser failed", e);
        onResult?.(String(e));
      },
    );
  };
  return (
    <button
      onClick={open}
      title="Open in browser"
      aria-label="Open in browser"
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors hover:bg-edge/60 hover:text-gray-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${className}`}
    >
      <OpenIcon />
    </button>
  );
}
