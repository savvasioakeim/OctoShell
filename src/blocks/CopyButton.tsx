import { useState } from "react";

const CopyIcon = () => (
  <svg viewBox="0 0 14 14" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4.5" y="4.5" width="7.5" height="7.5" rx="1.4" />
    <path d="M9.5 4.5V3A1.5 1.5 0 0 0 8 1.5H3A1.5 1.5 0 0 0 1.5 3v5A1.5 1.5 0 0 0 3 9.5h1.5" />
  </svg>
);
const CheckIcon = () => (
  <svg viewBox="0 0 14 14" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 7.5 6 11l5.5-8" />
  </svg>
);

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
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}
