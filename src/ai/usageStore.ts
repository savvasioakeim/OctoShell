// How much of each account's allowance is left, shared by everything that asks.
//
// The Usage pane used to hold these numbers in its own state, which left Smart
// dispatch nothing to read: it could not tell a fresh account from one at 97%.
// One store now polls for both. It stays gentle for the same reasons the pane
// was: Claude's endpoint answers 429 when hammered, and each Codex read starts a
// short-lived `codex app-server`.

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { accountKind, settingsStore, type Profile } from "../settings/settingsStore";

export interface UsageWindow {
  usedPercent: number;
  resetsAt: number | null;
}
export interface Usage {
  session: UsageWindow | null;
  week: UsageWindow | null;
  observedAt: number | null;
  error: string | null;
  plan: string | null;
  freeResets: number | null;
}
interface Entry {
  usage: Usage;
  /** When we asked (ms), so a reading can be judged too old to dispatch on. */
  fetchedAt: number;
}

function fetchUsage(p: Profile): Promise<Usage> {
  return accountKind(p) === "codex"
    ? invoke<Usage>("codex_usage", { codexHome: p.configDir || null })
    : invoke<Usage>("claude_usage", { configDir: p.configDir || null });
}

class UsageStore {
  private entries: Record<string, Entry> = {};
  private inflight = new Map<string, Promise<void>>();
  private listeners = new Set<() => void>();

  getSnapshot = (): Record<string, Entry> => this.entries;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get(profileId: string): Entry | undefined {
    return this.entries[profileId];
  }

  /** Read one account now (one request per account at a time). */
  refresh(p: Profile): Promise<void> {
    const running = this.inflight.get(p.id);
    if (running) return running;
    const job = fetchUsage(p)
      .catch((e): Usage => ({ session: null, week: null, observedAt: null, error: String(e), plan: null, freeResets: null }))
      .then((usage) => {
        this.entries = { ...this.entries, [p.id]: { usage, fetchedAt: Date.now() } };
        this.listeners.forEach((l) => l());
      })
      .finally(() => this.inflight.delete(p.id));
    this.inflight.set(p.id, job);
    return job;
  }

  /** Re-read every account whose reading is older than `maxAgeMs`. */
  async ensureFresh(maxAgeMs: number): Promise<void> {
    const now = Date.now();
    const stale = settingsStore
      .getSnapshot()
      .profiles.filter((p) => now - (this.entries[p.id]?.fetchedAt ?? 0) > maxAgeMs);
    await Promise.all(stale.map((p) => this.refresh(p)));
  }
}

export const usageStore = new UsageStore();

export function useUsage(): Record<string, Entry> {
  return useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot);
}

/** The fuller of an account's two windows, in percent (null = unknown). */
export function usedPercent(u: Usage | undefined): number | null {
  if (!u || u.error) return null;
  const ws = [u.session, u.week].filter((w): w is UsageWindow => !!w);
  return ws.length ? Math.max(...ws.map((w) => w.usedPercent)) : null;
}

// Background refresh while Smart dispatch is on, so the orchestrator plans with
// numbers that are minutes old, not hours. Only with the window focused, like
// the pane: an unattended app has no one to plan for.
const BACKGROUND_MS = 10 * 60_000;
setInterval(() => {
  if (!settingsStore.getSnapshot().dispatchTiers.enabled || !document.hasFocus()) return;
  void usageStore.ensureFresh(BACKGROUND_MS - 30_000);
}, BACKGROUND_MS);
