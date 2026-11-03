// Keeps a failed history read from turning into an overwrite. A read error and
// "no row yet" look the same to a caller that gets null, so the read says which
// it was, and a tab whose read failed never upserts its blocks (its prefs still
// save). Pure: the database comes in through deps.

export type BlocksRead = { ok: true; data: string | null } | { ok: false };

export interface HistoryDeps {
  load: (id: string) => Promise<BlocksRead>;
  save: (id: string, data: string, at: number) => Promise<boolean>;
  warn?: (msg: string) => void;
}

export function createHistoryGuard(deps: HistoryDeps) {
  let readFailed = false;
  let warned = false;
  return {
    get readFailed(): boolean {
      return readFailed;
    },
    /** The stored blob, or null for "no row" (and after a failed read). */
    async load(id: string): Promise<string | null> {
      const r = await deps.load(id);
      if (!r.ok) {
        readFailed = true;
        return null;
      }
      return r.data;
    },
    /** Upsert, unless the read failed: then the stored row stays untouched. */
    async save(id: string, data: string, at: number): Promise<boolean> {
      if (readFailed) {
        if (!warned) {
          warned = true;
          (deps.warn ?? console.warn)(`History for ${id} could not be read, so it is not saved over the stored copy.`);
        }
        return false;
      }
      return deps.save(id, data, at);
    },
  };
}
