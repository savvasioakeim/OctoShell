import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { agentQueue } from "../agents/agentQueue";
import type { ShellController } from "../shell/ShellController";
import { useShell } from "../shell/useShell";
import type { AgentProvider } from "../agents/providers";
import { accountKind, accountKindFor, profilesFor, useSettings, type Profile } from "../settings/settingsStore";
import { usageStore, useUsage, type Usage, type UsageWindow } from "../ai/usageStore";
import { HoverHint } from "../ai/HoverHint";
import { useDismiss } from "../util/useDismiss";
import { fmtTokens } from "./InputBar";
import { contextNudge, nudgeWord } from "./contextNudge";
import { Icon } from "../ui/icons";

// The status row: one thin line under a tab's input. On the left, the tab's
// controls (mode, model, effort, account, approval), passed in by the input
// bar, which owns their menus. On the right, what you'd otherwise type
// /context or /usage for, plus how loaded the machine is. Context and limits
// open a menu with their detail and the actions they call for (compact, a new
// session, another account); the machine shows its numbers on hover.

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
  return <span className="text-muted" aria-hidden>·</span>;
}

/** One part of the row, with its details on hover. */
function Part({ hint, children }: { hint: ReactNode; children: ReactNode }) {
  return (
    <HoverHint hint={hint}>
      <span tabIndex={0} className="min-w-0 truncate rounded-sm hover:text-gray-200 focus-visible:text-gray-200">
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
        {/* "clear" can go when room is short; a warning keeps its words. */}
        {!compact && <span className={p.level === "ok" ? "@max-[44rem]:hidden" : ""}>{p.verdict}</span>}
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

/** The thin line under a tab's input. Settings → Appearance → "Status row"
 *  turns the readouts on the right off; the controls always show. */
export function StatusRow(props: { controller: ShellController; controls: ReactNode }) {
  return <TabStatus {...props} readouts={useSettings().appearance.statusRow} />;
}

/** One clickable part of the row: a quiet word until hovered or focused. */
const SEG =
  "shrink-0 whitespace-nowrap rounded-sm px-1 hover:bg-edge hover:text-gray-200 focus-visible:text-gray-200";
/** A menu that opens upward from its part of the row. */
const MENU = "absolute bottom-full z-30 mb-1 w-max max-w-[min(28rem,90vw)] overflow-hidden whitespace-nowrap rounded-lg border border-edge bg-panel py-1 text-xs shadow-lg";
const MENU_ROW = "flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left";

/** A turn waiting for room: why, and Start now to skip the line
 *  (Settings → System, Agents and machine load). */
function Waiting({ controller }: { controller: ShellController }) {
  const q = useSyncExternalStore(agentQueue.subscribe, agentQueue.getSnapshot);
  const at = q.queued.indexOf(controller.sessionId);
  if (at < 0 || !q.reason) return null;
  const why = at === 0 ? q.reason : `${at} ahead, ${q.reason}`;
  return (
    <>
      <span className="min-w-0 truncate px-1 text-amber-400" title={`Waiting to start: ${why}`}>
        Waiting: {why}
      </span>
      <button type="button" onClick={() => controller.startNow()} className={SEG} title="Start this turn now, whatever the machine says">
        Start now
      </button>
      <Sep />
    </>
  );
}

function TabStatus({ controller, controls, readouts }: { controller: ShellController; controls: ReactNode; readouts: boolean }) {
  const s = useShell(controller);
  const settings = useSettings();
  const pressure = usePressure();
  // Claude tabs ask their own session after each turn; Codex tabs read the
  // account through the shared store, again when a turn ends.
  const codexAccount =
    s.agentProvider === "acp-codex" ? accountFor(settings.profiles, s.agentProvider, s.agentConfigDir) : null;
  const codexUsage = useAccountUsage(codexAccount, s.agentBusy);
  const [open, setOpen] = useState<"ctx" | "limits" | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  useDismiss(open !== null, rowRef, () => setOpen(null));
  const toggle = (m: "ctx" | "limits") => setOpen((o) => (o === m ? null : m));

  const agent = s.mode === "agent";
  const ctx = s.agentContext && s.agentContext.window > 0 ? s.agentContext : null;
  const pct = ctx ? Math.min(100, Math.round((ctx.used / ctx.window) * 100)) : 0;
  // Percent says how full the window is; the nudge says how much every request
  // re-reads. The segment takes the stronger of the two tones.
  const canCompact = s.agentProvider === "claude";
  const nudge = ctx ? nudgeWord(contextNudge(ctx.used), canCompact) : null;
  const ctxRed = pct >= 80 || nudge?.tone === "red";
  const ctxTone = ctxRed ? "text-red-400" : pct >= 50 || nudge ? "text-amber-400" : "";
  const limits = s.agentProvider === "claude" ? s.agentLimits : codexUsage;
  const idle = !!s.agentSessionId && !s.agentBusy;

  return (
    <div
      ref={rowRef}
      role="group"
      aria-label="Status row"
      className="@container mt-1.5 flex min-w-0 flex-wrap items-center gap-0.5 text-[11px] leading-5 text-muted [&>span[aria-hidden]:first-child]:hidden"
    >
      {controls}
      {/* Readouts keep to the right. Below the widths they're sized for, they
          move to a line of their own rather than run into the controls. */}
      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-0.5 pl-2">
      {s.agentQueued && <Waiting controller={controller} />}
      {readouts && agent && ctx && (
        <div className="relative shrink-0">
          <button onClick={() => toggle("ctx")} aria-haspopup="menu" aria-expanded={open === "ctx"} title="Context window" className={SEG}>
            <span className={ctxTone}>
              {pct}% ctx
              {nudge && <span className="ml-1">{nudge.word}</span>}
            </span>
          </button>
          {open === "ctx" && (
            <div className={`${MENU} right-0`} role="menu">
              <div className="px-2.5 py-1 text-gray-200">
                {ctx.used.toLocaleString()} of {ctx.window.toLocaleString()} tokens
                <span className="ml-1 text-muted">({pct}%)</span>
              </div>
              {nudge && (
                <div className="max-w-[18rem] whitespace-normal px-2.5 pb-1 text-muted">
                  Every request re-reads all of it.{" "}
                  {canCompact ? "Compact or start a new session" : "Start a new session"} at the next checkpoint.
                </div>
              )}
              <div className="mx-2.5 mb-1.5 h-1 overflow-hidden rounded-full bg-edge">
                <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(pct, 1)}%` }} />
              </div>
              {s.agentTokens && (s.agentTokens.input > 0 || s.agentTokens.output > 0) && (
                <div className="px-2.5 pb-1 text-muted">
                  This session: {fmtTokens(s.agentTokens.input)} sent, {fmtTokens(s.agentTokens.output)} received
                  {s.agentApiKey && s.agentTokens.costUsd > 0 && `, $${s.agentTokens.costUsd.toFixed(s.agentTokens.costUsd < 1 ? 3 : 2)}`}
                </div>
              )}
              <div className="my-1 border-t border-edge" />
              {idle ? (
                <>
                  {canCompact && (
                    <button
                      role="menuitem"
                      onClick={() => { controller.runAgent("/compact"); setOpen(null); }}
                      title="Summarise the conversation so far, so the context window has room again"
                      className={`${MENU_ROW} text-gray-200 hover:bg-edge`}
                    >
                      Compact now
                    </button>
                  )}
                  <button
                    role="menuitem"
                    onClick={() => { controller.newAgentSession(); setOpen(null); }}
                    title="The next task starts with an empty context window. Your visible history is kept."
                    className={`${MENU_ROW} text-gray-200 hover:bg-edge`}
                  >
                    New session
                  </button>
                </>
              ) : (
                <div className="px-2.5 py-1 text-muted">
                  {s.agentBusy ? "Compact and New session work once this turn ends." : "Nothing to compact yet."}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {readouts && agent && limits && (limits.session || limits.week) && (
        <div className="relative flex shrink-0 items-center">
          {ctx && <Sep />}
          <button onClick={() => toggle("limits")} aria-haspopup="menu" aria-expanded={open === "limits"} title="Plan limits" className={SEG}>
            {limits.session && <span className={limitTone(usedPct(limits.session))}>5h {usedPct(limits.session)}%</span>}
            {limits.week && (
              <span className="@max-[44rem]:hidden">
                {limits.session && <span className="text-muted"> · </span>}
                <span className={limitTone(usedPct(limits.week))}>wk {usedPct(limits.week)}%</span>
              </span>
            )}
          </button>
          {open === "limits" && (
            <LimitsMenu
              usage={limits}
              provider={s.agentProvider}
              configDir={s.agentConfigDir}
              profiles={settings.profiles}
              onPick={(dir) => { controller.setAgentConfigDir(dir); setOpen(null); }}
            />
          )}
        </div>
      )}
      {readouts && pressure && (
        <>
          {agent && (ctx || limits) && <Sep />}
          <PressurePart p={pressure} />
        </>
      )}
      </div>
    </div>
  );
}

/** The plan's two windows with their resets, and the accounts to switch to. */
function LimitsMenu({ usage, provider, configDir, profiles, onPick }: {
  usage: Usage;
  provider: AgentProvider;
  configDir: string | null;
  profiles: Profile[];
  onPick: (dir: string | null) => void;
}) {
  const accounts = profilesFor(profiles, provider);
  const line = (title: string, w: UsageWindow | null) =>
    w && (
      <div className="flex items-center justify-between gap-4 px-2.5 py-1">
        <span className="text-gray-200">{title}</span>
        <span className={limitTone(usedPct(w)) || "text-muted"}>
          {usedPct(w)}%{w.resetsAt ? `, resets ${whenFull(w.resetsAt)}` : ""}
        </span>
      </div>
    );
  return (
    <div className={`${MENU} right-0`} role="menu">
      {line("5 hours", usage.session)}
      {line("Week, all models", usage.week)}
      {accountKindFor(provider) && (
        <>
          <div className="my-1 border-t border-edge" />
          <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-muted">Account</div>
          <button role="menuitem" onClick={() => onPick(null)} className={`${MENU_ROW} hover:bg-edge ${!configDir ? "text-accent" : "text-gray-200"}`}>
            Default (home)
            {!configDir && <Icon name="check" className="h-3.5 w-3.5" />}
          </button>
          {accounts.map((p) => (
            <button
              key={p.id}
              role="menuitem"
              onClick={() => onPick(p.configDir)}
              title={p.configDir}
              className={`${MENU_ROW} hover:bg-edge ${p.configDir === configDir ? "text-accent" : "text-gray-200"}`}
            >
              <span className="truncate">{p.name}</span>
              {p.configDir === configDir && <Icon name="check" className="h-3.5 w-3.5" />}
            </button>
          ))}
        </>
      )}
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
          {session && week && <span className="text-muted"> · </span>}
          {week && <span className={limitTone(usedPct(week))}>wk {usedPct(week)}%</span>}
        </Part>
      )}
      {pressure && <PressurePart p={pressure} compact />}
    </span>
  );
}
