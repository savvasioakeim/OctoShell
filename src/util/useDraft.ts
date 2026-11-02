// A field's text as a draft: typing stays in memory, and the draft is written
// when the field unmounts or switches to another key. No timer, no write per key.

import { useCallback, useEffect, useRef, useState } from "react";
import { dropDraft, keepDraft, readDraft, saveDraft, type DraftScope } from "./drafts";

/** [value, set, clear]. `clear` forgets the draft (call it on send). */
export function useDraft(key: string, scope: DraftScope = "disk"): [string, (v: string) => void, () => void] {
  const [value, setValue] = useState(() => readDraft(key));
  const keyRef = useRef(key);
  // Another key (another tab or chat reusing this field) brings its own draft.
  if (keyRef.current !== key) {
    keyRef.current = key;
    setValue(readDraft(key));
  }
  // Save on unmount and when the key changes, with the key being left.
  useEffect(() => () => void saveDraft(key), [key]);
  const set = useCallback(
    (v: string) => {
      keepDraft(keyRef.current, v, scope);
      setValue(v);
    },
    [scope],
  );
  const clear = useCallback(() => {
    dropDraft(keyRef.current);
    setValue("");
  }, []);
  return [value, set, clear];
}
