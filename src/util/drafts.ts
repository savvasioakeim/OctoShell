// Text you typed and haven't sent, kept per field.
//
// Typing only changes memory. A draft reaches disk when its field closes
// (saveDraft) or on a whole flush (flushAll: quit, window blur), and only when
// it changed since the last write. Nothing here runs on a timer.
//
// A draft that looks like a secret (secretFilter) stays in memory only: it is
// never written, and a stored older copy of it is removed. The check runs when
// the draft is about to be written, never per keystroke. A write the backend
// reports as failed stays pending and is tried again at the next close or flush. "session" drafts
// (a question's Other text, the moderator note) are never written at all.
//
// Value imports stay with sibling pure modules, so node tests can load this.

import { looksSecret } from "./secretFilter.ts";

export type DraftScope = "disk" | "session";

export interface DraftBackend {
  /** Every stored key this module owns, to its JSON text. */
  load(): Map<string, string>;
  /** Write a key's JSON text; null removes it. Returning false, throwing or
   *  rejecting (or resolving false) means the write failed. */
  write(key: string, json: string | null): boolean | void | Promise<unknown>;
}

const PREFIX = "octoshell.draft.";

/** Keys owned by this module. They live here rather than in persist.ts so the
 *  module has no value import outside its pure siblings. */
export const DRAFT = {
  agent: (id: string) => `${PREFIX}agent.${id}`,
  review: (id: string) => `${PREFIX}review.${id}`,
  dispatch: (id: string) => `${PREFIX}dispatch.${id}`,
  group: (id: string) => `${PREFIX}group.${id}`,
  chat: (id: string) => `${PREFIX}chat.${id}`,
  strategy: `${PREFIX}strategy`,
  /** Memory-only ("session") keys, outside PREFIX so no backend ever loads them. */
  question: (requestId: string, qi: number) => `question.${requestId}.${qi}`,
  questionPrefix: (requestId: string) => `question.${requestId}.`,
  note: (round: number) => `strategy.note.${round}`,
  notePrefix: "strategy.note.",
  place: "octoshell.place",
  wasRunning: "octoshell.devServers.wasRunning",
};

/** The drafts a tab owns: its agent box, review reply and sidebar task. */
export function tabDraftKeys(id: string): string[] {
  return [DRAFT.agent(id), DRAFT.review(id), DRAFT.dispatch(id)];
}

/** The sidebar menu's task field: per project or per group. The blank-area
 *  menu has no task field, so its key never gets text. */
export function menuTaskKey(kind: string, id: string | undefined): string {
  if (id && kind === "project") return DRAFT.dispatch(id);
  if (id && kind === "group") return DRAFT.group(id);
  return "sidebar.task.none";
}

/** localStorage, read once for this module's keys. */
export const localBackend: DraftBackend = {
  load() {
    const out = new Map<string, string>();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k === null) continue;
        if (!k.startsWith(PREFIX) && k !== DRAFT.place && k !== DRAFT.wasRunning) continue;
        const v = localStorage.getItem(k);
        if (v !== null) out.set(k, v);
      }
    } catch {
      /* storage unavailable: start with nothing */
    }
    return out;
  },
  write(key, json) {
    try {
      if (json === null) localStorage.removeItem(key);
      else localStorage.setItem(key, json);
      return true;
    } catch {
      return false; // quota exceeded / storage unavailable: stays pending
    }
  },
};

let backend: DraftBackend | null = null;
/** JSON last written or loaded, per key. */
let written = new Map<string, string>();
/** JSON that should be on disk, per key; null means "nothing". */
let desired = new Map<string, string | null>();
/** Current text of every draft touched this run, both scopes. */
let texts = new Map<string, string>();
let sessionKeys = new Set<string>();
let hooks: Array<() => unknown> = [];
let isSecret: (text: string) => unknown = looksSecret;

/** Replace all module state; the first use without it loads localStorage.
 *  `secret` is the check run at write time (tests pass a counting one). */
export function initDrafts(b: DraftBackend, secret: (text: string) => unknown = looksSecret): void {
  backend = b;
  isSecret = secret;
  written = b.load();
  desired = new Map();
  texts = new Map();
  sessionKeys = new Set();
  hooks = [];
}

function ensure(): DraftBackend {
  if (!backend) initDrafts(localBackend);
  return backend!;
}

