// Smart dispatch, the part OctoShell enforces.
//
// The orchestrator proposes a provider, account, model and effort for a new
// agent (from the model guide and the accounts' usage it was shown). This file
// checks the proposal against what is actually true before anything runs: the
// account exists, belongs to that provider, is allowed for automatic use and has
// room; the model is one that provider takes. What fails a check falls back to
// the best valid choice instead of failing the dispatch.

import { modelsFor, type AgentProvider } from "../agents/providers";
import { accountKind, type AccountKind, type Profile, type SettingsState } from "../settings/settingsStore";
import { usedPercent, usageStore } from "./usageStore";
import { connectedProviders, type GuideProvider } from "./modelGuide";

/** The CLI a guide provider runs on in OctoShell. */
export const PROVIDER_FOR: Record<GuideProvider, AgentProvider> = {
  claude: "claude",
  codex: "acp-codex",
  gemini: "gemini",
};

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export interface DispatchChoice {
  provider: AgentProvider;
  /** The account's folder; null = the provider's default login. */
  configDir: string | null;
  model: string | null;
  effort: string | null;
  /** "codex · work · gpt-6-sol · medium", for the card and the feed. */
  label: string;
}

function guideProviderOf(p: AgentProvider): GuideProvider | null {
  if (p === "claude" || p === "acp-claude") return "claude";
  if (p === "acp-codex") return "codex";
  if (p === "gemini") return "gemini";
  return null;
}

/** Accounts automatic dispatch may use for a provider, best first: allowed,
 *  under the cap, least used. Unknown usage sorts after known, never excluded:
 *  a failed read must not take an account out of rotation. */
export function rankAccounts(s: SettingsState, kind: AccountKind, exceptDir?: string | null): Profile[] {
  const cap = s.dispatchTiers.maxUsedPercent;
  return s.profiles
    .filter((p) => accountKind(p) === kind && p.autoAllowed !== false && p.configDir !== exceptDir)
    .map((p) => ({ p, used: usedPercent(usageStore.get(p.id)?.usage) }))
    .filter((x) => x.used === null || x.used < cap)
    .sort((a, b) => (a.used ?? 101) - (b.used ?? 101))
    .map((x) => x.p);
}

/** Validate what the orchestrator asked for into a choice that can run.
 *  `current` is the tab's own setup, the fallback for anything not named. */
export function resolveChoice(
  ask: { provider?: string; account?: string; model?: string; effort?: string; tier?: "cheap" | "standard" | "capable" },
  current: { provider: AgentProvider; configDir: string | null },
  s: SettingsState,
): DispatchChoice {
  const connected = connectedProviders(s);
  const askedKind = (ask.provider?.toLowerCase() ?? "") as GuideProvider;
  const kind: GuideProvider | null = connected.includes(askedKind) ? askedKind : guideProviderOf(current.provider);
  const provider = kind && kind !== guideProviderOf(current.provider) ? PROVIDER_FOR[kind] : current.provider;

  let configDir: string | null = provider === current.provider ? current.configDir : null;
  if (kind === "claude" || kind === "codex") {
    const ranked = rankAccounts(s, kind);
    const named = ask.account
      ? ranked.find((p) => p.name.toLowerCase() === ask.account!.toLowerCase() || p.id === ask.account)
      : undefined;
    const keep = ranked.find((p) => p.configDir === configDir);
    // Asked-for account if it passes, else the tab's own if it passes, else the
    // one with the most room. None left: keep what the tab had.
    configDir = (named ?? keep ?? ranked[0])?.configDir ?? configDir;
  }

  const models = modelsFor(provider).map((m) => m.value).filter((v): v is string => !!v);
  // A tier with no model is the first version's reply shape; its ladder is Claude's.
  const wanted = ask.model ?? (ask.tier && kind === "claude" ? s.dispatchTiers.ladder[ask.tier] : null);
  const model = wanted && models.includes(wanted) ? wanted : null;
  const effort = ask.effort && EFFORTS.has(ask.effort) ? ask.effort : null;

  const account = s.profiles.find((p) => p.configDir === configDir)?.name ?? "default account";
  const label = [kind ?? provider, account, model ?? "default model", effort].filter(Boolean).join(" · ");
  return { provider, configDir, model, effort, label };
}

/** The accounts block for the orchestrator: each account it may pick, with
 *  how full it is. Accounts turned off for automatic use are left out. */
export function accountsForPrompt(s: SettingsState): string {
  const cap = s.dispatchTiers.maxUsedPercent;
  const lines: string[] = [];
  for (const kind of connectedProviders(s)) {
    if (kind === "gemini") {
      lines.push("- gemini: its own login (no usage readings)");
      continue;
    }
    const list = s.profiles.filter((p) => accountKind(p) === kind && p.autoAllowed !== false);
    if (!list.length) lines.push(`- ${kind}: the default login (no usage readings)`);
    for (const p of list) {
      const u = usageStore.get(p.id)?.usage;
      const w = (x: { usedPercent: number } | null | undefined, n: string) => (x ? `${n} ${Math.round(x.usedPercent)}%` : "");
      const reading = u && !u.error ? [w(u.session, "5h"), w(u.week, "week")].filter(Boolean).join(", ") : "usage unknown";
      const full = (usedPercent(u) ?? 0) >= cap ? ` (over the ${cap}% cap: don't pick)` : "";
      lines.push(`- ${kind} · "${p.name}": ${reading}${full}`);
    }
  }
  return lines.join("\n");
}
