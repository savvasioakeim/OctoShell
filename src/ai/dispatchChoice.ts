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
import { describeUsage, hasRoom, pickAccount, rankProfiles, soonestRoom } from "./accountRank";
import { usageStore } from "./usageStore";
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

const usageOf = (p: Profile) => usageStore.get(p.id)?.usage;
const nowSec = () => Date.now() / 1000;

/** Accounts automatic dispatch may use for a provider, best first (see
 *  accountRank.ts). Unknown usage sorts last, never excluded. */
export function rankAccounts(s: SettingsState, kind: AccountKind, except: readonly (string | null)[] = []): Profile[] {
  const list = s.profiles.filter((p) => accountKind(p) === kind);
  return rankProfiles(list, usageOf, { cap: s.dispatchTiers.maxUsedPercent, except, nowSec: nowSec() });
}

/** When an account of this provider next has room, or null if no reading says. */
export function nextRoomAt(s: SettingsState, kind: AccountKind): number | null {
  const list = s.profiles.filter((p) => accountKind(p) === kind);
  return soonestRoom(list, usageOf, s.dispatchTiers.maxUsedPercent, nowSec());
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
    // The asked-for account if it passes, else the best one. None left: keep what
    // the tab had.
    configDir = pickAccount(rankAccounts(s, kind), ask.account)?.configDir ?? configDir;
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

/** The accounts block for the orchestrator: each account it may pick, best
 *  first, with how full it is and when that resets. Accounts turned off for
 *  automatic use are left out; full ones stay listed, marked, after the rest. */
export function accountsForPrompt(s: SettingsState): string {
  const cap = s.dispatchTiers.maxUsedPercent;
  const now = nowSec();
  const lines: string[] = [];
  for (const kind of connectedProviders(s)) {
    if (kind === "gemini") {
      lines.push("- gemini: its own login (no usage readings)");
      continue;
    }
    const list = s.profiles.filter((p) => accountKind(p) === kind && p.autoAllowed !== false);
    if (!list.length) lines.push(`- ${kind}: the default login (no usage readings)`);
    const ranked = rankAccounts(s, kind);
    for (const p of [...ranked, ...list.filter((x) => !ranked.includes(x))]) {
      const u = usageOf(p);
      const full = hasRoom(p, u, cap, now) ? "" : " (full or over its cap: don't pick)";
      lines.push(`- ${kind} · "${p.name}": ${describeUsage(u, now)}${full}`);
    }
  }
  return lines.join("\n");
}