/** Write through the backend and record the key as written only when that
 *  worked. Stays synchronous when the backend is. */
function write(key: string, json: string | null): boolean | Promise<boolean> {
  const b = ensure();
  const done = (r: unknown): boolean => {
    if (r === false) return false;
    if (json === null) written.delete(key);
    else written.set(key, json);
    return true;
  };
  let r: unknown;
  try {
    r = b.write(key, json);
  } catch {
    return false;
  }
  if (r instanceof Promise) return r.then(done, () => false);
  return done(r);
}

/** What should be on disk for this key, with the secret check run now. */
function target(key: string): string | null {
  const text = texts.get(key);
  if (text !== undefined && !sessionKeys.has(key) && isSecret(text)) return null;
  return desired.get(key) ?? null;
}

/** The value to write for this key, or undefined when disk already has it. */
function due(key: string): string | null | undefined {
  if (!desired.has(key) || sessionKeys.has(key)) return undefined;
  const v = target(key);
  return v === (written.get(key) ?? null) ? undefined : v;
}

/** The draft's text: this run's value, then the stored one, then "". */
export function readDraft(key: string): string {
  ensure();
  const t = texts.get(key);
  if (t !== undefined) return t;
  const v = readStored<unknown>(key, "");
  return typeof v === "string" ? v : "";
}

/** Remember what the field holds. Memory only, never a write. */
export function keepDraft(key: string, text: string, scope: DraftScope = "disk"): void {
  ensure();
  texts.set(key, text);
  if (scope === "session") {
    sessionKeys.add(key);
    return;
  }
  desired.set(key, text === "" ? null : JSON.stringify(text));
}

/** Write this key if it changed since the last write. */
export async function saveDraft(key: string): Promise<void> {
  ensure();
  const v = due(key);
  if (v !== undefined) await write(key, v);
}

/** Forget a draft now, in memory and on disk (send, tab removed, chat deleted). */
export function dropDraft(key: string): void {
  ensure();
  texts.delete(key);
  sessionKeys.delete(key);
  if (!written.has(key)) {
    desired.delete(key);
    return;
  }
  // Kept as desired-null, so a delete that fails is retried at the next flush.
  desired.set(key, null);
  void write(key, null);
}

export function dropDrafts(prefix: string): void {
  ensure();
  const keys = new Set<string>();
  for (const m of [texts, desired, written]) for (const k of m.keys()) if (k.startsWith(prefix)) keys.add(k);
  for (const k of keys) dropDraft(k);
}

/** Stage any JSON value for the next flush; null removes it. */
export function stage(key: string, value: unknown): void {
  ensure();
  desired.set(key, value === null || value === undefined ? null : JSON.stringify(value));
}

/** A stored (or staged) JSON value, parsed. */
export function readStored<T>(key: string, fallback: T): T {
  ensure();
  const json = desired.has(key) ? desired.get(key) : written.get(key);
  if (json === null || json === undefined) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

/** Run before every flush, to stage values that are cheaper to read at that
 *  moment. A hook that returns a promise (a save of its own) is waited for. */
export function onBeforeFlush(fn: () => unknown): () => void {
  ensure();
  hooks.push(fn);
  return () => {
    hooks = hooks.filter((h) => h !== fn);
  };
}

/** Run the hooks, then write every changed key. Resolves with how many writes worked. */
export async function flushAll(): Promise<number> {
  ensure();
  const own: Promise<unknown>[] = [];
  for (const h of hooks) {
    try {
      const r = h();
      if (r instanceof Promise) own.push(r.catch(() => undefined));
    } catch {
      /* one bad hook must not stop the save */
    }
  }
  const writes: Array<boolean | Promise<boolean>> = [];
  for (const key of desired.keys()) {
    const v = due(key);
    if (v !== undefined) writes.push(write(key, v));
  }
  const [done] = await Promise.all([Promise.all(writes), Promise.all(own)]);
  return done.filter(Boolean).length;
}

/** True when `sent` is what the box held, alone or followed by attachments,
 *  so a send from elsewhere (a dispatch, the phone, /compact) leaves the box alone. */
export function sentFromBox(box: string, sent: string): boolean {
  const b = box.trim();
  const s = sent.trim();
  if (!b) return false;
  return s === b || s.startsWith(b + " ");
}
