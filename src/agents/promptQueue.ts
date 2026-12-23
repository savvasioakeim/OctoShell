// Messages typed while an agent works, waiting for its turn to end. Pure, so the
// node tests load it as is; ShellController decides when to take from it.

export interface QueuedPrompt {
  id: string;
  text: string;
  /** Sent from the phone companion, so its block can say so. */
  via?: "phone";
  /** Asked to go now: it runs before everything that only waits. */
  now?: boolean;
  /** The turn it waited for failed or was stopped. It stays on screen, and only
   *  goes when someone sends it: what it was meant to follow never happened. */
  held?: boolean;
}

/** Add a message: at the end, or behind the others that asked to go now. */
export function enqueue(q: readonly QueuedPrompt[], p: QueuedPrompt): QueuedPrompt[] {
  if (!p.now) return [...q, p];
  return [...q.filter((x) => x.now), p, ...q.filter((x) => !x.now)];
}

/** Move a waiting message to the ones that go now. */
export function promote(q: readonly QueuedPrompt[], id: string): QueuedPrompt[] {
  const p = q.find((x) => x.id === id);
  if (!p) return [...q];
  return enqueue(q.filter((x) => x.id !== id), { ...p, held: false, now: true });
}

/** Keep everything, but let nothing go by itself. */
export function hold(q: readonly QueuedPrompt[]): QueuedPrompt[] {
  return q.map((x) => ({ ...x, held: true, now: false }));
}

/** The message to run next, and what stays. */
export function takeNext(q: readonly QueuedPrompt[]): { next: QueuedPrompt | null; rest: QueuedPrompt[] } {
  const next = q.find((x) => !x.held) ?? null;
  return { next, rest: q.filter((x) => x !== next) };
}
