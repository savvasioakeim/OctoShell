// Text you typed and have not sent, so a restart gives it back.
import { useEffect, useState } from "react";
import { loadJSON, removeKey, saveJSON } from "./persist";
import { looksSecret } from "./secretFilter";

/** Written once typing stops for this long, never at each letter. */
export const REST_MS = 1000;

/** The text if it may be on disk, else "": a password stays in memory only. */
export const keepable = (text: string): string => (text.length <= 100_000 && !looksSecret(text) ? text : "");

/** `useState("")` that outlives a restart. */
export function useUnsent(key: string): [string, (text: string) => void] {
  const [text, setText] = useState(() => loadJSON<string>(key, ""));
  useEffect(() => {
    const save = () => {
      const kept = keepable(text);
      if (kept) saveJSON(key, kept);
      else removeKey(key);
    };
    if (!text) return save(); // sent: it must not come back
    const t = setTimeout(save, REST_MS);
    return () => clearTimeout(t);
  }, [key, text]);
  return [text, setText];
}
