/** Messages typed while an ACP agent works, sent one at a time in the order
 *  they were typed. A message still waiting when its turn is stopped (or the
 *  tab closes) is never sent, so it can't land in a later turn.
 *
 *  No imports, so `scripts/tests/steerChain.test.mjs` can load it in plain Node. */
export class SteerChain {
  private last: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  /** Run `send` once every earlier one has answered (or failed), or at once when
   *  none is in flight. If `valid()` is false by then, `send` isn't called and
   *  the answer is `null`. */
  enqueue<T>(valid: () => boolean, send: () => Promise<T>): Promise<T | null> {
    const run = () => (valid() ? send() : null);
    const next: Promise<T | null> = this.waiting
      ? this.last.catch(() => {}).then(run)
      : new Promise<T | null>((resolve) => resolve(run()));
    this.waiting++;
    const done = () => {
      this.waiting--;
    };
    next.then(done, done);
    this.last = next;
    return next;
  }
}
