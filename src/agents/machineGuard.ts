// When an agent turn may start: the parallel-agent cap, how many may be
// starting at once, and whether the machine has room (Settings → System,
// "Agents and machine load"). Pure, so node tests load it; agentQueue.ts does
// the waiting and the reads.

export type GuardMode = "off" | "responsive" | "custom";
export type Pressure = "normal" | "warn" | "critical";
export type SleepPolicy = "cold" | "coldThenWarm" | "never";

export interface GuardSettings {
  /** Off: no machine checks. Responsive: the defaults below. Custom: the user's. */
  guard: GuardMode;
  /** Agents in a turn at once. 0 is no limit. */
  cap: number;
  /** Agents starting at once (a new CLI and its MCP servers coming up). 0 is no limit. */
  burst: number;
  /** From this memory pressure on, new turns wait. */
  pressure: Exclude<Pressure, "normal">;
  /** New turns wait while the 1-minute load is over this many times the cores. */
  loadPerCore: number;
  /** New turns wait while less than this share of memory is free (%). */
  minFreePct: number;
  /** Which idle sessions are put to sleep when memory is short. */
  sleep: SleepPolicy;
}

export interface MachineLoad {
  pressure: Pressure;
  load1: number;
  cores: number;
  memAvailablePct: number;
}

/** What "Keep the machine responsive" means. */
export const RESPONSIVE: Pick<GuardSettings, "pressure" | "loadPerCore" | "minFreePct"> = {
  pressure: "warn",
  loadPerCore: 1.5,
  minFreePct: 10,
};

export const DEFAULT_GUARD: GuardSettings = { guard: "responsive", cap: 0, burst: 2, ...RESPONSIVE, sleep: "coldThenWarm" };

/** The thresholds in force: Responsive's, or the user's own. */
export function thresholds(s: GuardSettings): Pick<GuardSettings, "pressure" | "loadPerCore" | "minFreePct"> {
  return s.guard === "custom" ? { pressure: s.pressure, loadPerCore: s.loadPerCore, minFreePct: s.minFreePct } : RESPONSIVE;
}

const RANK: Record<Pressure, number> = { normal: 0, warn: 1, critical: 2 };

/** Why the machine has no room for another agent, in words, or null. */
export function machineBusy(s: GuardSettings, m: MachineLoad): string | null {
  if (s.guard === "off") return null;
  const t = thresholds(s);
  if (RANK[m.pressure] >= RANK[t.pressure]) return m.pressure === "critical" ? "memory is critically short" : "memory is under pressure";
  if (m.memAvailablePct < t.minFreePct) return `only ${Math.round(m.memAvailablePct)}% of memory is free`;
  if (m.cores > 0 && t.loadPerCore > 0 && m.load1 > m.cores * t.loadPerCore)
    return `load is ${m.load1.toFixed(1)} on ${m.cores} cores`;
  return null;
}

/** Whether the cap or the start burst holds a turn back, in words, or null. */
export function slotsFull(s: GuardSettings, running: number, starting: number): string | null {
  if (s.cap > 0 && running >= s.cap) return `${running} of ${s.cap} agents are working`;
  if (s.burst > 0 && starting >= s.burst) return `${starting} agents are starting`;
  return null;
}

export interface Idle {
  id: string;
  /** When its last request went out (ms), or null when it never sent one. */
  lastRequestAt: number | null;
  /** Its prompt cache's life: "1h", "5m", or null when not known (taken as 5m). */
  cacheTtl: "1h" | "5m" | null;
}

/** Idle sessions to put to sleep while memory is short, least recently used
 *  first. A cold one (its prompt cache already expired) costs nothing to wake.
 *  A warm one is only offered when memory is critical and the policy allows it. */
export function sleepOrder(s: GuardSettings, pressure: Pressure, idle: Idle[], now: number): string[] {
  if (s.sleep === "never" || pressure === "normal") return [];
  const ttl = (i: Idle) => (i.cacheTtl === "1h" ? 3_600_000 : 300_000);
  const cold = (i: Idle) => i.lastRequestAt === null || now - i.lastRequestAt >= ttl(i);
  const lru = (a: Idle, b: Idle) => (a.lastRequestAt ?? 0) - (b.lastRequestAt ?? 0);
  const out = idle.filter(cold).sort(lru);
  if (s.sleep === "coldThenWarm" && pressure === "critical") out.push(...idle.filter((i) => !cold(i)).sort(lru));
  return out.map((i) => i.id);
}

/** Settings as stored, with anything missing or out of range set to the default. */
export function readGuard(raw: Partial<GuardSettings> | undefined): GuardSettings {
  const r = raw ?? {};
  const num = (v: unknown, d: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
  const pick = <T extends string>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  return {
    guard: pick(r.guard, ["off", "responsive", "custom"] as const, DEFAULT_GUARD.guard),
    cap: Math.round(num(r.cap, DEFAULT_GUARD.cap, 0, 99)),
    burst: Math.round(num(r.burst, DEFAULT_GUARD.burst, 0, 99)),
    pressure: pick(r.pressure, ["warn", "critical"] as const, DEFAULT_GUARD.pressure),
    loadPerCore: num(r.loadPerCore, DEFAULT_GUARD.loadPerCore, 0, 16),
    minFreePct: num(r.minFreePct, DEFAULT_GUARD.minFreePct, 0, 90),
    sleep: pick(r.sleep, ["cold", "coldThenWarm", "never"] as const, DEFAULT_GUARD.sleep),
  };
}
