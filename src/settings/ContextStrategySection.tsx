// Settings → Context strategy. One choice on top for every agent; under
// Advanced, one row per account and model whose fields override it. Every
// field shows the value in use and where it comes from (see
// agents/contextStrategy.ts for the order).

import { useEffect, useState } from "react";
import { modelsFor } from "../agents/providers";
import {
  IDLE_MIN_TOKENS_FLOOR,
  IDLE_TIMER_MAX_MIN,
  IDLE_TIMER_MIN_MIN,
  SOURCE_LABEL,
  STRATEGY_OPTIONS,
  contextKey,
  fmtTokens,
  readCliContext,
  resolveContext,
  type CliContext,
  type ContextOverride,
  type ContextStrategy,
  type EffectiveContext,
  type Valued,
  windowFor,
} from "../agents/contextStrategy";
import { accountKind, settingsStore, useSettings, type AccountKind } from "./settingsStore";
import { Field, Section, Select } from "./SettingsPage";

const STRATEGY_HINT =
  "Provider default leaves compaction to each CLI. Save tokens compacts at half the model's context window and compacts an idle Claude tab before its prompt cache expires. Keep more context compacts at 90% and never while idle.";

const STRATEGY_DESC: Record<ContextStrategy, string> = {
  default:
    "Each CLI decides. Claude Code compacts near the end of its own window and compacts an idle tab holding 200k or more just before the prompt cache expires. Codex compacts at its own limit.",
  save: "Compacts at 50% of the model's context window. An idle Claude tab holding 100k or more is compacted just before its prompt cache expires.",
  keep: "Compacts at 90% of the model's context window. Idle tabs are never compacted.",
};

const HINT = {
  compact:
    "Compact the conversation when it reaches this percent of the model's context window. Claude Code takes 100k to 1M tokens and keeps room for the summary, so it compacts a little before this point.",
  idle: "Compact a Claude tab that sits idle just before its 1 hour prompt cache expires. The next prompt then sends the short summary instead of the whole conversation again.",
  idleMin: "Only compact while idle when the context holds at least this many thousand tokens. Claude Code never goes below 100k.",
  idleTimer: `Minutes after the last request before the idle compaction. The cache expires at 60, so ${IDLE_TIMER_MAX_MIN} is the latest. The default is 54.`,
  codexIdle:
    "Codex keeps its prompt cache for more than 90 minutes on a ChatGPT plan (measured on 2026-10-14), so compacting an idle Codex tab saves nothing. Codex compacts at the Compact at point, or at its own limit.",
};

interface Account {
  kind: AccountKind;
  name: string;
  /** "" for the home folder (no CLAUDE_CONFIG_DIR or CODEX_HOME). */
  configDir: string;
}

