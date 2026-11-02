import { useState } from "react";
import { Icon } from "../ui/icons";

/** Click → clipboard, then a checkmark for 2s once the copy went through.
 *  Fixed size, so the swap never reflows the row. */
export function CopyButton({ text, label = "Copy to clipboard", className = "" }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      (e) => console.warn("copy to clipboard failed", e),
    );
  };
  return (
    <button
      onClick={copy}
      title={copied ? "Copied" : label}
      aria-label={copied ? "Copied" : label}
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm transition-colors ${
        copied ? "text-emerald-400" : "text-muted hover:bg-edge/60 hover:text-gray-100"
      } ${className}`}
    >
      {copied ? <Icon name="check" className="h-3 w-3" /> : <Icon name="copy" className="h-3 w-3" />}
    </button>
  );
}
