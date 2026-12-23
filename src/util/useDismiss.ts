import { useEffect, useRef, type RefObject } from "react";

/** Close an overlay (menu, popover, dialog, panel) the way every overlay in the
 *  app closes: Escape, and by default a click outside `ref`.
 *
 *  Open overlays form a stack, so Escape closes only the top one: with a
 *  confirm open inside Settings, the first Escape closes the confirm and the
 *  second closes Settings. A key a control already used (preventDefault) is
 *  left alone, and the one Escape that closes something is marked used, so
 *  window listeners further out don't act on it too.
 *
 *  Focus goes back to whatever had it when the overlay opened, so Tab carries
 *  on from the button that opened it. A dialog (`trap`) also takes focus on
 *  open, to its `[data-autofocus]` element or its first control, and keeps Tab
 *  inside until it closes.
 *
 *  `pointerdown` rather than `click` for the outside check: the menu goes away
 *  before the outside target reacts, which is what a native menu does.
 *  Listens only while `open`, so an idle overlay costs nothing. */
export interface DismissOptions {
  /** Close on a click outside `ref`. Default true; off for panels and cards
   *  that sit beside the work rather than over it. */
  outside?: boolean;
  /** A modal dialog: take focus on open and keep Tab inside. */
  trap?: boolean;
}

interface Layer {
  ref: RefObject<HTMLElement | null>;
  close: () => void;
  trap: boolean;
}

const stack: Layer[] = [];

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** A field that has something of its own to close (an open completion menu, a
 *  typed name) sets this attribute while it does, and Escape there is its own:
 *  the overlay stack leaves the key alone, so the first Escape closes the
 *  field's thing and the next one, with the attribute gone, closes the top
 *  overlay. */
export const OWN_ESCAPE = "data-own-escape";

function ownsEscape(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`[${OWN_ESCAPE}]`) !== null;
}

/** True while a modal dialog (`trap`) is open, for window shortcuts that
 *  shouldn't act on the page behind it. */
export function modalOpen(): boolean {
  return stack.some((l) => l.trap);
}

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement);
}

/** Escape from outside the top overlay, seen before anything else gets it. A
 *  terminal keeps keys to itself (xterm stops them), so without this, Escape
 *  with focus in a terminal went to the program there and the menu stayed open.
 *  Inside the overlay, its own fields see the key first (`onKey` below). */
function onKeyCapture(e: KeyboardEvent) {
  const top = stack[stack.length - 1];
  if (!top || e.key !== "Escape") return;
  if (e.target instanceof Node && top.ref.current?.contains(e.target)) return;
  if (ownsEscape(e.target)) return;
  e.preventDefault();
  e.stopPropagation();
  top.close();
}

function onKey(e: KeyboardEvent) {
  const top = stack[stack.length - 1];
  if (!top || e.defaultPrevented) return;
  if (e.key === "Escape") {
    if (ownsEscape(e.target)) return;
    e.preventDefault();
    top.close();
    return;
  }
  if (e.key === "Tab" && top.trap && top.ref.current) {
    const els = focusables(top.ref.current);
    if (els.length === 0) return;
    const first = els[0];
    const last = els[els.length - 1];
    const inside = top.ref.current.contains(document.activeElement);
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  }
}

export function useDismiss(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  close: () => void,
  { outside = true, trap = false }: DismissOptions = {},
) {
  // The latest close, without re-running the effect on every render (callers
  // pass inline arrows), which would reorder the stack and move focus.
  const closeRef = useRef(close);
  closeRef.current = close;
  // Who had focus when it opened, read while rendering: by the time effects run,
  // an `autoFocus` field inside the overlay has already taken it.
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpen.current = open;

  useEffect(() => {
    if (!open) return;
    const opener = openerRef.current;
    const layer: Layer = { ref, close: () => closeRef.current(), trap };
    stack.push(layer);
    if (stack.length === 1) {
      document.addEventListener("keydown", onKeyCapture, true);
      document.addEventListener("keydown", onKey);
    }

    if (trap) {
      // After the dialog has painted its controls.
      requestAnimationFrame(() => {
        const root = ref.current;
        if (!root || root.contains(document.activeElement)) return;
        (root.querySelector<HTMLElement>("[data-autofocus]") ?? focusables(root)[0])?.focus();
      });
    }

    const onDown = (e: PointerEvent) => {
      if (stack[stack.length - 1] !== layer) return;
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      closeRef.current();
    };
    if (outside) document.addEventListener("pointerdown", onDown);

    return () => {
      const i = stack.indexOf(layer);
      if (i >= 0) stack.splice(i, 1);
      if (stack.length === 0) {
        document.removeEventListener("keydown", onKeyCapture, true);
        document.removeEventListener("keydown", onKey);
      }
      if (outside) document.removeEventListener("pointerdown", onDown);
      // Back to the opener, unless focus has already gone somewhere else on
      // purpose (a click into another field closed this overlay).
      const now = document.activeElement;
      const lost = !now || now === document.body || !now.isConnected || (ref.current?.contains(now) ?? false);
      if (lost && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open, ref, outside, trap]);
}
