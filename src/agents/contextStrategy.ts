// Context strategy (Settings → Profiles & AI): when an agent's conversation
// gets compacted. One global choice, and per account and model overrides
// under Advanced. Each value resolves in this order: the account and model's
// override ("profile"), the global choice ("global"), what the CLI's own
// settings say ("cli"), then the CLI's default ("default").
//
// The values reach the CLI as its own settings: Claude Code gets
// `autoCompactWindow`, `idleCompaction` and `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`
// in `--settings`, Codex gets `model_auto_compact_token_limit` through
// codex-acp's `CODEX_CONFIG`. Idle compaction itself is OctoShell's (see
// shell/idleCompact.ts) and Claude only: on 2026-10-14 Codex's prompt cache on
// a ChatGPT plan was still warm after 90 minutes idle, so compacting an idle
// Codex tab before the cache expires would save nothing.

import { invoke } from "@tauri-apps/api/core";
import type { AccountKind } from "../settings/settingsStore";
import type { CompactSettings } from "../shell/idleCompact";

export type ContextStrategy = "default" | "save" | "keep";

/** What an account and model sets for itself. An absent field follows the global choice. */
export interface ContextOverride {
  /** Compact at this percent of the model's context window. */
  compactPct?: number;
  idleCompaction?: boolean;
  /** Smallest context worth compacting while idle, in tokens. */
  idleMinTokens?: number;
  /** Minutes after the last request before the idle compaction. */
  idleTimerMin?: number;
}

export const STRATEGY_OPTIONS: { value: ContextStrategy; label: string }[] = [
  { value: "default", label: "Provider default" },
  { value: "save", label: "Save tokens" },
  { value: "keep", label: "Keep more context" },
];

export const STRATEGY_PRESETS: Record<ContextStrategy, ContextOverride> = {
  default: {},
  save: { compactPct: 50, idleCompaction: true, idleMinTokens: 100_000 },
  keep: { compactPct: 90, idleCompaction: false },
};

/** 0.9 of the 1 h prompt cache, Claude Code's own timing. */
export const IDLE_TIMER_DEFAULT_MIN = 54;
/** The cache is gone at 60, so the timer has to fire before that. */
export const IDLE_TIMER_MAX_MIN = 59;
export const IDLE_TIMER_MIN_MIN = 5;
/** Claude Code's default minimum for an idle compaction, and its floor. */
export const IDLE_MIN_TOKENS_DEFAULT = 200_000;
export const IDLE_MIN_TOKENS_FLOOR = 100_000;
/** The range Claude Code takes for `autoCompactWindow`. */
const CLAUDE_WINDOW_MIN = 100_000;
const CLAUDE_WINDOW_MAX = 1_000_000;

/** Context windows, from each CLI's own model list: Claude Code 2.1.296's
 *  catalog and Codex's models_cache.json (2026-10-14). Keyed by the picker's
 *  value; a full model id matches by the alias it contains, first match wins.
 *  Not the window a Claude session reports: that one shrinks to the
 *  `autoCompactWindow` OctoShell passes. */
const WINDOWS: [string, number][] = [
  ["gpt-6.1-sol", 500_000],
  ["gpt-6-sol", 272_000],
  ["gpt-6-luna", 272_000],
  ["gpt-6-astra", 272_000],
  ["haiku-4-5", 200_000],
  ["fable", 1_000_000],
  ["opus", 1_000_000],
  ["sonnet", 1_000_000],
  ["haiku", 1_000_000],
];

function known(model: string | null | undefined): [string, number] | undefined {
  if (!model) return undefined;
  return WINDOWS.find(([alias]) => model === alias) ?? WINDOWS.find(([alias]) => model.includes(alias));
}

export function modelWindow(model: string | null | undefined): number | null {
  return known(model)?.[1] ?? null;
}

/** Every model a Claude account runs by default has a 1M window; only Haiku
 *  4.5, picked by its full id, has 200k. Claude Code caps a larger
 *  `autoCompactWindow` at the model's own window. */
const CLAUDE_DEFAULT_WINDOW = 1_000_000;

/** The window to take a percentage of: the model's, else the one the CLI's
 *  settings pick for a session started without a model, else the one the
 *  last turn ran on. */
export function windowFor(kind: AccountKind, model: string | null, cliModel?: string | null, liveModel?: string | null): number | null {
  const w = modelWindow(model) ?? modelWindow(cliModel) ?? modelWindow(liveModel);
  return w ?? (kind === "claude" ? CLAUDE_DEFAULT_WINDOW : null);
}

/** The override key for an account (its config dir, "" for the home one) and
 *  model. A full id like claude-haiku-5-5 shares the picker's "haiku" row. */
export function contextKey(kind: AccountKind, configDir: string | null, model: string | null): string {
  return `${kind}|${configDir ?? ""}|${known(model)?.[0] ?? model ?? ""}`;
}

/** What the CLI's own settings say. Null = not set there. */
export interface CliContext {
  /** Claude's `autoCompactWindow`, Codex's `model_auto_compact_token_limit`. */
  compactTokens: number | null;
  /** Set by `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, which beats `--settings`. */
  compactFromEnv: boolean;
  idleCompaction: boolean | null;
  idleMinTokens: number | null;
  /** The model a session started without one runs on. */
  model: string | null;
}

