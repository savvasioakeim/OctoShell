import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ShellController } from "../shell/ShellController";
import { useShell } from "../shell/useShell";
import { EFFORT_LEVELS, type AgentProvider } from "../agents/providers";
import { accountKind, accountKindFor, useSettings, type Profile } from "../settings/settingsStore";
import { usageStore, useUsage, type Usage, type UsageWindow } from "../ai/usageStore";
import { HoverHint } from "../ai/HoverHint";

// The status row: one thin line under a tab's input with what you'd otherwise
// type /context, /usage or `git branch` for, plus how loaded the machine is.
// Each part shows its details on hover; nothing goes deeper than that.

type Level = "ok" | "amber" | "red";

interface PressureReading {
  level: Level;
  /** pressure.sh's own word, or ours for the fallback. */
  verdict: string;
  cpu: number | null;
  ram: number | null;
  swap: number | null;
  load1: number | null;
  diskFreeGb: number | null;
  /** The script's path, or null when the reading is OctoShell's own. */
  script: string | null;
}

interface ScriptPressure {
  level: string;
  verdict: string;
  cpu: number | null;
  ram: number | null;
  swap: number | null;
  load1: number | null;
  diskFreeGb: number | null;
  script: string;
}

interface SystemStats {
  cpu: number;
  memUsed: number;
  memTotal: number;
  swapUsed: number;
  swapTotal: number;
  diskUsed: number;
  diskTotal: number;
  load1: number;
}

/** Without pressure.sh: the System pane's own amber and red lines. */
function fromStats(s: SystemStats): PressureReading {
  const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);
  const ram = pct(s.memUsed, s.memTotal);
  const swap = pct(s.swapUsed, s.swapTotal);
  const disk = pct(s.diskUsed, s.diskTotal);
  const red = s.cpu >= 90 || ram >= 90 || swap >= 60 || disk >= 95;
  const amber = s.cpu >= 75 || ram >= 75 || swap >= 25 || disk >= 85;
  const level: Level = red ? "red" : amber ? "amber" : "ok";
  return {
    level,
    verdict: red ? "heavy load" : amber ? "caution" : "clear",
    cpu: s.cpu,
    ram,
    swap: s.swapTotal > 0 ? swap : null,
    load1: s.load1 > 0 ? s.load1 : null,
    diskFreeGb: (s.diskTotal - s.diskUsed) / 1e9,
    script: null,
  };
}

async function readPressure(): Promise<PressureReading | null> {
  const p = await invoke<ScriptPressure | null>("machine_pressure").catch(() => null);
  if (p) {
    const level: Level = p.level === "RED" ? "red" : p.level === "AMBER" ? "amber" : "ok";
    return { ...p, level };
  }
  const s = await invoke<SystemStats>("system_stats").catch(() => null);
  return s ? fromStats(s) : null;
}

/** One machine, so one poll for every row on screen. pressure.sh keeps a 4 s
 *  cache of its own, and a terminal status line reads it about this often. */
const PRESSURE_MS = 10_000;

class PressureStore {
  private reading: PressureReading | null = null;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;

  getSnapshot = (): PressureReading | null => this.reading;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (!this.timer) {
      void this.tick();
      this.timer = setInterval(() => void this.tick(), PRESSURE_MS);
    }
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  };

  private async tick(): Promise<void> {
    // Like the System pane: an unwatched window shouldn't keep sampling.
    if (this.reading && !document.hasFocus()) return;
    const r = await readPressure();
    if (!r) return;
    this.reading = r;
    this.listeners.forEach((l) => l());
  }
}

const pressureStore = new PressureStore();

function usePressure(): PressureReading | null {
  return useSyncExternalStore(pressureStore.subscribe, pressureStore.getSnapshot);
}