export function ContextStrategySection() {
  const settings = useSettings();
  const accounts: Account[] = (["claude", "codex"] as const).flatMap((kind) => [
    { kind, name: kind === "codex" ? "Default (~/.codex)" : "Default (~/.claude)", configDir: "" },
    ...settings.profiles.filter((p) => accountKind(p) === kind).map((p) => ({ kind, name: p.name, configDir: p.configDir })),
  ]);
  // What each account's own CLI settings say, read when the section opens.
  const [cli, setCli] = useState<Record<string, CliContext | null>>({});
  const accountIds = accounts.map((a) => `${a.kind}|${a.configDir}`).join("\n");
  useEffect(() => {
    let live = true;
    for (const id of accountIds.split("\n")) {
      const [kind, configDir] = id.split("|") as [AccountKind, string];
      void readCliContext(kind, configDir).then((c) => live && setCli((m) => ({ ...m, [id]: c })));
    }
    return () => {
      live = false;
    };
  }, [accountIds]);

  return (
    <Section
      title="Context strategy"
      desc="When agents compact their conversation into a summary. Compacting earlier sends fewer tokens with every turn; compacting later keeps more of the conversation word for word. Applies to Claude and Codex agents."
    >
      <div className="space-y-3">
        <Field label="Context strategy" hint={STRATEGY_HINT}>
          <Select
            value={settings.contextStrategy}
            onChange={(v) => settingsStore.setContextStrategy(v as ContextStrategy)}
            options={STRATEGY_OPTIONS}
            title={STRATEGY_HINT}
          />
        </Field>
        <p className="text-xs leading-relaxed text-muted">{STRATEGY_DESC[settings.contextStrategy]}</p>
        <details className="rounded-lg border border-edge px-3 py-2">
          <summary className="cursor-pointer text-sm text-gray-200">Advanced: each account and model</summary>
          <p className="mt-2 text-xs leading-relaxed text-muted">
            An empty field follows the choice above. Under each field is the value in use and where it comes from: profile (set in this row),
            global (the choice above), CLI setting (the CLI's own settings file) or provider default. Claude takes a change at its next turn,
            Codex when its next session starts. Codex in the Docker sandbox keeps its own limit.
          </p>
          <div className="mt-3 space-y-4">
            {accounts.map((a) => (
              <AccountRows key={`${a.kind}|${a.configDir}`} account={a} cli={cli[`${a.kind}|${a.configDir}`] ?? null} />
            ))}
          </div>
        </details>
      </div>
    </Section>
  );
}

function AccountRows({ account, cli }: { account: Account; cli: CliContext | null }) {
  const settings = useSettings();
  const models = modelsFor(account.kind === "claude" ? "claude" : "acp-codex");
  const label = account.kind === "claude" ? "Claude" : "Codex";
  return (
    <div>
      <div className="mb-1 text-[11px] uppercase tracking-wider text-muted">
        {label} · {account.name}
      </div>
      <table className="w-full table-fixed text-xs">
        <thead>
          <tr className="text-left text-muted">
            <th className="w-[22%] pb-1 font-normal">Model</th>
            <th className="pb-1 font-normal" title={HINT.compact}>
              Compact at (%)
            </th>
            <th className="pb-1 font-normal" title={HINT.idle}>
              Idle compaction
            </th>
            <th className="pb-1 font-normal" title={HINT.idleMin}>
              Idle minimum (k)
            </th>
            <th className="pb-1 font-normal" title={HINT.idleTimer}>
              Idle timer (min)
            </th>
          </tr>
        </thead>
        <tbody>
          {models.map((m) => {
            const key = contextKey(account.kind, account.configDir, m.value);
            const own = settings.contextOverrides[key] ?? {};
            const window = windowFor(account.kind, m.value, cli?.model);
            const e = resolveContext({ kind: account.kind, strategy: settings.contextStrategy, override: own, cli, window });
            const set = (patch: ContextOverride) => settingsStore.setContextOverride(key, patch);
            const name = m.value === null && cli?.model ? `${m.label} (${cli.model})` : m.label;
            return (
              <tr key={key} className="border-t border-edge/50 align-top">
                <td className="py-1.5 pr-2 text-gray-200" title={window ? `Context window: ${fmtTokens(window)} tokens` : "Context window: whatever the CLI reports"}>
                  {name}
                  <div className="text-[11px] text-muted">{window ? fmtTokens(window) : "window unknown"}</div>
                </td>
                <td className="py-1.5 pr-2">
                  <NumberCell
                    value={own.compactPct}
                    min={10}
                    max={100}
                    hint={HINT.compact}
                    label={`Compact at for ${label} ${account.name} ${m.label}`}
                    onChange={(v) => set({ compactPct: v })}
                  />
                  <Effective text={compactText(e)} source={e.compactPct.source} />
                </td>
                {e.idleCompaction && e.idleMinTokens && e.idleTimerMin ? (
                  <>
                    <td className="py-1.5 pr-2">
                      <select
                        value={own.idleCompaction === undefined ? "" : own.idleCompaction ? "on" : "off"}
                        onChange={(ev) => set({ idleCompaction: ev.target.value === "" ? undefined : ev.target.value === "on" })}
                        title={HINT.idle}
                        aria-label={`Idle compaction for ${label} ${account.name} ${m.label}`}
                        className="w-full rounded-sm border border-edge bg-well px-1.5 py-1 text-xs text-gray-100 outline-hidden focus:border-accent"
                      >
                        <option value="">Follow</option>
                        <option value="on">On</option>
                        <option value="off">Off</option>
                      </select>
                      <Effective text={e.idleCompaction.value ? "On" : "Off"} source={e.idleCompaction.source} />
                    </td>
                    <td className="py-1.5 pr-2">
                      <NumberCell
                        value={own.idleMinTokens === undefined ? undefined : own.idleMinTokens / 1000}
                        min={IDLE_MIN_TOKENS_FLOOR / 1000}
                        max={1000}
                        hint={HINT.idleMin}
                        label={`Idle minimum for ${label} ${account.name} ${m.label}`}
                        onChange={(v) => set({ idleMinTokens: v === undefined ? undefined : v * 1000 })}
                      />
                      <Effective text={fmtTokens(e.idleMinTokens.value)} source={e.idleMinTokens.source} />
                    </td>
                    <td className="py-1.5 pr-2">
                      <NumberCell
                        value={own.idleTimerMin}
                        min={IDLE_TIMER_MIN_MIN}
                        max={IDLE_TIMER_MAX_MIN}
                        hint={HINT.idleTimer}
                        label={`Idle timer for ${label} ${account.name} ${m.label}`}
                        onChange={(v) => set({ idleTimerMin: v })}
                      />
                      <Effective text={`${e.idleTimerMin.value} min`} source={e.idleTimerMin.source} />
                    </td>
                  </>
                ) : (
                  <td colSpan={3} className="py-1.5 pr-2 text-[11px] text-muted" title={HINT.codexIdle}>
                    No idle compaction for Codex
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function compactText(e: EffectiveContext): string {
  const pct = e.compactPct.value;
  if (pct === null) return e.compactTokens ? fmtTokens(e.compactTokens) : "CLI decides";
  return e.compactTokens ? `${pct}% · ${fmtTokens(e.compactTokens)}` : `${pct}%`;
}

/** The value in use and its source, under a field. */
function Effective({ text, source }: { text: string; source: Valued<unknown>["source"] }) {
  return (
    <div className="mt-0.5 truncate text-[11px] text-muted" title={`In use: ${text}, from ${SOURCE_LABEL[source]}`}>
      {text} · <span className={source === "profile" ? "text-accent" : undefined}>{SOURCE_LABEL[source]}</span>
    </div>
  );
}

/** A number override: empty follows the global choice. Kept as typed until it
 *  loses focus or Enter, so typing "50" doesn't get clamped at the "5". */
function NumberCell({
  value,
  min,
  max,
  hint,
  label,
  onChange,
}: {
  value: number | undefined;
  min: number;
  max: number;
  hint: string;
  label: string;
  onChange: (v: number | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Number(draft);
    onChange(draft.trim() === "" || !Number.isFinite(n) ? undefined : Math.min(max, Math.max(min, Math.round(n))));
    setDraft(null);
  };
  return (
    <input
      type="number"
      min={min}
      max={max}
      value={draft ?? (value === undefined ? "" : String(value))}
      placeholder="Follow"
      title={hint}
      aria-label={label}
      onChange={(ev) => setDraft(ev.target.value)}
      onBlur={commit}
      onKeyDown={(ev) => ev.key === "Enter" && commit()}
      className="w-full rounded-sm border border-edge bg-well px-1.5 py-1 text-xs text-gray-100 outline-hidden placeholder:text-muted focus:border-accent"
    />
  );
}
