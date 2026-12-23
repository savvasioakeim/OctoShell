import { useEffect, useRef, type RefObject } from "react";

/** Close an open menu on Escape or on a press outside every `[data-menu]` in
 *  `root`. Escape puts the focus back where it was when the menu opened.
 *  Listens only while open. */
export function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
    const onDown = (e: PointerEvent) => {
      const menu = e.target instanceof Element ? e.target.closest("[data-menu]") : null;
      if (!menu || !root.current?.contains(menu)) closeRef.current();
    };
    // Capture: a terminal keeps the keys it is given.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, root]);
}