/** `claude-opus-5-5` → "Opus 5.5". Anything else is shown as the CLI said it. */
export function prettyModel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[.*\])?$/.exec(id);
  if (!m) return id;
  const family = m[1][0].toUpperCase() + m[1].slice(1);
  return m[3] ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`;
}

function clock(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function sameDay(epochSec: number): boolean {
  return new Date(epochSec * 1000).toDateString() === new Date().toDateString();
}

/** "14:30" today, "Thu 09:00" later: the hover's full form. */
function whenFull(epochSec: number): string {
  const day = new Date(epochSec * 1000).toLocaleDateString([], { weekday: "short" });
  return sameDay(epochSec) ? clock(epochSec) : `${day} ${clock(epochSec)}`;
}

/** "2h 10m" or "3d 4h" from now. */
function untilText(epochSec: number): string {
  const secs = Math.max(0, epochSec - Math.floor(Date.now() / 1000));
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Whole percent, rounded down, the way /usage prints it. */
const usedPct = (w: UsageWindow) => Math.floor(w.usedPercent);

/** The Usage pane's lines: amber from 75%, red from 90%. */
function limitTone(pct: number): string {
  return pct >= 90 ? "text-red-400" : pct >= 75 ? "text-amber-400" : "";
}

const PRESSURE_DOT: Record<Level, string> = {
  ok: "bg-emerald-400",
  amber: "bg-amber-400",
  red: "bg-red-400",
};
const PRESSURE_TEXT: Record<Level, string> = {
  ok: "",
  amber: "text-amber-400",
  red: "text-red-400",
};

function Sep() {
  return <span className="text-muted/50" aria-hidden>·</span>;
}

/** One part of the row, with its details on hover. */
function Part({ hint, children }: { hint: ReactNode; children: ReactNode }) {
  return (
    <HoverHint hint={hint}>
      <span tabIndex={0} className="min-w-0 truncate rounded-sm outline-hidden hover:text-gray-200 focus-visible:text-gray-200">
        {children}
      </span>
    </HoverHint>
  );
}

function HintLine({ children }: { children: ReactNode }) {
  return <span className="block">{children}</span>;
}

function HintNote({ children }: { children: ReactNode }) {
  return <span className="mt-1 block text-muted">{children}</span>;
}

/** A plan window's hover line, the way /usage words it. */
function windowLine(title: string, w: UsageWindow | null): ReactNode {
  if (!w) return null;
  return (
    <HintLine>
      {title}: {usedPct(w)}% used
      {w.resetsAt ? `, resets ${whenFull(w.resetsAt)} (in ${untilText(w.resetsAt)})` : ""}
    </HintLine>
  );
}

function LimitsParts({ usage }: { usage: Usage }) {
  const { session, week } = usage;
  if (!session && !week) return null;
  const hint = (
    <>
      {windowLine("Current session", session)}
      {windowLine("Current week (all models)", week)}
      {usage.observedAt && (
        <HintNote>Read {whenFull(Math.floor(usage.observedAt / 1000))}, after the tab's last turn. /usage shows the same numbers.</HintNote>
      )}
    </>
  );
  return (
    <>
      {session && (
        <>
          <Sep />
          <Part hint={hint}>
            <span className={limitTone(usedPct(session))}>5h {usedPct(session)}%</span>
            {session.resetsAt && <span> ↻{sameDay(session.resetsAt) ? clock(session.resetsAt) : whenFull(session.resetsAt)}</span>}
          </Part>
        </>
      )}
      {week && (
        <>
          <Sep />
          <Part hint={hint}>
            <span className={limitTone(usedPct(week))}>wk {usedPct(week)}%</span>
            {week.resetsAt && (
              <span>
                {" "}↻{sameDay(week.resetsAt) ? clock(week.resetsAt) : new Date(week.resetsAt * 1000).toLocaleDateString([], { weekday: "short" })}
              </span>
            )}
          </Part>
        </>
      )}
    </>
  );
}

function PressurePart({ p, compact }: { p: PressureReading; compact?: boolean }) {
  const nums = [
    p.cpu != null && `CPU ${Math.round(p.cpu)}%`,
    p.ram != null && `RAM ${Math.round(p.ram)}%`,
    p.swap != null && `swap ${Math.round(p.swap)}%`,
    p.load1 != null && `load ${p.load1.toFixed(1)}`,
    p.diskFreeGb != null && `${Math.round(p.diskFreeGb)} GB free`,
  ].filter(Boolean);
  return (
    <Part
      hint={
        <>
          <HintLine>
            Machine: <b className={PRESSURE_TEXT[p.level]}>{p.verdict}</b>
          </HintLine>
          <HintLine>{nums.join(", ")}</HintLine>
          <HintNote>
            {p.script
              ? `From ${p.script.replace(/^\/(Users|home)\/[^/]+/, "~")}, the script your terminal status line reads.`
              : "From OctoShell's System pane. No pressure.sh in ~/.claude/machine."}
          </HintNote>
        </>
      }
    >
      <span className={`inline-flex items-center gap-1 ${PRESSURE_TEXT[p.level]}`}>
        <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${PRESSURE_DOT[p.level]}`} aria-hidden />
        {!compact && p.verdict}
      </span>
    </Part>
  );
}

/** The profile behind a provider and config dir, or a stand-in for a folder no
 *  profile names: the home login, or a folder the tab was given directly. The
 *  stand-in's id carries the folder, since the usage store caches by id.
 *  Null for providers without an account. */
function accountFor(profiles: Profile[], provider: AgentProvider, configDir: string | null): Profile | null {
  const kind = accountKindFor(provider);
  if (!kind) return null;
  const dir = configDir || "";
  return (
    profiles.find((p) => accountKind(p) === kind && (p.configDir || "") === dir) ?? {
      id: dir ? `dir:${kind}:${dir}` : `home:${kind}`,
      name: dir || "Default",
      configDir: dir,
      provider: kind,
    }
  );
}

/** An account's limits from the shared usage store, read again when older than
 *  this. Each Codex read starts a short-lived `codex app-server`. */
const ACCOUNT_MAX_AGE_MS = 5 * 60_000;

