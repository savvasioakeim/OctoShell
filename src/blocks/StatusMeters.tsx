import { useState, useSyncExternalStore, type ReactNode } from "react";
import { contextNudge } from "../agents/contextNudge";
import { accountKey, current, limitsOf, subscribeLimits, tightest, type LimitWindow } from "../agents/planLimits";
import type { AgentProvider } from "../agents/providers";
import type { McpServer } from "../agents/slash";
import { useSettings } from "../settings/settingsStore";
import { ContextIcon, ResetsIcon } from "../ui/icons";

// The two readings beside the agent's pickers: how full its conversation is, and
// how much of the plan is left. Each opens a menu with the detail.

/** Compact token count, e.g. 1234 → "1.2k", 45000 → "45k". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + "M";
  if (n >= 10_000) return Math.round(n / 1000) + "k";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

/** "3h 59m" or "2d 4h" until the given epoch seconds. */
function until(epoch: number): string {
  const mins = Math.max(0, Math.floor((epoch - Date.now() / 1000) / 60));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${mins % 60}m` : `${mins}m`;
}

function when(epoch: number): string {
  const at = new Date(epoch * 1000);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], { weekday: today ? undefined : "short", hour: "2-digit", minute: "2-digit" });
}

const TONE = { amber: "text-amber-400", red: "text-red-400" };

export interface MenuProps {
  open: boolean;
  onToggle: () => void;
}

/** A reading that opens upward. The menu hangs off the ROW (its nearest
 *  positioned ancestor) and is held inside it, because the row wraps and a menu
 *  tied to the last chip would run off a narrow column. */
export function Meter({ open, onToggle, name, says, whole, label, children }: MenuProps & {
  name: string;
  /** For the tooltip, where a narrow column shows only the icon. */
  says?: string;
  /** Never cut short, where the row is tight. */
  whole?: boolean;
  label: ReactNode;
  children: ReactNode;
}) {
  const [left, setLeft] = useState(0);
  return (
    <div data-menu className={whole ? "shrink-0" : "min-w-0"}>
      <button
        onClick={(e) => {
          setLeft(e.currentTarget.offsetLeft);
          onToggle();
        }}
        aria-label={says && name}
        title={says ? `${name}: ${says}` : name}
        aria-expanded={open}
        className="flex max-w-full items-center gap-1 overflow-hidden whitespace-nowrap rounded-sm border border-edge px-1.5 py-0.5 text-[11px] tabular-nums text-muted hover:bg-edge hover:text-gray-200"
      >
        {label}
      </button>
      {open && (
        <div
          role="group"
          aria-label={name}
          className="absolute bottom-full z-30 mb-1 max-h-[60vh] w-64 max-w-full overflow-y-auto rounded-lg border border-edge bg-panel p-2.5 text-xs text-gray-200 shadow-lg"
          style={{ left: `max(0px, min(${left}px, 100% - 16rem))` }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

export function Bar({ pct, tone }: { pct: number; tone: string }) {
  return (
    <div className="mt-1 h-1 overflow-hidden rounded-full bg-edge">
      <div className={`h-full rounded-full bg-current ${tone || "text-accent"}`} style={{ width: `${Math.min(100, pct)}%` }} />
    </div>
  );
}

export function ContextMeter({ context, canCompact, idle, onCompact, ...menu }: MenuProps & {
  context: { used: number; window: number };
  canCompact: boolean;
  /** There is a session, and no turn is running on it. */
  idle: boolean;
  onCompact: () => void;
}) {
  const warn = useSettings().workspace.contextWarnings;
  const pct = Math.min(100, Math.round((context.used / context.window) * 100));
  const nudge = warn ? contextNudge(context.used, canCompact) : null;
  const tone = pct >= 80 || nudge?.tone === "red" ? TONE.red : pct >= 50 || nudge ? TONE.amber : "";
  return (
    <Meter
      {...menu}
      name="Context window"
      whole
      label={
        <>
          <ContextIcon /> <span className="@max-[36rem]/bar:hidden @max-[28rem]/side:hidden">{fmtTokens(context.used)}/{fmtTokens(context.window)} ·</span>
          <span className={tone || "text-sky-300/80"}>{pct}%{nudge && ` · ${nudge.word}`}</span>
        </>
      }
    >
      <div>
        {context.used.toLocaleString()} of {context.window.toLocaleString()} tokens
      </div>
      <Bar pct={pct} tone={tone} />
      <p className="mt-2 text-muted">
        The whole conversation is read again with every step, so a long one is slower and uses up more of your plan.
      </p>
      {canCompact && (
        <>
          <button
            onClick={onCompact}
            disabled={!idle}
            className="mt-2 w-full rounded-sm border border-edge px-2 py-1 text-left hover:bg-edge disabled:cursor-default disabled:text-muted disabled:hover:bg-transparent"
          >
            Compact now
          </button>
          <p className="mt-1 text-muted">
            {idle ? "Replaces the conversation with a summary of it. What you see here stays." : "You can compact when this turn ends."}
          </p>
        </>
      )}
    </Meter>
  );
}

function LimitRow({ title, w }: { title: string; w: LimitWindow | null }) {
  if (!w) return null;
  return (
    <div className="mb-2 last:mb-0">
      <div className="flex justify-between gap-2">
        <span>{title}</span>
        {w.used !== null && <span className={`tabular-nums ${limitTone(w.used)}`}>{w.used}% used</span>}
      </div>
      {w.used !== null && <Bar pct={w.used} tone={limitTone(w.used)} />}
      {w.resetsAt !== null && (
        <div className="mt-1 text-muted">
          Resets {when(w.resetsAt)}, in {until(w.resetsAt)}
        </div>
      )}
    </div>
  );
}

const limitTone = (used: number) => (used >= 90 ? TONE.red : used >= 75 ? TONE.amber : "");

/** What is left of the subscription. Absent until the account's first turn. */
export function LimitsMeter({ provider, configDir, sandboxed, ...menu }: MenuProps & { provider: AgentProvider; configDir: string | null; sandboxed: boolean }) {
  const account = accountKey(configDir, sandboxed, provider);
  const reading = useSyncExternalStore(subscribeLimits, () => limitsOf(account));
  const limits = current(reading, Date.now() / 1000);
  if (!limits) return null;
  const { label, window: w } = tightest(limits);
  return (
    <Meter
      {...menu}
      name="Plan limits"
      whole
      label={
        w.used !== null ? (
          <span className={limitTone(w.used)}>
            {label} {Math.max(0, 100 - w.used)}% left
          </span>
        ) : (
          <><ResetsIcon /> {until(w.resetsAt!)}</>
        )
      }
    >
      <LimitRow title={limits.session?.name ?? "5 hours"} w={limits.session} />
      <LimitRow title={limits.week?.name ?? "Week, all models"} w={limits.week} />
      <p className="mt-2 text-muted">As of this account's last turn in OctoShell.</p>
    </Meter>
  );
}

/** The MCP servers the last turn ran without. Absent while there is no fault. */
export function McpMeter({ servers, busy, canSignIn, onSignIn, onDrop, ...menu }: MenuProps & {
  servers: McpServer[];
  /** The terminal, which a sign-in needs, is running a command. */
  busy: boolean;
  canSignIn: (name: string) => boolean;
  onSignIn: (name: string) => void;
  /** Stop loading it in this project. */
  onDrop: (name: string) => void;
}) {
  const faults = servers.filter((s) => s.state === "failed" || !s.connector);
  if (!faults.length) return null;
  const failed = faults.filter((s) => s.state === "failed").length;
  const out = faults.length - failed;
  return (
    <Meter
      {...menu}
      name="MCP servers"
      label={<span className={`truncate ${TONE.amber}`}>MCP {[failed && `${failed} failed`, out && `${out} signed out`].filter(Boolean).join(", ")}</span>}
    >
      <div className="max-h-60 overflow-y-auto">
        {servers.map((s) => (
          <div key={s.name} className="mb-2 last:mb-0">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 flex-1 break-words">{s.name}</span>
              {s.state === "signed out" && canSignIn(s.name) && (
                <button
                  onClick={() => onSignIn(s.name)}
                  disabled={busy}
                  aria-label={`Sign in to ${s.name}`}
                  className="shrink-0 rounded-sm border border-edge px-2 py-0.5 hover:bg-edge disabled:cursor-default disabled:text-muted disabled:hover:bg-transparent"
                >
                  Sign in
                </button>
              )}
              <button
                onClick={() => onDrop(s.name)}
                aria-label={`Turn off ${s.name} in this project`}
                className="shrink-0 rounded-sm border border-edge px-2 py-0.5 hover:bg-edge"
              >
                Turn off
              </button>
            </div>
            <div className="text-muted">{s.state === "failed" ? "Did not start, or could not be reached." : canSignIn(s.name) ? "Not signed in." : "Not signed in. Sign in from your own terminal, with claude mcp login."}</div>
          </div>
        ))}
      </div>
      <p className="mt-2 text-muted">As of the last message. The agent works without these, and tries them again on the next one. Turn off leaves one out of this project; Settings, Coding, Project scripts, brings it back.</p>
    </Meter>
  );
}
