// What a task the orchestrator sends runs with: the model and effort it proposes for
// it, and an account that has room. Pure, so scripts/tests/taskChoice.test.mjs can run it.
import type { LimitWindow, PlanLimits } from "./planLimits";

/** For one task. Null keeps what the project has. A model of Codex has Codex do it. */
export interface TaskChoice {
  model: string | null;
  effort: string | null;
  why: string;
}

export interface Account {
  /** Its CLAUDE_CONFIG_DIR or CODEX_HOME, or null for the default login. */
  dir: string | null;
  name: string;
  limits: PlanLimits | null;
}

/** From here on a task would likely be cut off half way, so one with more room is better. */
const NEARLY_FULL = 95;
/** From here on the orchestrator is told, in steps of ten so that it is rarely news. */
const LITTLE_LEFT = 80;
/** Models that read less than the others, in tokens, with room left for the task. */
const READS_UP_TO: Record<string, number> = { haiku: 140_000 };

/** What the orchestrator wrote next to a task, if anything. */
export function readChoice(item: { model?: unknown; effort?: unknown; why?: unknown }): TaskChoice | undefined {
  const word = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null);
  const model = word(item.model);
  const effort = word(item.effort);
  if (!model && !effort) return undefined;
  return { model, effort, why: typeof item.why === "string" ? item.why.trim().replace(/\s+/g, " ").slice(0, 100) : "" };
}

/** Codex, on the model it picks itself. */
export const CODEX = "codex";

/** Whether a choice is for Codex, by one of the models it has. */
export function forCodex(c: TaskChoice | undefined, codexModels: readonly (string | null)[]): boolean {
  return !!c?.model && (c.model === CODEX || codexModels.includes(c.model));
}

/** The part of a choice that can run. `context` is how many tokens the agent's
 *  conversation holds: a model that cannot read them all would only fail. */
export function usable(c: TaskChoice, models: readonly (string | null)[], efforts: readonly (string | null)[], context: number): TaskChoice | null {
  const model = c.model && models.includes(c.model) && context <= (READS_UP_TO[c.model] ?? Infinity) ? c.model : null;
  const effort = c.effort && efforts.includes(c.effort) ? c.effort : null;
  // The effort was meant for the model that came with it.
  if ((c.model && !model) || (!model && !effort)) return null;
  return { model, effort, why: c.why };
}

const live = (w: LimitWindow | null | undefined, now: number) => (w && (w.resetsAt === null || w.resetsAt > now) ? w : null);
const windows = (l: PlanLimits | null, now: number) => [live(l?.session, now), live(l?.week, now)].filter((w): w is LimitWindow => !!w);
const used = (l: PlanLimits | null, now: number) => Math.max(0, ...windows(l, now).map((w) => w.used ?? 0));

/** When an account that is full has room again (epoch seconds), or null if it has
 *  room now. An account with no reading counts as having room. */
export function fullUntil(l: PlanLimits | null, now: number): number | null {
  const ends = windows(l, now).filter((w) => (w.used ?? 0) >= 100 && w.resetsAt !== null).map((w) => w.resetsAt!);
  if (l?.refusedUntil && l.refusedUntil > now) ends.push(l.refusedUntil);
  return ends.length ? Math.max(...ends) : null;
}

/** The account for the next task. It stays with the project's own while that has room,
 *  since the agent's conversation belongs to the account; then the one whose week would
 *  otherwise expire with the most left. When all are full, the time the first has room. */
export function pickAccount(own: Account, others: readonly Account[], now: number): { account: Account } | { until: number } {
  if (used(own.limits, now) < NEARLY_FULL && fullUntil(own.limits, now) === null) return { account: own };
  const score = (a: Account) => {
    const week = live(a.limits?.week, now);
    if (week?.used == null || week.resetsAt === null) return -1;
    return (100 - week.used) / Math.max(1, (week.resetsAt - now) / 3600);
  };
  const open = others.filter((a) => a.dir !== own.dir && fullUntil(a.limits, now) === null);
  const roomy = open.filter((a) => used(a.limits, now) < NEARLY_FULL).sort((a, b) => score(b) - score(a));
  if (roomy.length) return { account: roomy[0] };
  if (fullUntil(own.limits, now) === null) return { account: own };
  if (open.length) return { account: open[0] };
  return { until: Math.min(...[own, ...others].map((a) => fullUntil(a.limits, now) ?? Infinity)) };
}

/** What the orchestrator is told about Codex, when it may give it tasks. */
export function codexNote(l: PlanLimits | null, now: number): string {
  if (fullUntil(l, now) !== null) return "Codex limits: reached. Tasks for Codex wait until they reset.";
  const most = used(l, now);
  return most < LITTLE_LEFT ? "Codex limits: enough left." : `Codex limits: over ${Math.min(90, Math.floor(most / 10) * 10)}% used.`;
}

/** What the orchestrator is told about the plan. */
export function limitNote(l: PlanLimits | null, now: number): string {
  const most = used(l, now);
  if (most < LITTLE_LEFT) return "Plan limits: enough left.";
  return `Plan limits: over ${Math.min(90, Math.floor(most / 10) * 10)}% used. Prefer cheaper models until they reset.`;
}
