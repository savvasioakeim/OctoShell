// The model guide: what Smart dispatch knows about each model it may pick.
//
// Plain text on purpose. The orchestrator reads it as-is, you can edit it in
// Settings without a form per field, and a research run can hand back a new
// one in the same shape. It is dated (`researched: YYYY-MM-DD`), because model
// line-ups change every few weeks and a confident guide about retired models
// is worse than none. One `## <Provider>` section per provider, so only the
// providers you actually have accounts for reach the orchestrator, and only
// those get researched.

import { CLAUDE_MODELS, CODEX_MODELS, GEMINI_MODELS, type ModelOption } from "../agents/providers";
import { accountKind, accountKindFor, type SettingsState } from "../settings/settingsStore";

export type GuideProvider = "claude" | "codex" | "gemini";

export const GUIDE_PROVIDERS: Record<GuideProvider, { label: string; heading: string; models: ModelOption[] }> = {
  claude: { label: "Claude", heading: "## Claude", models: CLAUDE_MODELS },
  codex: { label: "Codex", heading: "## Codex", models: CODEX_MODELS },
  gemini: { label: "Gemini", heading: "## Gemini", models: GEMINI_MODELS },
};

/** After this many days the guide is flagged for a re-research. */
export const STALE_DAYS = 45;

// The Claude aliases, contexts, efforts and prices were checked on 2026-10-27
// against Claude Code 2.1.311's model catalog (`aliases.<alias>.default` for a
// Claude account). Recheck them there when a new model ships.
export const BUILTIN_GUIDE = `researched: 2026-09-27
Cost below is relative API price; neither vendor publishes how much each model draws from a subscription, so treat it as the proxy. Effort: pick it when the agent starts; changing it inside a conversation can reset the cache.

## Claude
Models (pass as model): fable = Fable 5.1, opus = Opus 5.5, sonnet = Sonnet 5.5, haiku = Haiku 5.5. Efforts: low, medium, high, xhigh, max (every model takes all five).
- opus: the workhorse. 1M context, cost 1x. At low it solves more coding tasks than sonnet at its default, for less per solved task. Can stop mid-task with a progress report; a nudge to continue fixes it.
- fable: strongest, cost 2.5x. Only when opus at xhigh falls short. Not covered by Pro plan limits (paid credits only); on Max capped at half the weekly limit.
- sonnet: cost 0.5x, 1M context, fast. Good for many parallel workers; per solved task opus low is usually cheaper (measured on Sonnet 5, unverified on 5.5).
- haiku: cost 0.025x (0.125x past 100K prompt tokens), 1M context, fastest. Short lookups with checkable answers; how it does on long coding tasks is unverified.
Task → choice: lookup: haiku, or opus low · mechanical edit: opus low · multi-file feature: opus medium · hard debugging: opus high, then xhigh · architecture/planning: opus high (fable high only if that falls short) · code review: opus medium (high for security) · UI/frontend: opus medium, and name the styles to avoid · long autonomous work (30+ min): opus xhigh · many parallel workers: sonnet medium or opus low.

## Codex
Models (pass as model): gpt-6-sol, gpt-6-luna, gpt-6-astra. Efforts: low, medium, high, xhigh, max.
- gpt-6-sol: the workhorse for real coding and agent work, cost 1x, about 10x the headroom of astra on Plus.
- gpt-6-luna: cheapest (about 1/20 of sol) with by far the most headroom. Lookups, mechanical edits, mapping a codebase.
- gpt-6-astra: most capable, cost 5x, very little headroom. Asks clarifying questions readily, so it stalls unattended runs: only with a person watching.
Task → choice: lookup: luna low · mechanical edit: luna high · multi-file feature: sol medium · hard debugging: sol high, then xhigh · architecture/planning: sol xhigh · code review: sol medium · UI/frontend: sol high · long autonomous work: sol high · codebase mapping: luna high.
`;

/** The guide in force: yours if you edited or re-researched it, else the built-in. */
export function guideText(s: SettingsState): string {
  return s.dispatchTiers.guide?.trim() ? s.dispatchTiers.guide : BUILTIN_GUIDE;
}

