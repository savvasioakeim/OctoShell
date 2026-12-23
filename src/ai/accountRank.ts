// Which account does the next piece of work, best first. Pure: no stores and no
// Tauri, so scripts/tests/accountRank.test.mjs can run it. dispatchChoice.ts feeds
// it the settings and the latest readings.
//
// Within one provider the score is
//   percent left this week x account size / hours to the weekly reset x weight
// so an allowance that is about to expire gets spent first, and 10% of a big plan
// counts for more than 10% of a small one. Percentages are never compared across
// vendors: provider choice is the orchestrator's, by stated reason.

export interface RankWindow {
  usedPercent: number;
  /** Epoch seconds. */
  resetsAt: number | null;
}

export interface RankUsage {
  session: RankWindow | null;
  week: RankWindow | null;
  error: string | null;
  plan: string | null;
}

export interface RankProfile {
  id: string;
  /** Absent = Claude, as on profiles saved before Codex accounts existed. */
  provider?: "claude" | "codex";
  name: string;
  configDir: string;
  autoAllowed?: boolean;
  size?: number | null;
  weight?: number | null;
  maxUsedPercent?: number | null;
}

/** A week: what a window that has already rolled over has ahead of it. */
const WEEK_HOURS = 168;
/** Below an hour the score would race to infinity on a few minutes' difference. */
const MIN_HOURS = 1;
/** Used percent at which the account has nothing left. */
const AT_LIMIT = 100;

/** What the plan name suggests, on each vendor's own scale. Only a starting
 *  value: plans change, so the per-account size in Settings overrides it. A plan
 *  named with its multiple ("max 20x") says so itself. */
const PLAN_SIZES: Record<"claude" | "codex", Record<string, number>> = {
  claude: { free: 0.25, pro: 1, max: 5, team: 1, enterprise: 1 },
  codex: { free: 0.25, plus: 1, team: 1, business: 1, edu: 1, enterprise: 1, prolite: 5, pro: 10 },
};

export function sizeFromPlan(kind: "claude" | "codex", plan: string | null | undefined): number {
  const p = plan?.trim().toLowerCase();
  if (!p) return 1;
  const multiple = /(\d+(?:\.\d+)?)\s*x\b/.exec(p);
  if (multiple) return Number(multiple[1]);
  return PLAN_SIZES[kind][p] ?? 1;
}

/** The size in force: the user's if it's a usable number, else the plan's. */
export function accountSize(p: RankProfile, usage: RankUsage | null | undefined): number {
  return typeof p.size === "number" && p.size > 0 ? p.size : sizeFromPlan(p.provider ?? "claude", usage?.plan);
}

/** A window's used percent now: one whose reset has passed has started over. */
export function windowUsed(w: RankWindow | null | undefined, nowSec: number): number | null {
  if (!w) return null;
  return w.resetsAt !== null && w.resetsAt <= nowSec ? 0 : w.usedPercent;
}

/** The fuller of the two windows, or null with no reading. */
export function fullestUsed(u: RankUsage | null | undefined, nowSec: number): number | null {
  if (!u || u.error) return null;
  const ws = [windowUsed(u.session, nowSec), windowUsed(u.week, nowSec)].filter((x): x is number => x !== null);
  return ws.length ? Math.max(...ws) : null;
}

/** The custom weight as a factor: +1 halves the score (spare this account), -1
 *  doubles it (drain it first), 0 or unset changes nothing. */
function weightFactor(weight: number | null | undefined): number {
  return Number.isFinite(weight) ? 2 ** -(weight as number) : 1;
}

/** The account's score, or null when there is no weekly reading with a reset
 *  time to score. */
export function scoreAccount(p: RankProfile, u: RankUsage | null | undefined, nowSec: number): number | null {
  const week = u && !u.error ? u.week : null;
  if (!week || week.resetsAt === null) return null;
  const left = Math.max(0, 100 - (windowUsed(week, nowSec) ?? 0));
  const hours = week.resetsAt <= nowSec ? WEEK_HOURS : Math.max(MIN_HOURS, (week.resetsAt - nowSec) / 3600);
  return (left * accountSize(p, u) * weightFactor(p.weight)) / hours;
}

/** May new work go here? Only a full account or one past a cap the user set is
 *  skipped. An unknown reading never excludes: a failed read must not take an
 *  account out of rotation. */
export function hasRoom(p: RankProfile, u: RankUsage | null | undefined, globalCap: number | null, nowSec: number): boolean {
  const used = fullestUsed(u, nowSec);
  if (used === null) return true;
  return used < Math.min(p.maxUsedPercent ?? globalCap ?? AT_LIMIT, AT_LIMIT);
}

