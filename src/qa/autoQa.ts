// Auto-QA (Settings, Review): a first pass over a manual-testing pass's QA tabs
// before a person looks. An agent turns each PR's points into checks a script
// can prove (HTTP status, page text, API responses, exit codes), and leaves
// anything about looks, feel or taste for a person. OctoShell then runs every
// check itself, so a tick stands on an exit code it saw, never on the agent's
// word. It ticks the proved points only and never marks a PR tested: that
// takes a person's Accept, or their tick on the last box.
//
// With the Done gate on, the project's Tests command runs first in the testing
// worktree, and a failure stops Auto-QA before any check.

import { settingsStore } from "../settings/settingsStore";
import { projectConfigStore, testCommandFor } from "../projects/projectConfig";
import { serviceStore } from "../services/serviceStore";
import { ReviewAgentController } from "../review/ReviewAgentController";
import { cancelCapture, capture } from "../util/capture";
import { itemId, itemPrefix, manualTests, noticesOf, type ManualPr, type ManualRun } from "./manualTesting";
import { showQaAutoQa, showQaNotices } from "./qaHost";
import type { AutoQaPoint } from "./qaTypes";

/** How long one check may run before it's stopped (and counts as failed). */
const CHECK_MS = 60_000;
/** How long the Done gate's Tests command may run. */
const GATE_MS = 10 * 60_000;
/** How long the agent may take to write the checks. */
const AGENT_MS = 20 * 60_000;
/** The end of a check's output kept as its evidence. */
const OUTPUT_CHARS = 1500;

/** Testing worktrees Auto-QA is working on, and the ones rebuilt meanwhile,
 *  which get a run of their own once the current one ends. */
const running = new Set<string>();
const queued = new Set<string>();

interface Answer {
  pr: number;
  point: number;
  check?: string;
  eyes?: string;
}

/** The checks from the agent's final message: the one fenced
 *  `octo-auto-qa` block. Null when it has none, or it doesn't parse. */
export function parseAutoQa(text: string): Answer[] | null {
  const m = text.match(/```octo-auto-qa\s*\n([\s\S]*?)```/i);
  if (!m) return null;
  try {
    const raw = JSON.parse(m[1]) as { points?: unknown };
    if (!Array.isArray(raw.points)) return null;
    return raw.points.flatMap((p): Answer[] => {
      if (!p || typeof p !== "object") return [];
      const { pr, point, check, eyes } = p as Record<string, unknown>;
      if (typeof pr !== "number" || typeof point !== "number") return [];
      return [
        {
          pr,
          point,
          check: typeof check === "string" && check.trim() ? check.trim() : undefined,
          eyes: typeof eyes === "string" ? eyes.trim() : undefined,
        },
      ];
    });
  } catch {
    return null;
  }
}

function buildPrompt(run: ManualRun, prs: ManualPr[], server: { dev: boolean; url?: string }): string {
  const { url } = server;
  const where = url
    ? `The project's dev server runs from this folder at ${url}. It may still be starting, so an HTTP check should retry for a few seconds (curl --retry 10 --retry-connrefused --retry-delay 1).`
    : server.dev
      ? "The project's dev server didn't start, so only checks that need no server can prove anything."
      : "No dev server runs for this pass, since the project has no Dev server command in Project scripts. Only checks that need no server can prove anything.";
  const list = prs
    .map((p) => [`#${p.number} ${p.title}`, ...p.points.map((pt, i) => `  ${i + 1}. ${pt}`)].join("\n"))
    .join("\n\n");
  return [
    `You are Auto-QA, the first pass of a manual test. The pull requests below are merged together in this folder (${run.worktree}, branch ${run.branch}). ${where}`,
    "",
    "For each numbered point, decide whether a script can prove it for certain. If it can, write ONE shell command (sh) that exits 0 only when the point holds and non-zero when it doesn't. OctoShell runs each command itself in this folder, with a 60 second limit, and ticks the point only when it exits 0. A person reads its output as the evidence, so make it print what it found.",
    "",
    "Prefer direct checks:",
    "- HTTP status, e.g. `curl -s -o /dev/null -w '%{http_code}\\n' --max-time 10 <url> | tee /dev/stderr | grep -qx 200`",
    "- text in a page or an API response, e.g. `curl -s --max-time 10 <url> | grep -F 'the exact text'`",
    "- the exit code of a project script or test.",
    'Only when a point needs a page as a browser renders it (text that scripts add after load), a check may drive Brave with Playwright: `node <file>`, where the file sits under $TMPDIR, uses the project\'s own playwright package and launches chromium with executablePath "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser". If that isn\'t possible, leave the point for a person.',
    "",
    "Leave a point for a person when it's about how something looks or feels (layout, colours, spacing, motion, wording), when it's a matter of taste, when it's ambiguous, or when you aren't sure a check proves it. A wrong tick is worse than an empty box.",
    "",
    "You may read the code and run commands to write good checks. Don't edit, create or delete files in this folder, don't commit, and don't start or stop servers.",
    "",
    list,
    "",
    "End your reply with exactly one block that lists every point of every PR once, `check` for a command or `eyes` for why a person has to look:",
    "```octo-auto-qa",
    '{"points": [',
    '  {"pr": 12, "point": 1, "check": "<command>"},',
    '  {"pr": 12, "point": 2, "eyes": "<why a person has to look>"}',
    "]}",
    "```",
  ].join("\n");
}

