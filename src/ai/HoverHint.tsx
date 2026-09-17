import { useState, type ReactNode } from "react";

/** A hover popover for a pill whose states need more than a `title` can carry:
 *  the native tooltip shows one line after a delay and truncates on WebKit. This
 *  opens above the pill at once and takes any content (a list of the states,
 *  the current one marked). Keyboard focus opens it too. */
export function HoverHint({ hint, children }: { hint: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <span
      className="relative inline-flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      {open && (
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full right-0 z-40 mb-1.5 w-64 rounded-lg border border-edge bg-panel px-2.5 py-2 text-left text-[11px] font-normal normal-case leading-relaxed tracking-normal text-gray-200 shadow-xl"
        >
          {hint}
        </span>
      )}
    </span>
  );
}

/** One line of a HoverHint that lists a pill's states. */
export function HintRow({ icon, label, active, children }: { icon: string; label: string; active?: boolean; children: ReactNode }) {
  return (
    <span className={`block ${active ? "text-gray-100" : "text-muted"}`}>
      <span className="mr-1">{icon}</span>
      <b className={active ? "text-accent" : ""}>{label}</b>
      {active && <span className="ml-1 text-[10px] text-accent">(now)</span>}
      <span className="block pl-5">{children}</span>
    </span>
  );
}
