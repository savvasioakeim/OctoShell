import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "../ui/icons";

/** A hover popover for a pill whose states need more than a `title` can carry:
 *  the native tooltip shows one line after a delay and truncates on WebKit. This
 *  opens above the pill at once and takes any content (a list of the states,
 *  the current one marked). Keyboard focus opens it too. It renders into
 *  document.body with fixed coordinates, so a clipping ancestor (the header's
 *  overflow) can't cut it off; it flips below the pill when there's no room above. */
export function HoverHint({ hint, children, className = "" }: { hint: ReactNode; children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const anchor = anchorRef.current?.getBoundingClientRect();
    const tip = tipRef.current?.getBoundingClientRect();
    if (!anchor || !tip) return;
    const gap = 6;
    const margin = 8;
    let top = anchor.top - tip.height - gap;
    if (top < margin) top = anchor.bottom + gap;
    const left = Math.min(
      Math.max(margin, anchor.right - tip.width),
      window.innerWidth - tip.width - margin,
    );
    setPos({ top, left });
  }, [open]);

  return (
    <span
      ref={anchorRef}
      className={`relative inline-flex ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      {open &&
        createPortal(
          <span
            ref={tipRef}
            role="tooltip"
            style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? "visible" : "hidden" }}
            className="pointer-events-none fixed z-[1000] block w-64 rounded-lg border border-edge bg-panel px-2.5 py-2 text-left text-[11px] font-normal normal-case leading-relaxed tracking-normal text-gray-200 shadow-xl"
          >
            {hint}
          </span>,
          document.body,
        )}
    </span>
  );
}

/** One line of a HoverHint that lists a pill's states. */
export function HintRow({ icon, label, active, children }: { icon: IconName; label: string; active?: boolean; children: ReactNode }) {
  return (
    <span className={`block ${active ? "text-gray-100" : "text-muted"}`}>
      <Icon name={icon} className="mr-1 inline-block h-3 w-3 align-[-0.15em]" />
      <b className={active ? "text-accent" : ""}>{label}</b>
      {active && <span className="ml-1 text-[10px] text-accent">(now)</span>}
      <span className="block pl-5">{children}</span>
    </span>
  );
}
