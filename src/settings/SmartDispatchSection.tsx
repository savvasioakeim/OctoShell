// Settings → Smart dispatch. Simple on top (on/off, how to weigh quality
// against usage, moving on a limit); the model guide and the usage cap sit
// under Advanced, because most people never need to touch them.

import { useState } from "react";
import { AiClient } from "../ai/AiClient";
import {
  BUILTIN_GUIDE,
  GUIDE_PROVIDERS,
  connectedProviders,
  guideDate,
  guideText,
  parseGuideReply,
  researchPrompt,
  staleReasons,
} from "../ai/modelGuide";
import { settingsStore, useSettings, type DispatchPreference } from "./settingsStore";
import { Field, Section, Select, ToggleRow } from "./SettingsPage";

const PREFERENCES: { value: DispatchPreference; label: string }[] = [
  { value: "cheapest", label: "Cheapest that does the job" },
  { value: "balanced", label: "Balanced (the guide's pick)" },
  { value: "best", label: "Best quality" },
];

type Research =
  | { state: "idle" }
  | { state: "running" }
  | { state: "done"; guide: string }
  | { state: "error"; message: string };

export function SmartDispatchSection() {
  const settings = useSettings();
  const d = settings.dispatchTiers;
  const [research, setResearch] = useState<Research>({ state: "idle" });
  const text = guideText(settings);
  const date = guideDate(text);
  const stale = staleReasons(settings);
  const providers = connectedProviders(settings).map((p) => GUIDE_PROVIDERS[p].label).join(" and ");
  const orchestratorAccount =
    settings.profiles.find((p) => p.id === settings.orchestrator.profileId)?.name ?? "the orchestrator's default account";

  const runResearch = async () => {
    setResearch({ state: "running" });
    const s = settingsStore.getSnapshot();
    const today = new Date().toISOString().slice(0, 10);
    try {
      const reply = await new AiClient().chat([{ role: "user", content: researchPrompt(s, today) }], undefined, {
        provider: s.orchestrator.provider,
        model: s.orchestrator.model,
        configDir: s.profiles.find((p) => p.id === s.orchestrator.profileId)?.configDir ?? null,
        web: true,
      });
      const guide = parseGuideReply(reply);
      setResearch(guide ? { state: "done", guide } : { state: "error", message: "The reply had no guide in it. Try again, or edit the guide by hand." });
    } catch (e) {
      setResearch({ state: "error", message: String(e) });
    }
  };

  return (
    <Section
      title="Smart dispatch"
      desc="The orchestrator picks the provider, account, model and effort for each new agent, from the model guide and how much each account has left. An agent that's already working keeps what it has. The orchestrator's own account is always yours to choose."
    >
      <div className="space-y-3">
        <ToggleRow
          label="Orchestrator picks who does each new task"
          desc="Each dispatch card shows the pick. OctoShell only uses accounts marked 'Auto may use' that have room, and fixes a pick that doesn't fit."
          checked={d.enabled}
          onChange={(v) => settingsStore.setDispatchTiers({ enabled: v })}
        />
        {d.enabled && (
          <>
            <Field label="Prefer">
              <Select
                value={d.preference}
                onChange={(v) => settingsStore.setDispatchTiers({ preference: v as DispatchPreference })}
                options={PREFERENCES}
              />
            </Field>
            <ToggleRow
              label="Move a task to another account when one runs out"
              desc="When an agent hits its usage limit, it carries on in a fresh session on another allowed account with room, with a hand-off note. Off, or no account has room: it waits for the reset."
              checked={d.moveOnLimit}
              onChange={(v) => settingsStore.setDispatchTiers({ moveOnLimit: v })}
            />
            {stale.length > 0 && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/[0.07] px-3 py-2 text-xs leading-relaxed text-amber-200">
                The model guide may be out of date: {stale.join("; ")}.{" "}
                <button onClick={() => void runResearch()} disabled={research.state === "running"} className="underline hover:text-amber-100">
                  Research an update
                </button>
              </div>
            )}
            <details className="rounded-lg border border-edge px-3 py-2">
              <summary className="cursor-pointer text-sm text-gray-200">Advanced: usage cap and model guide</summary>
              <div className="mt-3 space-y-3">
                <Field label="Don't pick an account past (percent of its 5-hour or weekly limit)">
                  <input
                    type="number"
                    min={10}
                    max={100}
                    step={5}
                    value={d.maxUsedPercent}
                    onChange={(e) => settingsStore.setDispatchTiers({ maxUsedPercent: Math.min(100, Math.max(10, Number(e.target.value) || 85)) })}
                    className="w-24 rounded-sm border border-edge bg-well px-2 py-1.5 text-sm text-gray-100 outline-hidden focus:border-accent"
                  />
                </Field>
                <div>
                  <div className="mb-1 flex items-center gap-2 text-[11px] uppercase tracking-wider text-muted">
                    <span>Model guide</span>
                    <span className="normal-case tracking-normal text-muted/80">
                      {date ? `researched ${date.toISOString().slice(0, 10)}` : "no date"} · {d.guide ? "your version" : "built in"}
                    </span>
                  </div>
                  <textarea
                    value={text}
                    onChange={(e) => settingsStore.setDispatchTiers({ guide: e.target.value })}
                    spellCheck={false}
                    className="min-h-[220px] w-full resize-y rounded-sm border border-edge bg-well px-2 py-1.5 font-mono text-xs leading-relaxed text-gray-100 outline-hidden focus:border-accent"
                  />
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void runResearch()}
                      disabled={research.state === "running"}
                      title={`Researches ${providers} only, with ${orchestratorAccount}. Takes a few minutes and uses that account's allowance.`}
                      className="rounded-sm border border-edge px-3 py-1 text-xs text-gray-200 hover:bg-edge disabled:opacity-50"
                    >
                      {research.state === "running" ? "Researching…" : `Research an update (${providers})`}
                    </button>
                    {d.guide && (
                      <button
                        onClick={() => settingsStore.setDispatchTiers({ guide: null })}
                        className="rounded-sm border border-edge px-3 py-1 text-xs text-muted hover:bg-edge hover:text-gray-200"
                      >
                        Reset to built-in
                      </button>
                    )}
                    <span className="text-[11px] text-muted">Only the sections for providers you use reach the orchestrator.</span>
                  </div>
                  {research.state === "error" && <p className="mt-2 text-xs text-red-300">{research.message}</p>}
                  {research.state === "done" && (
                    <div className="mt-3 rounded-lg border border-accent/40 bg-accent/[0.05] p-2">
                      <div className="mb-1.5 text-xs text-gray-200">The research came back. Use it?</div>
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-[11px] leading-relaxed text-gray-300">{research.guide}</pre>
                      <div className="mt-2 flex gap-2">
                        <button
                          onClick={() => {
                            settingsStore.setDispatchTiers({ guide: research.guide === BUILTIN_GUIDE ? null : research.guide });
                            setResearch({ state: "idle" });
                          }}
                          className="rounded-sm bg-accentfill px-3 py-1 text-xs font-medium text-onaccent"
                        >
                          Use this guide
                        </button>
                        <button onClick={() => setResearch({ state: "idle" })} className="rounded-sm border border-edge px-3 py-1 text-xs text-muted hover:bg-edge">
                          Discard
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </details>
          </>
        )}
      </div>
    </Section>
  );
}
