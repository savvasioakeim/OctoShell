/** How much of each account's allowance is left, next to the agents spending it.
 *
 *  One row per account from Settings → Accounts: the rolling 5-hour window and
 *  the weekly one, each with a bar and when it resets. The numbers come from the
 *  same places the vendors' own tools read (see `usage.rs`), live for both.
 *
 *  Polls only while this pane is open and the window has focus, and not often:
 *  the Claude endpoint rate-limits, and a reset time an hour away does not need
 *  second-by-second accuracy. The countdowns tick locally in between. */

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { accountKind, useSettings, type Profile } from "../settings/settingsStore";

interface UsageWindow {
  usedPercent: number;
  resetsAt: number | null;
}
interface Usage {
  session: UsageWindow | null;
  week: UsageWindow | null;
  observedAt: number | null;
  error: string | null;
  plan: string | null;
  freeResets: number | null;
}

/** How often to ask again. Claude's endpoint answers 429 when hammered, and each
 *  Codex read starts a short-lived `codex app-server`. */
const POLL_MS = 3 * 60_000;

function fmtIn(epochSec: number | null, now: number): string {
  if (!epochSec) return "";
  const s = Math.max(0, Math.round(epochSec - now / 1000));
  if (s === 0) return "resets now";
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `resets in ${d}d ${h}h`;
  if (h > 0) return `resets in ${h}h ${m}m`;
  return `resets in ${m}m`;
}

/** Green until 75%, amber to 90%, red after: the same scale as the machine meters. */
function colorFor(pct: number): string {
  if (pct >= 90) return "#f87171";
  if (pct >= 75) return "#fbbf24";
  return "#34d399";
}

function Bar({ label, w, now, missing }: { label: string; w: UsageWindow | null; now: number; missing: string }) {
  if (!w) {
    return (
      <div className="flex items-baseline gap-2 text-[11px]">
        <span className="w-12 shrink-0 text-muted">{label}</span>
        <span className="text-muted/70">{missing}</span>
      </div>
    );
  }
  const color = colorFor(w.usedPercent);
  return (
    <div>
      <div className="flex items-baseline gap-2 text-[11px]">
        <span className="w-12 shrink-0 text-muted">{label}</span>
        <span className="font-medium tabular-nums" style={{ color }}>
          {Math.round(w.usedPercent)}%
        </span>
        <span className="ml-auto truncate text-[10px] text-muted/80">{fmtIn(w.resetsAt, now)}</span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-edge">
        <div
          className="h-full rounded-full transition-[width] duration-500"
          style={{ width: `${Math.min(100, Math.max(0, w.usedPercent))}%`, background: color }}
        />
      </div>
    </div>
  );
}

function fetchUsage(p: Profile): Promise<Usage> {
  return accountKind(p) === "codex"
    ? invoke<Usage>("codex_usage", { codexHome: p.configDir })
    : invoke<Usage>("claude_usage", { configDir: p.configDir });
}

export function UsagePane({ height }: { height: number }) {
  const { profiles } = useSettings();
  const [usage, setUsage] = useState<Record<string, Usage>>({});
  const [now, setNow] = useState(() => Date.now());

  // The accounts' identity, so adding or removing one refetches straight away.
  const key = profiles.map((p) => `${p.id}:${p.configDir}:${p.provider ?? ""}`).join("|");

  useEffect(() => {
    let live = true;
    const load = () => {
      if (!document.hasFocus()) return;
      for (const p of profiles) {
        void fetchUsage(p)
          .catch((e): Usage => ({ session: null, week: null, observedAt: null, error: String(e), plan: null, freeResets: null }))
          .then((u) => live && setUsage((prev) => ({ ...prev, [p.id]: u })));
      }
    };
    load();
    const poll = setInterval(load, POLL_MS);
    // Coming back to the window is when you look: refresh then too.
    window.addEventListener("focus", load);
    return () => {
      live = false;
      clearInterval(poll);
      window.removeEventListener("focus", load);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const ordered = [...profiles].sort((a, b) => accountKind(a).localeCompare(accountKind(b)) || a.name.localeCompare(b.name));

  return (
    <div className="space-y-2 overflow-y-auto pr-0.5" style={{ height }}>
      {ordered.length === 0 && (
        <div className="px-1.5 py-2 text-[11px] text-muted">
          No accounts yet. Add them in Settings → Profiles &amp; AI → Accounts.
        </div>
      )}
      {ordered.map((p) => {
        const u = usage[p.id];
        const kind = accountKind(p);
        return (
          <div key={p.id} className="rounded border border-edge/70 px-1.5 py-1.5">
            <div className="mb-1 flex items-center gap-1.5 text-[11px]">
              <span className="rounded bg-edge px-1 text-[9px] uppercase tracking-wider text-muted">{kind}</span>
              <span className="truncate font-medium text-gray-200" title={p.configDir}>{p.name}</span>
              {p.autoAllowed === false && (
                <span className="text-[10px] text-muted/80" title="Automatic dispatch will not pick this account">· not for auto</span>
              )}
              {u?.plan && <span className="ml-auto shrink-0 text-[10px] capitalize text-muted/80">{u.plan}</span>}
            </div>
            {!u && <div className="text-[11px] text-muted">Reading…</div>}
            {u?.error && <div className="text-[11px] leading-snug text-amber-300/90">{u.error}</div>}
            {u && !u.error && (
              <div className="space-y-1.5">
                {/* A plan with no 5-hour window (Codex Pro) reports only the week. */}
                <Bar label="Session" w={u.session} now={now} missing={u.week ? "no 5-hour limit on this plan" : "no data"} />
                <Bar label="Week" w={u.week} now={now} missing="no data" />
                {u.freeResets ? (
                  <div className="text-[10px] text-emerald-300/90">
                    {u.freeResets} free full reset{u.freeResets > 1 ? "s" : ""} available (use it from Codex)
                  </div>
                ) : null}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
