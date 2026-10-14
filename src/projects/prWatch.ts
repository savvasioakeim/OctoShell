// "Watch PRs for me" (Settings → Workspace). Every PR a tab's agent opened, or
// was told about in a message, gets a `gh pr view` now and then. When one is
// approved or its checks finish, the tab gets ONE new turn saying so, so an
// agent can end its turn and stop sleeping on a monitor while it waits.
//
// A PR's first answer is only a baseline: a PR that was already approved when
// the tab first mentioned it starts nothing. After that, each change fires once.
// The watch ends when the PR is merged or closed, or its tab closes. Turning the
// setting off forgets every watch, so turning it back on starts from new baselines.

import type { Block, ShellController } from "../shell/ShellController";
import { settingsStore } from "../settings/settingsStore";
import { capture } from "../util/capture";
import { debugOverrides } from "../util/debugOverrides";
import { prWatchScript } from "../platform/shellScripts";

export interface PrWatchTab {
  id: string;
  controller: ShellController;
}

/** One watched PR, as the test bridge's `state` shows it. */
export interface PrWatch {
  /** What gh is asked about: a PR URL, or a number in `cwd`'s repository. */
  ref: string;
  /** The tab's folder when the PR was found. A number keeps meaning that
   *  repository's PR even after the tab moves to another one. */
  cwd: string;
  /** gh's own URL for it, once a poll has answered. */
  url: string | null;
  number: number | null;
  /** Unset until the first answer, which is only the baseline. */
  approved: boolean | null;
  checksPending: boolean | null;
  /** The finished check runs at the last answer, one key per run, so a check
   *  that starts and finishes between two polls still counts as new. */
  checksDone: string[] | null;
  /** News waiting for the tab's agent to be free. */
  due: string[];
  /** Turns this watch has started. */
  fired: number;
  /** Polls in a row that got no PR back. */
  misses: number;
}

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const PR_URL_ONE = /^https:\/\//;
/** "PR #12", "PR 12", "pull request #12" in a message to the agent. */
const PR_NUMBER = /\b(?:PR|pull request)\s*#?(\d+)\b/gi;
/** A ref that never answered is dropped after this many tries: it was most
 *  likely a number that isn't a PR in that folder. */
const MAX_MISSES = 3;

const watched = new Map<string, { seen: WeakSet<Block>; list: PrWatch[] }>();

/** Every tab's watched PRs, for the test bridge. */
export function prWatchState(tabId: string): PrWatch[] {
  return watched.get(tabId)?.list ?? [];
}

/** The PRs one block points at. A user message counts by URL or by "PR #n"; an
 *  agent's tool call only when it was a `gh pr create` that printed the URL. */
function refsIn(b: Block): string[] {
  if (b.kind === "agentText" && b.role === "user") {
    // "PR 7" next to a URL may be the same PR or another repository's: the poll
    // finds out, and drops the second watch of one PR.
    const urls = b.text.match(PR_URL) ?? [];
    const numbers = [...b.text.replace(PR_URL, "").matchAll(PR_NUMBER)].map((m) => m[1]);
    return [...urls, ...numbers];
  }
  if (b.kind === "agentTool" && !b.isError && b.toolInput.includes("gh pr create")) {
    return b.result?.match(PR_URL) ?? [];
  }
  return [];
}

/** A block is read once it can no longer change: a tool call only after its result. */
function settled(b: Block): boolean {
  return b.kind !== "agentTool" || b.status !== "running";
}

function scan(t: PrWatchTab) {
  let w = watched.get(t.id);
  if (!w) watched.set(t.id, (w = { seen: new WeakSet(), list: [] }));
  const cwd = t.controller.getCwd();
  for (const b of t.controller.getBlocks()) {
    if (w.seen.has(b) || !settled(b)) continue;
    w.seen.add(b);
    for (const ref of refsIn(b)) {
      // A URL is one PR anywhere; a number is one PR per folder.
      const known = w.list.some((p) => (PR_URL_ONE.test(ref) ? p.ref === ref || p.url === ref : p.ref === ref && p.cwd === cwd));
      if (known) continue;
      w.list.push({ ref, cwd, url: null, number: null, approved: null, checksPending: null, checksDone: null, due: [], fired: 0, misses: 0 });
    }
  }
}

/** A check run (`name`, `status`, `conclusion`) or a commit status (`context`, `state`). */
interface GhCheck {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  startedAt?: string;
  completedAt?: string;
}

interface GhPrView {
  number: number;
  url: string;
  state: string;
  reviewDecision: string | null;
  statusCheckRollup: GhCheck[] | null;
}

/** A check run is done at COMPLETED; a commit status at anything but PENDING/EXPECTED. */
function checkDone(c: GhCheck): boolean {
  return c.status !== undefined ? c.status === "COMPLETED" : c.state !== "PENDING" && c.state !== "EXPECTED";
}

