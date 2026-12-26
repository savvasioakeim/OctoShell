// How much of a subscription is used up: the 5-hour and the weekly window. The
// Claude CLI reports both during every turn (`rate_limit_event`), so nothing is
// polled and no credential is read. The limit belongs to the account, not to the
// tab, so tabs on one account share the newest reading. Pure, so
// scripts/tests/planLimits.test.mjs can run it.

export interface LimitWindow {
  /** Whole percent used, or null when the CLI only says when it resets. */
  used: number | null;
  /** Epoch seconds, or null. */
  resetsAt: number | null;
}
export interface PlanLimits {
  session: LimitWindow | null;
  week: LimitWindow | null;
  /** A turn was refused for a limit, which may be one of a single model: until when. */
  refusedUntil?: number;
}

function toWindow(w: any): LimitWindow | null {
  if (!w || typeof w !== "object") return null;
  const used = typeof w.utilization === "number" ? Math.round(w.utilization * 100) : null;
  const resetsAt = typeof w.resetsAt === "number" ? w.resetsAt : null;
  return used === null && resetsAt === null ? null : { used, resetsAt };
}

/** The two windows in an event's `rate_limit_info`. A CLI from before
 *  `unifiedWindows` names just the window that is closest to its limit. */
export function parseLimits(info: any): PlanLimits | null {
  const all = info?.unifiedWindows;
  const type = String(info?.rateLimitType ?? "five_hour");
  const session = all ? toWindow(all.five_hour) : type === "five_hour" ? toWindow(info) : null;
  const week = all ? toWindow(all.seven_day) : type === "seven_day" ? toWindow(info) : null;
  const refusedUntil = info?.status === "rejected" && typeof info.resetsAt === "number" ? info.resetsAt : null;
  return session || week || refusedUntil ? { session, week, ...(refusedUntil && { refusedUntil }) } : null;
}

/** The same two windows, as `/usage` gives them. */
export function parseUsageReport(report: any): PlanLimits | null {
  const all = report?.rate_limits?.limits;
  if (!Array.isArray(all)) return null;
  const of = (kind: string): LimitWindow | null => {
    const w = all.find((x: any) => x?.kind === kind);
    if (typeof w?.percent !== "number") return null;
    const at = Date.parse(w.resets_at);
    return { used: Math.round(w.percent), resetsAt: Number.isNaN(at) ? null : at / 1000 };
  };
  const session = of("session");
  const week = of("weekly_all");
  return session || week ? { session, week } : null;
}

/** A window that has reset since the reading says nothing about now. */
export function current(l: PlanLimits | null, nowSec: number): PlanLimits | null {
  const live = (w: LimitWindow | null) => (w && (w.resetsAt === null || w.resetsAt > nowSec) ? w : null);
  const session = live(l?.session ?? null);
  const week = live(l?.week ?? null);
  return session || week ? { session, week } : null;
}

/** The window to show: the fuller one. On a tie the week, which takes longer to
 *  come back. */
export function tightest(l: PlanLimits): { label: "5h" | "week"; window: LimitWindow } {
  const { session, week } = l;
  const pickWeek = week && (!session || (week.used ?? -1) >= (session.used ?? -1));
  return pickWeek ? { label: "week", window: week } : { label: "5h", window: session! };
}

const readings = new Map<string, PlanLimits>();
const listeners = new Set<() => void>();

/** Which account a turn runs on. Sandboxed runs use the sandbox's own login,
 *  whatever profile the tab has. */
export function accountKey(configDir: string | null, sandboxed: boolean): string {
  return sandboxed ? "sandbox" : `dir:${configDir ?? ""}`;
}
export function noteLimits(account: string, l: PlanLimits): void {
  const old = readings.get(account);
  readings.set(account, { session: l.session ?? old?.session ?? null, week: l.week ?? old?.week ?? null, ...(l.refusedUntil && { refusedUntil: l.refusedUntil }) });
  listeners.forEach((fn) => fn());
}
export function limitsOf(account: string): PlanLimits | null {
  return readings.get(account) ?? null;
}
export function subscribeLimits(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