/** Allowed accounts with room, best first: scored by score, then readings with
 *  no reset time by least used, then no reading at all. */
export function rankProfiles<P extends RankProfile>(
  profiles: readonly P[],
  usageOf: (p: P) => RankUsage | null | undefined,
  opts: { cap: number | null; except?: readonly (string | null)[]; nowSec: number },
): P[] {
  const { cap, except = [], nowSec } = opts;
  const order = (x: { score: number | null; used: number | null }) => (x.score !== null ? 0 : x.used !== null ? 1 : 2);
  return profiles
    .filter((p) => p.autoAllowed !== false && !except.includes(p.configDir) && hasRoom(p, usageOf(p), cap, nowSec))
    .map((p) => ({ p, score: scoreAccount(p, usageOf(p), nowSec), used: fullestUsed(usageOf(p), nowSec) }))
    .sort((a, b) => order(a) - order(b) || (b.score ?? 0) - (a.score ?? 0) || (a.used ?? 0) - (b.used ?? 0))
    .map((x) => x.p);
}

/** The account a dispatch gets: the one it named if that one is usable, else
 *  the best. Null when nothing is usable, and the tab keeps what it has. */
export function pickAccount<P extends RankProfile>(ranked: readonly P[], named: string | null | undefined): P | null {
  const n = named?.toLowerCase();
  return (n ? ranked.find((p) => p.name.toLowerCase() === n || p.id === named) : undefined) ?? ranked[0] ?? null;
}

/** The soonest reset that would give one of these accounts room again, or null
 *  when no reading says. For a task waiting because every account is full. */
export function soonestRoom<P extends RankProfile>(
  profiles: readonly P[],
  usageOf: (p: P) => RankUsage | null | undefined,
  cap: number | null,
  nowSec: number,
): number | null {
  const resets: number[] = [];
  for (const p of profiles) {
    if (p.autoAllowed === false) continue;
    const u = usageOf(p);
    if (!u || u.error) continue;
    const limit = Math.min(p.maxUsedPercent ?? cap ?? AT_LIMIT, AT_LIMIT);
    // Room comes only once every blocking window has reset, so the last of them.
    const blocking = [u.session, u.week].filter((w): w is RankWindow => !!w && (windowUsed(w, nowSec) ?? 0) >= limit);
    if (blocking.length && blocking.every((w) => w.resetsAt !== null)) {
      resets.push(Math.max(...blocking.map((w) => w.resetsAt as number)));
    }
  }
  return resets.length ? Math.min(...resets) : null;
}

function fmtLeft(resetsAt: number, nowSec: number): string {
  const hours = (resetsAt - nowSec) / 3600;
  if (hours >= 48) return `${Math.round(hours / 24)}d`;
  return hours >= 1 ? `${Math.round(hours)}h` : `${Math.max(1, Math.round(hours * 60))}m`;
}

/** One account's reading for the orchestrator's prompt. */
export function describeUsage(u: RankUsage | null | undefined, nowSec: number): string {
  if (!u || u.error) return "usage unknown";
  const part = (w: RankWindow | null, name: string) => {
    if (!w) return "";
    const used = Math.round(windowUsed(w, nowSec) ?? 0);
    const reset = w.resetsAt === null ? "reset time unknown" : w.resetsAt <= nowSec ? "just reset" : `resets in ${fmtLeft(w.resetsAt, nowSec)}`;
    return `${name} ${used}% used, ${reset}`;
  };
  return [part(u.week, "week"), part(u.session, "5h")].filter(Boolean).join("; ") || "usage unknown";
}

/** Did this turn stop on a limit that no message named? `certain` is a rejection
 *  the CLI reported, on a turn that shows it. `check` asks for the account's
 *  reading before deciding: a failed turn, one that said nothing, or a short
 *  final line in the words of a limit. Null is an ordinary end of turn. */
export function limitEvidence(i: { failed: boolean; rejected: boolean; text: string | null; limitWords: boolean }): "certain" | "check" | null {
  const short = !i.text || i.text.length < 300;
  if (i.rejected && (i.failed || short)) return "certain";
  if (i.failed || !i.text || (short && i.limitWords)) return "check";
  return null;
}

/** Stored settings before no-cap-by-default all hold the old default of 85, saved
 *  whether or not anyone chose it. Clear that once; any other number was a
 *  choice, and so is an 85 set after this ran. */
export function migrateDispatchCap<T extends { maxUsedPercent?: number | null }>(saved: T, done: boolean): T {
  return !done && saved.maxUsedPercent === 85 ? { ...saved, maxUsedPercent: null } : saved;
}