/** The `researched:` date, or null when the text has none. */
export function guideDate(text: string): Date | null {
  const m = /researched:\s*(\d{4}-\d{2}-\d{2})/i.exec(text);
  const d = m ? new Date(`${m[1]}T00:00:00`) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/** The providers you can dispatch to: every account kind you added, plus the
 *  agents' default provider (Gemini has no accounts, so that is how it counts). */
export function connectedProviders(s: SettingsState): GuideProvider[] {
  const set = new Set<GuideProvider>(s.profiles.map(accountKind));
  const def = accountKindFor(s.agent.provider);
  if (def) set.add(def);
  if (s.agent.provider === "gemini") set.add("gemini");
  if (set.size === 0) set.add("claude");
  return (Object.keys(GUIDE_PROVIDERS) as GuideProvider[]).filter((p) => set.has(p));
}

/** One provider's section of the guide ("" when it has none). */
function section(text: string, p: GuideProvider): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === GUIDE_PROVIDERS[p].heading.toLowerCase());
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (lines[i].startsWith("## ")) { end = i; break; }
  return lines.slice(start, end).join("\n").trim();
}

/** The part of the guide the orchestrator gets: the preamble and only the
 *  sections for providers you can actually dispatch to. */
export function guideForPrompt(s: SettingsState): string {
  const text = guideText(s);
  const firstSection = text.search(/^## /m);
  const preamble = (firstSection < 0 ? text : text.slice(0, firstSection)).trim();
  const parts = connectedProviders(s).map((p) => section(text, p)).filter(Boolean);
  return [preamble, ...parts].join("\n\n");
}

/** Why the guide looks out of date, or [] when it doesn't. */
export function staleReasons(s: SettingsState, now = new Date()): string[] {
  const text = guideText(s);
  const out: string[] = [];
  const d = guideDate(text);
  if (!d) out.push("it has no researched: date");
  else {
    const days = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
    if (days > STALE_DAYS) out.push(`it was researched ${days} days ago`);
  }
  for (const p of connectedProviders(s)) {
    const sec = section(text, p);
    if (!sec) {
      out.push(`it has nothing on ${GUIDE_PROVIDERS[p].label}`);
      continue;
    }
    const missing = GUIDE_PROVIDERS[p].models
      .map((m) => m.value)
      .filter((v): v is string => !!v && !sec.includes(v));
    if (missing.length) out.push(`${GUIDE_PROVIDERS[p].label} models in the pickers aren't in it: ${missing.join(", ")}`);
  }
  return out;
}

/** The brief for a research run: only the providers you use, the current guide
 *  as the starting point, and how to check facts so the result is worth trusting. */
export function researchPrompt(s: SettingsState, today: string): string {
  const providers = connectedProviders(s).map((p) => GUIDE_PROVIDERS[p].label);
  return `Update OctoShell's model guide. Research ONLY these providers: ${providers.join(", ")}. Skip every other provider entirely.

The guide is what OctoShell's orchestrator reads to choose a model and effort per coding task it hands to a CLI agent (Claude Code, Codex CLI or Gemini CLI). It weighs quality first, then speed and how much of a subscription's usage limit the model uses.

How to research:
1. Primary sources first: the vendor's model overview and "choosing a model" pages, its CLI docs (exact model strings the CLI accepts, which effort levels each model takes, the default), pricing and plan-limit pages, and each new model's announcement. Independent benchmarks (SWE-bench, Terminal-Bench, Arena, Artificial Analysis) only as a second opinion, and only when they ran the models in the same harness.
2. For every model check: the exact string to pass to the CLI, effort levels, context size, relative price, whether a plan excludes or caps it, and any retirement date.
3. Drop retired models and models the CLI no longer accepts. Add new ones.
4. When sources disagree or you can't confirm something, leave it out or say "unverified" in a few words. Never guess a model name.
5. Keep it short: the orchestrator reads all of it on every new conversation.

Return the complete new guide inside one fenced block that starts with \`\`\`octo-model-guide and nothing else of importance outside it. Keep this exact shape: first line "researched: ${today}", a short preamble, then one "## <Provider>" section per provider with a "Models (pass as model): ..." line, one line per model (strengths, weaknesses, relative cost), and a "Task → choice:" line covering lookup, mechanical edit, multi-file feature, hard debugging, architecture/planning, code review, UI/frontend and long autonomous work.

The current guide:
${guideForPrompt(s)}`;
}

/** The guide out of a research reply, or null when the reply has none. */
export function parseGuideReply(reply: string): string | null {
  const m = /```octo-model-guide\s*\n([\s\S]*?)```/.exec(reply);
  const text = m?.[1]?.trim();
  return text && guideDate(text) ? `${text}\n` : null;
}