function useAccountUsage(account: Profile | null, refreshKey: unknown): Usage | null {
  const entries = useUsage();
  useEffect(() => {
    if (!account) return;
    const fresh = () => {
      const e = usageStore.get(account.id);
      if (!e || Date.now() - e.fetchedAt > ACCOUNT_MAX_AGE_MS) void usageStore.refresh(account);
    };
    fresh();
    const id = setInterval(() => document.hasFocus() && fresh(), ACCOUNT_MAX_AGE_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.id, account?.configDir, refreshKey]);
  const u = account ? entries[account.id]?.usage : undefined;
  return u && !u.error ? u : null;
}

/** The thin line under a tab's input, when Settings → Appearance has it on. */
export function StatusRow(props: { controller: ShellController; modelLabel: string }) {
  return useSettings().appearance.statusRow ? <TabStatus {...props} /> : null;
}

function TabStatus({ controller, modelLabel }: { controller: ShellController; modelLabel: string }) {
  const s = useShell(controller);
  const settings = useSettings();
  const pressure = usePressure();
  // Claude tabs ask their own session after each turn; Codex tabs read the
  // account through the shared store, again when a turn ends.
  const codexAccount =
    s.agentProvider === "acp-codex" ? accountFor(settings.profiles, s.agentProvider, s.agentConfigDir) : null;
  const codexUsage = useAccountUsage(codexAccount, s.agentBusy);

  const live = s.agentLiveModel ? prettyModel(s.agentLiveModel) : null;
  // The picker wins once it names a different model: the live one is last
  // turn's. It holds an alias ("opus") or a full id ("claude-opus-5-5").
  const picked = s.agentModel?.toLowerCase();
  const pickedIsLive = !picked || picked === s.agentLiveModel || !!live?.toLowerCase().startsWith(picked);
  const model = live && pickedIsLive ? live : s.agentModel && modelLabel === "Default" ? prettyModel(s.agentModel) : modelLabel;
  const effort = EFFORT_LEVELS.find((e) => e.value === s.agentEffort && e.value !== null)?.label.toLowerCase();
  const ctx = s.agentContext && s.agentContext.window > 0 ? s.agentContext : null;
  const pct = ctx ? Math.min(100, Math.round((ctx.used / ctx.window) * 100)) : 0;
  const limits = s.agentProvider === "claude" ? s.agentLimits : codexUsage;

  return (
    <div
      role="group"
      aria-label="Status row"
      className="mt-1 flex min-w-0 items-center gap-1.5 overflow-hidden px-1 text-[10px] leading-4 text-muted"
    >
      <Part
        hint={
          <>
            <HintLine>
              Model: <b>{model}</b>
              {s.agentLiveModel && model === live ? ` (${s.agentLiveModel})` : ""}
            </HintLine>
            <HintLine>Effort: {effort ?? "the CLI's default"}</HintLine>
            <HintNote>Change either from the pills above the input. It applies from the next turn.</HintNote>
          </>
        }
      >
        {model}
      </Part>
      {effort && (
        <>
          <Sep />
          <span className="shrink-0">{effort}</span>
        </>
      )}
      {ctx && (
        <>
          <Sep />
          <Part
            hint={
              <>
                <HintLine>
                  {ctx.used.toLocaleString()} of {ctx.window.toLocaleString()} tokens in the context window.
                </HintLine>
                <HintNote>Counted the way /context counts, after the tab's last turn.</HintNote>
              </>
            }
          >
            <span className={pct >= 80 ? "text-red-400" : pct >= 50 ? "text-amber-400" : ""}>{pct}% ctx</span>
          </Part>
        </>
      )}
      {limits && <LimitsParts usage={limits} />}
      {s.branch && (
        <>
          <Sep />
          <Part
            hint={
              <>
                <HintLine>
                  Branch <b>{s.branch}</b>
                </HintLine>
                <HintNote>{s.cwd}</HintNote>
              </>
            }
          >
            {s.branch}
          </Part>
        </>
      )}
      <span className="flex-1" />
      {pressure && <PressurePart p={pressure} />}
    </div>
  );
}

/** The orchestrator header's short form: its account's limits and the machine. */
export function OrchestratorStatus(props: { provider: AgentProvider; profile: Profile | null; model: string }) {
  return useSettings().appearance.statusRow ? <OrchestratorParts {...props} /> : null;
}

function OrchestratorParts({ provider, profile, model }: { provider: AgentProvider; profile: Profile | null; model: string }) {
  const settings = useSettings();
  const pressure = usePressure();
  const account = profile ?? accountFor(settings.profiles, provider, null);
  const usage = useAccountUsage(account, null);
  const { session, week } = usage ?? { session: null, week: null };
  const hint = (
    <>
      <HintLine>
        Orchestrator: <b>{model}</b>
        {account ? ` on ${account.name}` : ""}
      </HintLine>
      {windowLine("Current session", session)}
      {windowLine("Current week (all models)", week)}
    </>
  );
  return (
    <span role="group" aria-label="Orchestrator status" className="ml-auto flex shrink-0 items-center gap-1.5 text-[10px] leading-4 text-muted">
      {(session || week) && (
        <Part hint={hint}>
          {session && <span className={limitTone(usedPct(session))}>5h {usedPct(session)}%</span>}
          {session && week && <span className="text-muted/50"> · </span>}
          {week && <span className={limitTone(usedPct(week))}>wk {usedPct(week)}%</span>}
        </Part>
      )}
      {pressure && <PressurePart p={pressure} compact />}
    </span>
  );
}