export type ContextSource = "profile" | "global" | "cli" | "default";

export const SOURCE_LABEL: Record<ContextSource, string> = {
  profile: "profile",
  global: "global",
  cli: "CLI setting",
  default: "provider default",
};

export interface Valued<T> {
  value: T;
  source: ContextSource;
}

export interface EffectiveContext {
  /** The model's window, when OctoShell knows it. */
  window: number | null;
  /** Null value: the CLI picks its own point. */
  compactPct: Valued<number | null>;
  /** The same point in tokens, as the CLI gets it. */
  compactTokens: number | null;
  /** The idle fields are null for Codex, which has no idle compaction. */
  idleCompaction: Valued<boolean> | null;
  idleMinTokens: Valued<number> | null;
  idleTimerMin: Valued<number> | null;
}

/** The first of override, global choice, CLI setting and default that has a value. */
function pick<T>(own: T | undefined, global: T | undefined, cli: T | null | undefined, fallback: T): Valued<T> {
  if (own !== undefined) return { value: own, source: "profile" };
  if (global !== undefined) return { value: global, source: "global" };
  if (cli !== null && cli !== undefined) return { value: cli, source: "cli" };
  return { value: fallback, source: "default" };
}

export function resolveContext(a: {
  kind: AccountKind;
  strategy: ContextStrategy;
  override?: ContextOverride;
  cli?: CliContext | null;
  window: number | null;
}): EffectiveContext {
  const own = a.override ?? {};
  const preset = STRATEGY_PRESETS[a.strategy];
  const cli = a.cli ?? null;
  const cliPct = cli?.compactTokens && a.window ? Math.round((cli.compactTokens / a.window) * 100) : null;
  // The CLI puts its environment variable above anything OctoShell passes.
  const compactPct: Valued<number | null> = cli?.compactFromEnv
    ? { value: cliPct, source: "cli" }
    : pick<number | null>(own.compactPct, preset.compactPct, cli?.compactTokens ? cliPct : null, null);
  const claude = a.kind === "claude";
  let compactTokens: number | null = null;
  if (compactPct.source === "cli") compactTokens = cli?.compactTokens ?? null;
  else if (compactPct.value !== null && a.window) {
    compactTokens = Math.round((compactPct.value / 100) * a.window);
    // Claude Code takes 100k to 1M and nothing outside it.
    if (claude) compactTokens = Math.min(CLAUDE_WINDOW_MAX, Math.max(CLAUDE_WINDOW_MIN, compactTokens));
  }
  return {
    window: a.window,
    compactPct,
    compactTokens,
    idleCompaction: claude ? pick(own.idleCompaction, preset.idleCompaction, cli?.idleCompaction, true) : null,
    idleMinTokens: claude ? pick(own.idleMinTokens, preset.idleMinTokens, cli?.idleMinTokens, IDLE_MIN_TOKENS_DEFAULT) : null,
    idleTimerMin: claude ? pick(own.idleTimerMin, preset.idleTimerMin, null, IDLE_TIMER_DEFAULT_MIN) : null,
  };
}

/** Set in OctoShell, so it has to be passed; a CLI setting already applies. */
function ours(v: Valued<unknown> | null): boolean {
  return v?.source === "profile" || v?.source === "global";
}

/** The `--settings` keys for Claude Code, or null when there is nothing to pass. */
export function claudeContextSettings(e: EffectiveContext): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (ours(e.compactPct) && e.compactTokens !== null) out.autoCompactWindow = e.compactTokens;
  if (e.idleCompaction && ours(e.idleCompaction)) out.idleCompaction = e.idleCompaction.value;
  if (e.idleMinTokens && ours(e.idleMinTokens)) out.env = { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: String(e.idleMinTokens.value) };
  return Object.keys(out).length ? out : null;
}

/** The `CODEX_CONFIG` keys for codex-acp, or null when there is nothing to pass. */
export function codexContextConfig(e: EffectiveContext): Record<string, unknown> | null {
  if (!ours(e.compactPct) || e.compactTokens === null) return null;
  return { model_auto_compact_token_limit: e.compactTokens };
}

interface CodexCompactSettings {
  model: string | null;
  autoCompactLimit: number | null;
}

/** Read what an account's CLI settings say. Null when they can't be read. */
export async function readCliContext(kind: AccountKind, configDir: string | null, cwd?: string | null): Promise<CliContext | null> {
  try {
    if (kind === "codex") {
      const s = await invoke<CodexCompactSettings>("codex_compact_settings", { codexHome: configDir || null });
      return { compactTokens: s.autoCompactLimit, compactFromEnv: false, idleCompaction: null, idleMinTokens: null, model: s.model };
    }
    return claudeCli(await invoke<CompactSettings>("claude_compact_settings", { configDir: configDir || null, cwd: cwd ?? null }));
  } catch {
    return null;
  }
}

export function claudeCli(s: CompactSettings): CliContext {
  return {
    compactTokens: s.autoCompactWindow,
    compactFromEnv: s.windowFromEnv,
    idleCompaction: s.idleCompactionSet ? s.idleCompaction : null,
    idleMinTokens: s.minTokensSet ? s.minTokens : null,
    model: s.model,
  };
}

/** "500k", "1M": a token count the way the model pickers say it. */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  return `${Math.round(n / 1000)}k`;
}
