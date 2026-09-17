import { useEffect, type RefObject } from "react";

/** Close a popover when the user clicks outside `ref` or presses Escape.
 *  Listens only while `open`, so an idle popover costs nothing. `pointerdown`
 *  rather than `click`: the menu goes away before the outside target reacts,
 *  which is what a native menu does. */
export function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, ref, close]);
}