/** One run of one check: a re-run after a push has a new time, so it counts again. */
function checkKey(c: GhCheck): string {
  return `${c.name ?? c.context ?? ""}@${c.completedAt ?? c.startedAt ?? ""}`;
}

function checkFailed(c: GhCheck): boolean {
  const r = c.conclusion ?? c.state ?? "";
  return ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(r);
}

/** Ask gh about one PR and note what changed since the last answer. Once gh
 *  has named it, the URL is what gets asked, from the folder it was found in. */
async function poll(w: PrWatch, list: PrWatch[]): Promise<"keep" | "drop"> {
  let pr: GhPrView;
  try {
    const out = await capture(w.cwd, prWatchScript(w.url ?? w.ref));
    pr = JSON.parse(out.stdout);
  } catch {
    // Once a PR has answered, a failure is gh or the network having a bad
    // minute, and the next poll tries again.
    return w.url === null && ++w.misses >= MAX_MISSES ? "drop" : "keep";
  }
  w.misses = 0;
  // Two refs for one PR (its number, then its URL): the first keeps watching.
  if (w.url === null && list.some((p) => p !== w && p.url === pr.url)) return "drop";
  w.url = pr.url;
  w.number = pr.number;
  if (pr.state === "MERGED" || pr.state === "CLOSED") return "drop";

  const checks = pr.statusCheckRollup ?? [];
  const approved = pr.reviewDecision === "APPROVED";
  const pending = checks.some((c) => !checkDone(c));
  const done = checks.filter(checkDone).map(checkKey);
  const news: string[] = [];
  if (w.approved === false && approved) news.push("was approved");
  // Every check finished, and at least one of them since the last answer.
  if (w.checksDone && !pending && done.some((k) => !w.checksDone!.includes(k))) {
    const failed = checks.filter(checkFailed).map((c) => c.name || c.context || "a check");
    news.push(
      failed.length
        ? `finished its checks: ${failed.length} of ${checks.length} failed (${failed.join(", ")})`
        : `finished its checks: all ${checks.length} passed`,
    );
  }
  w.approved = approved;
  w.checksPending = pending;
  w.checksDone = done;
  for (const n of news) if (!w.due.includes(n)) w.due.push(n);
  return "keep";
}

/** Start the turn for any PR with news, once the tab's agent is free. Several
 *  PRs with news at once share the one turn. */
function deliver(t: PrWatchTab) {
  const w = watched.get(t.id);
  const ready = w?.list.filter((p) => p.due.length) ?? [];
  if (!ready.length || !settingsStore.getSnapshot().workspace.watchPrs) return;
  const s = t.controller.getSnapshot();
  if (s.agentBusy || s.agentHalt || s.agentNeedsInput) return;
  const lines = ready.map((p) => `PR #${p.number} (${p.url}) ${p.due.join(", and ")}.`);
  const text = `${lines.join("\n")}\nOctoShell was watching it for you. Continue with whatever was waiting on it.`;
  if (!t.controller.runAgent(text)) return;
  // This message names PRs already on the list: it isn't news to watch.
  for (const b of t.controller.getBlocks()) if (b.kind === "agentText" && b.role === "user" && b.text === text) w!.seen.add(b);
  for (const p of ready) {
    p.due = [];
    p.fired += 1;
  }
}

/** Run the watcher for as long as the app is open. Returns the cleanup. */
export function startPrWatch(getTabs: () => PrWatchTab[]): () => void {
  let polling = false;
  let last = 0;
  const on = () => settingsStore.getSnapshot().workspace.watchPrs;
  const tick = async () => {
    // Off forgets everything, news not yet delivered included.
    if (!on()) {
      watched.clear();
      return;
    }
    const tabs = getTabs();
    for (const id of watched.keys()) if (!tabs.some((t) => t.id === id)) watched.delete(id);
    for (const t of tabs) {
      scan(t);
      deliver(t);
    }
    // Two minutes: an approval isn't urgent to the second, and each watched PR
    // costs one gh call per poll. Checked every 5 s against that, so a test's
    // `debug_set prWatchMs` applies at once.
    if (polling || Date.now() - last < (debugOverrides.prWatchMs ?? 120_000)) return;
    polling = true;
    last = Date.now();
    try {
      // One at a time, so a tab with many PRs never starts a burst of gh.
      // The setting can go off while gh is answering: check it again after
      // each answer, so nothing is delivered once it's off.
      for (const t of tabs) {
        const w = watched.get(t.id);
        if (!w) continue;
        for (const p of [...w.list]) {
          const kept = await poll(p, w.list);
          if (!on() || watched.get(t.id) !== w) break;
          if (kept === "drop") w.list = w.list.filter((x) => x !== p);
        }
        if (!on()) {
          watched.clear();
          return;
        }
        if (watched.get(t.id) === w) deliver(t);
      }
    } finally {
      polling = false;
    }
  };
  const iv = setInterval(() => void tick(), 5000);
  return () => clearInterval(iv);
}
