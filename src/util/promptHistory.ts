// Up/Down recalls earlier prompts, like a shell or the Claude Code CLI.
//
// Kept per place you type (a project's shell, its agent, the orchestrator) and
// saved, so it survives switching tabs and restarting. The arrows only take over
// when the caret is on the first line (Up) or the last line (Down), so moving
// around a multi-line message still works.

import { useCallback, useRef, useState } from "react";
import { loadJSON, saveJSON } from "./persist";
import { looksSecret, withoutSecrets } from "./secretFilter";

const MAX = 200;

/** The stored list, minus anything that looks like a secret. A list saved before
 *  the filter existed is cleaned once, and written back only if it changed. */
function loadHistory(key: string): string[] {
  const items = loadJSON<string[]>(key, []);
  const clean = withoutSecrets(items);
  if (!clean) return items;
  saveJSON(key, clean);
  return clean;
}

export function usePromptHistory(key: string) {
  const [items, setItems] = useState<string[]>(() => loadHistory(key));
  const keyRef = useRef(key);
  // A different tab reusing this input gets its own list.
  if (keyRef.current !== key) {
    keyRef.current = key;
    setItems(loadHistory(key));
  }
  /** Position while browsing; -1 = not browsing (editing a new message). */
  const idx = useRef(-1);
  /** What was typed before browsing started, restored when Down walks past the end. */
  const draft = useRef("");

  const push = useCallback((v: string) => {
    const text = v.trim();
    idx.current = -1;
    // A command or prompt with a secret in it is never remembered, in memory or on disk.
    if (!text || looksSecret(text)) return;
    setItems((h) => {
      const next = [...h.filter((x) => x !== text), text].slice(-MAX);
      saveJSON(keyRef.current, next);
      return next;
    });
  }, []);

  /** Handle Up/Down; true when the key was used for history. */
  const onArrow = (e: React.KeyboardEvent<HTMLTextAreaElement>, value: string, set: (v: string) => void): boolean => {
    if (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return false;
    const el = e.currentTarget;
    const caret = el.selectionStart ?? 0;
    if (e.key === "ArrowUp") {
      if (!items.length || value.slice(0, caret).includes("\n")) return false;
      if (idx.current < 0) draft.current = value;
      idx.current = idx.current < 0 ? items.length - 1 : Math.max(0, idx.current - 1);
      e.preventDefault();
      set(items[idx.current]);
      return true;
    }
    if (e.key === "ArrowDown") {
      if (idx.current < 0 || value.slice(caret).includes("\n")) return false;
      e.preventDefault();
      idx.current += 1;
      if (idx.current >= items.length) {
        idx.current = -1;
        set(draft.current);
      } else {
        set(items[idx.current]);
      }
      return true;
    }
    return false;
  };

  return { push, onArrow };
}