/** Run Auto-QA on the PRs of a testing worktree's pass that it hasn't checked
 *  on their current head and nobody has tested yet. A call while a run is
 *  going on there (a rebuild) waits for it, then checks the newest pass. */
export async function runAutoQa(worktree: string): Promise<void> {
  const first = manualTests.get(worktree);
  if (!first) return;
  const key = first.worktree;
  if (running.has(key)) {
    queued.add(key);
    return;
  }
  if (!settingsStore.getSnapshot().reviewAgent.autoQa) return;
  const todo = first.prs.filter((p) => !p.auto && p.testedAt === null && p.points.length > 0);
  if (!todo.length) return;
  running.add(key);
  // Everything this run finds belongs to this build of the pass. A rebuild
  // (new merges, a moved head, an edited test plan) makes it stale: from then
  // on it writes nothing, and the queued run checks the new pass.
  const current = () => manualTests.get(worktree)?.builtAt === first.builtAt;
  const note = (state: NonNullable<ManualRun["autoQa"]>["state"], text: string) => {
    const run = manualTests.get(worktree);
    if (!run || !current()) return;
    const next = { ...run, autoQa: { state, note: text, at: Date.now() } };
    manualTests.put(next);
    showQaNotices(noticesOf(next), (id) => id.startsWith(itemPrefix(next)));
  };
  // A stale pass stops the script it's waiting on (the Tests command or a
  // check), so the queued run doesn't wait for it.
  let liveScript: string | null = null;
  const unsubStale = manualTests.subscribe(() => {
    if (liveScript && !current()) cancelCapture(liveScript);
  });
  const runScript = async (command: string, ms: number) => {
    if (!current()) return { stdout: "", stderr: "(cancelled)", code: null };
    const id = crypto.randomUUID();
    liveScript = id;
    try {
      return await capture(first.worktree, command, ms, id).catch((e) => ({ stdout: "", stderr: String(e), code: null }));
    } finally {
      liveScript = null;
    }
  };
  const points = todo.reduce((n, p) => n + p.points.length, 0);
  try {
    note("running", `Auto-QA is checking ${todo.length} PR${todo.length === 1 ? "" : "s"} (${points} point${points === 1 ? "" : "s"}).`);

    if (settingsStore.getSnapshot().reviewAgent.doneGate) {
      const gate = await testCommandFor(first.worktree);
      if (gate) {
        const r = await runScript(gate, GATE_MS);
        if (r.code !== 0) {
          const why = (r.stderr.trim() || r.stdout.trim()).split(/\r?\n/).pop() ?? "";
          note("stopped", `Auto-QA didn't run because the Done gate failed: ${gate} ${r.code === null ? "was stopped" : `exited ${r.code}`}${why ? `: ${why}` : ""}`);
          return;
        }
      }
    }
    if (!current()) return;

    const dev = (projectConfigStore.get(first.worktree).dev || projectConfigStore.get(first.repoRoot).dev || "").trim();
    let url: string | undefined;
    if (dev) {
      // The server stays up for the person's pass afterwards, like QA's own
      // "Start server", which reuses it.
      const svc = await serviceStore.start({ name: first.branch, cwd: first.worktree, command: dev, startedBy: "Auto-QA" });
      url = svc.url;
      // One started before this pass was built still runs the code from before
      // its merges, and would answer for code that isn't there any more.
      const startedAt = serviceStore.getSnapshot().find((e) => e.id === svc.id)?.startedAt ?? 0;
      if (svc.reused && startedAt < first.builtAt) {
        // Refused (another checkout's server holds the port): the old one still
        // runs, so it has no URL worth checking.
        const { refused } = await serviceStore.restart(svc.id);
        url = refused ? undefined : serviceStore.getSnapshot().find((e) => e.id === svc.id)?.url;
      }
      // Only check a server that stayed up: one that died on start leaves its
      // URL to whatever else answers there, and that would pass for proof.
      if (url && !(await serviceStore.waitUp(svc.id))) url = undefined;
      else if (url) url = serviceStore.getSnapshot().find((e) => e.id === svc.id)?.url ?? url;
    }
    if (!current()) return;

    const agent = new ReviewAgentController(`autoqa:${crypto.randomUUID()}`);
    let answers: Answer[] | null = null;
    try {
      const started = await agent.start({ contextPrompt: "Auto-QA", prompt: buildPrompt(first, todo, { dev: !!dev, url }), cwd: first.worktree });
      // A rebuild while it started came before the listener below: stop it now,
      // or the queued run waits on it for the full AGENT_MS.
      if (!current()) {
        agent.cancel();
        return;
      }
      if (started) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => agent.cancel(), AGENT_MS);
          // A rebuild while it thinks makes its answer worthless: stop it.
          const unsubPass = manualTests.subscribe(() => {
            if (!current()) agent.cancel();
          });
          const end = () => {
            clearTimeout(timer);
            unsub();
            unsubPass();
            resolve();
          };
          const unsub = agent.subscribe(() => {
            if (!agent.getSnapshot().busy) end();
          });
          if (!agent.getSnapshot().busy) end();
        });
      }
      if (!current()) return;
      const text = agent.lastAssistantText();
      answers = parseAutoQa(text);
      if (!answers) {
        const why = text.startsWith("⚠️") ? text.replace(/^⚠️\s*Review agent error:\s*/, "") : "its answer had no list of checks";
        note("stopped", `Auto-QA stopped before checking anything: ${why.split(/\r?\n/)[0]}`);
        return;
      }
    } finally {
      agent.close();
      agent.dispose();
    }

    let proved = 0;
    for (const pr of todo) {
      if (!current()) return;
      const auto: AutoQaPoint[] = [];
      for (let i = 0; i < pr.points.length; i++) {
        if (!current()) return;
        const a = answers.find((x) => x.pr === pr.number && x.point === i + 1);
        if (!a?.check) {
          auto.push({ state: "eyes", why: a?.eyes || "Auto-QA gave no check for this point." });
          continue;
        }
        const r = await runScript(a.check, CHECK_MS);
        const out = `${r.stdout}${r.stderr}`.trim();
        auto.push({
          state: r.code === 0 ? "proved" : "failed",
          command: a.check,
          code: r.code,
          output: out.length > OUTPUT_CHARS ? `…${out.slice(-OUTPUT_CHARS)}` : out,
        });
      }
      // Only onto the points the checks were written for, on the head and the
      // build they ran against.
      const live = manualTests.get(worktree)?.prs.find((p) => p.number === pr.number && p.sha === pr.sha);
      if (!current() || !live || live.points.join("\n") !== pr.points.join("\n")) return;
      const saved = manualTests.editPr(first.worktree, pr.number, pr.sha, (p) => ({
        ...p,
        auto,
        checked: p.points.map((_, i) => !!p.checked[i] || auto[i]?.state === "proved"),
      }));
      const run = manualTests.get(first.worktree);
      if (!saved || !run) continue;
      proved += auto.filter((x) => x.state === "proved").length;
      showQaAutoQa({ id: itemId(run, saved), auto, checked: saved.checked });
    }
    note(
      "done",
      proved
        ? `Auto-QA proved ${proved} of ${points} point${points === 1 ? "" : "s"} and ticked ${proved === 1 ? "it" : "them"}. The rest are yours, and each one says why.`
        : `Auto-QA couldn't prove any of the ${points} point${points === 1 ? "" : "s"}, so they're all yours. Each one says why.`,
    );
  } catch (e) {
    note("stopped", `Auto-QA stopped: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    unsubStale();
    running.delete(key);
    if (queued.delete(key)) void runAutoQa(worktree);
  }
}
