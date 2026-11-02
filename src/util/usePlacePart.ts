import { useEffect, useRef } from "react";
import { addPlacePart, type Place } from "./place";

/** Contribute `part` to the stored place while mounted. Read through a ref at
 *  flush, so a change costs no write and no extra render. */
export function usePlacePart(part: Partial<Place>): void {
  const ref = useRef(part);
  ref.current = part;
  useEffect(() => addPlacePart(() => ref.current), []);
}
