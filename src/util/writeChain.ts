/** Run jobs for one key strictly in order. A job starts after the earlier ones
 *  for that key have settled, even if one of them failed. The map holds only the
 *  newest job still pending. */
export function chainWrite(
  chains: Map<string, Promise<unknown>>,
  key: string,
  job: () => Promise<unknown>,
): Promise<unknown> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(job);
  chains.set(key, next);
  const done = () => {
    if (chains.get(key) === next) chains.delete(key);
  };
  next.then(done, done);
  return next;
}
