import { invoke } from "@tauri-apps/api/core";
import { Icon } from "./icons";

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
      <Icon name="external-link" className="h-3 w-3" />
    </button>
  );
}
