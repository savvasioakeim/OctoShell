import { useEffect, useRef, useState } from "react";
import { requestCompletion } from "../shell/completion";
import { asks, fromCompletion, fromHistory, type Suggestion } from "../shell/suggest";

/** The rest of the command that is being typed: an earlier one that starts the same,
 *  or a file. `line` is null when there is nothing to suggest for. */
export function useSuggestion(line: string | null, cwd: string, history: readonly string[]): Suggestion | null {
  const [found, setFound] = useState<{ line: string; cwd: string; s: Suggestion | null } | null>(null);
  const earlier = line === null ? null : fromHistory(history, line);
  const wanted = line !== null && !earlier && asks(line) ? line : null;
  const asking = useRef(false);

  useEffect(() => {
    if (wanted === null || asking.current || (found?.line === wanted && found.cwd === cwd)) return;
    // One question at a time. What was typed meanwhile is asked next, the rest is skipped.
    asking.current = true;
    void requestCompletion(cwd, wanted, wanted.length).then((r) => {
      asking.current = false;
      setFound({ line: wanted, cwd, s: fromCompletion(wanted, r) });
    });
    // `found` asks again when the answer was for an older line.
  }, [wanted, cwd, found]);

  if (earlier || wanted === null || found?.cwd !== cwd || !found.s) return earlier;
  if (found.line === wanted) return found.s;
  // Typing along the suggestion keeps it there until the next answer.
  const { value } = found.s;
  return value.startsWith(wanted) && value.length > wanted.length ? { value, rest: value.slice(wanted.length) } : null;
}
