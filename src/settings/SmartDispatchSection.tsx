// Settings → Smart dispatch. Simple on top (on/off, how to weigh quality
// against usage, moving on a limit); the model guide and the usage cap sit
// under Advanced, because most people never need to touch them.

import { useState } from "react";
import { accountSize } from "../ai/accountRank";
import { usageStore, useUsage } from "../ai/usageStore";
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
import { accountKind, settingsStore, useSettings, type DispatchPreference } from "./settingsStore";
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

const INPUT = "w-full rounded-sm border border-edge bg-well px-2 py-1.5 text-sm tabular-nums text-gray-100 outline-hidden placeholder:text-muted focus:border-accent";

/** A number that is saved when you leave the field or press Enter, never while
 *  typing. Empty means unset. Out-of-range input snaps to the nearest allowed value. */
function NumberInput({
  value,
  onCommit,
  min,
  max,
  placeholder,
  label,
}: {
  value: number | null | undefined;
  onCommit: (v: number | null) => void;
  min: number;
  max: number;
  placeholder?: string;
  label: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Number(draft);
    onCommit(draft.trim() === "" || !Number.isFinite(n) ? null : Math.min(max, Math.max(min, n)));
    setDraft(null);
  };
  return (
    <input
      type="number"
      min={min}
      max={max}
      step="any"
      aria-label={label}
      placeholder={placeholder}
      value={draft ?? value ?? ""}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
      className={INPUT}
    />
  );
}

/** The per-account numbers ranking uses. The size starts from the plan the vendor
 *  reports (shown as the placeholder) and can be overridden when plans change. */
function AccountTuning() {
  const settings = useSettings();
  const usage = useUsage();
  const accounts = settings.profiles.filter((p) => p.autoAllowed !== false);
  if (!accounts.length) return <p className="text-xs text-muted">No account is marked "Auto may use" in Profiles & AI.</p>;
  const grid = "grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem_4.5rem] items-center gap-2";
  return (
    <div>
      <div className={`${grid} mb-1 text-xs text-muted`}>
        <span>Account</span>
        <span>Size</span>
        <span>Weight</span>
        <span>Cap %</span>
      </div>
      <div className="space-y-1.5">
        {accounts.map((p) => {
          const u = usage[p.id]?.usage;
          return (
            <div key={p.id} className={grid}>
              <div className="min-w-0">
                <div className="truncate text-sm text-gray-200" title={p.name}>{p.name}</div>
                <div className="truncate text-xs capitalize text-muted">
                  {accountKind(p)}, {u?.plan ?? "plan not reported"}
                </div>
              </div>
              <NumberInput
                label={`Size of ${p.name}`}
                value={p.size}
                placeholder={String(accountSize({ ...p, size: null }, u))}
                min={0.01}
                max={1000}
                onCommit={(v) => settingsStore.setProfile(p.id, { size: v })}
              />
              <NumberInput
                label={`Weight of ${p.name}`}
                value={p.weight}
                placeholder="0"
                min={-5}
                max={5}
                onCommit={(v) => settingsStore.setProfile(p.id, { weight: v })}
              />
              <NumberInput
                label={`Cap of ${p.name}`}
                value={p.maxUsedPercent}
                placeholder={settings.dispatchTiers.maxUsedPercent === null ? "none" : String(settings.dispatchTiers.maxUsedPercent)}
                min={1}
                max={100}
                onCommit={(v) => settingsStore.setProfile(p.id, { maxUsedPercent: v })}
              />
            </div>
          );
        })}
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted">
        The best account is the one with the most left per hour to its weekly reset, times its size. Size counts within one provider. Weight: each +1 halves an account's score so it's spared, each -1 doubles it so it's drained first.
      </p>
    </div>
  );
}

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
      desc="The orchestrator picks the provider, account, model and effort for each new agent, from the model guide and how much each account has left. An agent that's already working keeps what it has. The orchestrator's own account stays yours to choose unless you let it move itself."
    >
      <div className="space-y-3">
        <ToggleRow
          label="Orchestrator picks who does each new task"
          desc="Each dispatch card shows the pick. OctoShell only uses accounts marked 'Auto may use' that have room, spends what expires soonest first, and fixes a pick that doesn't fit."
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
              desc="When an agent hits its usage limit, or stops and its account reads full, it carries on in a fresh session on another allowed account, with a hand-off note. If every account is full it waits for the first reset. Off: it waits for its own reset."
              checked={d.moveOnLimit}
              onChange={(v) => settingsStore.setDispatchTiers({ moveOnLimit: v })}
            />
            <ToggleRow
              label="Orchestrator moves itself when its account runs out"
              desc="Only in auto mode, where nobody is there to switch it. It goes to the best allowed account and carries on with a hand-off. This changes the orchestrator's account in Settings."
              checked={d.moveSelfOnLimit}
              onChange={(v) => settingsStore.setDispatchTiers({ moveSelfOnLimit: v })}
            />
            {stale.length > 0 && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/[0.07] px-3 py-2 text-xs leading-relaxed text-amber-200">
                The model guide may be out of date: {stale.join("; ")}.{" "}
                <button onClick={() => void runResearch()} disabled={research.state === "running"} className="underline hover:text-amber-100">
                  Research an update
                </button>
              </div>
            )}
            <details
              className="rounded-lg border border-edge px-3 py-2"
              onToggle={(e) => {
                // The plans shown here come with the usage readings.
                if (e.currentTarget.open) void usageStore.ensureFresh(5 * 60_000);
              }}
            >
              <summary className="cursor-pointer text-sm text-gray-200">Advanced: accounts, usage cap and model guide</summary>
              <div className="mt-3 space-y-3">
                <AccountTuning />
                <Field label="Don't pick an account past (percent of its 5-hour or weekly limit)">
                  <div className="w-24">
                    <NumberInput
                      label="Usage cap for every account"
                      value={d.maxUsedPercent}
                      placeholder="No cap"
                      min={1}
                      max={100}
                      onCommit={(v) => settingsStore.setDispatchTiers({ maxUsedPercent: v })}
                    />
                  </div>
                </Field>
                <div>
                  <div className="mb-1 flex items-center gap-2 text-[11px] uppercase tracking-wider text-muted">
                    <span>Model guide</span>
                    <span className="normal-case tracking-normal text-muted">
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
