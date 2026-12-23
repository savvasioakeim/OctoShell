// The automated REVIEW AGENT for one session (option β: a dedicated, PTY-less
// store per coding session). It drives a second agent — separate from the coding
// agent and the orchestrator — that vets the coding agent's diff (with the
// orchestrator's task context) BEFORE QA is offered. Its conversation is a small
// block feed the user can read and reply to from the project's Review view.
//
// It deliberately reuses the SAME backend as the coding agent (`agent_send` /
// `acp_send`, `agent://event` / `agent://done`) but under its own event id
// (`review:<sessionId>`), so its stream never collides with the coding agent's.
// It does NOT own a PTY or a shell — it is purely an agent conversation.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  acpCommandFor,
  acpSandboxCommandFor,
  isAcp,
  parseAgentLine,
  prepareOpencodeConfig,
  type AgentProvider,
} from "../agents/providers";
import { addDirsFor, projectConfigStore } from "../projects/projectConfig";
import { settingsStore } from "../settings/settingsStore";
import { headHashScript, prDiffScript, reviewDiffScript, reviewOverviewScript } from "../platform/shellScripts";
import type { Block } from "../shell/ShellController";
import { ownedImagePaths } from "../agents/toolImages";
import { captureOut } from "../util/capture";

/** A tiny pointer to where the change lives: the branch and the latest commit
 *  (hash + subject). The diff itself comes from {@link fetchReviewDiff}. Uses the
 *  existing `run_capture`, no backend change. Best-effort: "" on failure. */
export async function fetchReviewOverview(cwd: string, head?: string): Promise<string> {
  try {
    return await captureOut(cwd, reviewOverviewScript(head || undefined));
  } catch {
    return "";
  }
}

/** HEAD's full hash in `cwd`, "" when it isn't a repo or has no commit yet. */
export async function fetchHead(cwd: string): Promise<string> {
  try {
    const h = await captureOut(cwd, headHashScript());
    return /^[0-9a-f]{7,64}$/.test(h) ? h : "";
  } catch {
    return "";
  }
}

/** Per worktree: the HEAD the last review read up to, so the next one starts
 *  there. Seeded with HEAD when a dispatched turn starts and nothing is recorded
 *  yet ("" = the repo had no commit then). Shared by every tab on the folder, so
 *  one commit gets one review. */
const reviewBase = new Map<string, string>();

/** Per worktree: the chain of review passes, so two tabs finishing in the same
 *  folder decide one after the other and one commit starts one review. */
const selecting = new Map<string, Promise<unknown>>();

/** Run `fn` once every earlier pass for `cwd` has settled. */
function serial<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const next = (selecting.get(cwd) ?? Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  selecting.set(cwd, tail);
  void tail.then(() => {
    if (selecting.get(cwd) === tail) selecting.delete(cwd);
  });
  return next;
}

/** Record where reviews of `cwd` start from, unless something already is. */
export function seedReviewBase(cwd: string): Promise<void> {
  return serial(cwd, async () => {
    if (reviewBase.has(cwd)) return;
    reviewBase.set(cwd, await fetchHead(cwd));
  });
}

/** The revision one review pass reads. `head` is the fixed revision it reads up
 *  to ("" when the folder has no commit). `base` is where it reads from, null
 *  when there's nothing to diff against, and the review then reads `head`'s own
 *  commit. `moved` is HEAD past the base. */
export interface ReviewClaim {
  head: string;
  base: string | null;
  moved: boolean;
}

/** Run one review pass of `cwd` inside the folder's queue, from choosing the
 *  revision until `launch` says whether the review started. With `onlyIfNew`
 *  (the automatic pass) it runs only when HEAD moved since the last review, or
 *  the turn opened a PR (`pr`). A folder with no base yet gets one now and is due
 *  only on a PR, since nothing says which commits are new. The base moves to the
 *  claimed head, and back if the launch fails or throws, before the next pass in
 *  the queue looks at it. So no pass builds on a claim that may still fail. */
export function withReviewClaim(
  cwd: string,
  pr: string | null,
  onlyIfNew: boolean,
  launch: (claim: ReviewClaim) => Promise<boolean>,
): Promise<void> {
  return serial(cwd, async () => {
    const head = await fetchHead(cwd);
    const known = reviewBase.get(cwd);
    const moved = known !== undefined && !!head && head !== known;
    if (known === undefined) reviewBase.set(cwd, head);
    if (onlyIfNew && !moved && !pr) return;
    const prior = known ?? head;
    if (head) reviewBase.set(cwd, head);
    let started = false;
    try {
      started = await launch({ head, base: moved && known ? known : null, moved });
    } finally {
      if (!started) reviewBase.set(cwd, prior);
    }
  });
}

/** The PR a turn opened: a `gh pr create` tool call that succeeded and printed
 *  the PR's URL. Only blocks from `since` (the turn's start) on count. */
export function openedPr(blocks: Block[], since: number): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.startedAt < since) break;
    if (b.kind !== "agentTool" || b.isError || !b.toolInput.includes("gh pr create")) continue;
    const m = b.result?.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/);
    if (m) return m[0];
  }
  return null;
}

/** Longest diff that goes into the prompt; past it the reviewer reads the rest
 *  with git. */
const DIFF_CAP = 60_000;

/** What the review reads, up to the claimed `head`: the commits since `base`, or
 *  `head`'s own commit when there is no base, or the PR's diff when HEAD didn't
 *  move. Best-effort: "" when git (or gh) gives nothing. */
export async function fetchReviewDiff(
  cwd: string,
  opts: { base: string | null; head: string; pr: string | null; moved: boolean },
): Promise<string> {
  const run = (cmd: string) => captureOut(cwd, cmd).catch(() => "");
  const head = opts.head || "HEAD";
  let diff = "";
  if (!opts.moved && opts.pr) diff = await run(prDiffScript(opts.pr));
  if (!diff && opts.base) diff = await run(reviewDiffScript(opts.base, head));
  if (!diff) diff = await run(reviewDiffScript(null, head));
  if (diff.length <= DIFF_CAP) return diff;
  return `${diff.slice(0, DIFF_CAP)}\n\n(The diff is cut here at ${DIFF_CAP} characters. Read the rest with git.)`;
}

/** The "light review" preset, with the review method from #35. The reviewer gets
 *  the diff in its prompt and runs no test suite, build or linter of its own: the
 *  coding agent already ran those, and a second run fights it for the machine.
 *
 *  The method asks for a behaviour review rather than a read of the wording,
 *  which is the difference between a reviewer that finds things and one that
 *  says the code looks fine. Two parts carry most of the weight: callers of
 *  anything the diff changes get read before it's called fine, and every finding
 *  has to come with a concrete trigger and a reason it isn't already covered. The
 *  second keeps the output from filling up with style notes and hypotheticals.
 *  Whole files are read only where the diff changes behaviour, so the light
 *  preset stays light.
 *
 *  The risk list is deliberately OctoShell's own, not a generic one: each entry
 *  is a class of bug this codebase has actually shipped. */
export function buildReviewPrompt(context: string, overview: string, diff: string): string {
  // A fence longer than any run of backticks inside the diff.
  let fence = "```";
  while (diff.includes(fence)) fence += "`";
  return [
    "You are a REVIEW AGENT, the last automated check before human QA. A coding agent just committed the task below in this worktree. Review it the way a senior engineer who did NOT write it would: judge what the code does, not how the diff reads.",
    "",
    "TASK (from the orchestrator):",
    context || "(no task context available)",
    "",
    overview || "(no branch or commit info)",
    "",
    "DIFF:",
    `${fence}diff`,
    diff || "(git gave no diff; read the latest commit yourself)",
    fence,
    "",
    "HOW TO REVIEW",
    "1. The diff above is the change; start from it. Focus on the commit(s) for THIS task, since the branch may carry unrelated prior work. Read the tests in it first, then the implementation.",
    "2. Judge behaviour, not wording. For any function, contract or exported signature the diff changes, find and read its callers before saying it's fine. Most real bugs here live at a call site the diff never shows.",
    "3. Read a whole file only where the diff changes behaviour and the hunk doesn't show enough to judge it. Leave renames, comments and copy changes at the diff.",
    "4. Treat the task above as the acceptance criteria. Decide for each part whether it is covered, missing, or something you could not verify.",
    "",
    "WHERE THIS CODEBASE ACTUALLY BREAKS: check these specifically when the change touches them.",
    "- State read outside a render: refs assigned during render, module stores, closures captured by an event handler. Ask whether a value could be one render stale when the handler fires, and whether two events arriving close together both read the same old value.",
    "- Tauri events and listeners: is every `listen` unlistened on unmount, can it register twice, and what happens when an event arrives for a window that is already closed?",
    "- Multiple windows: the main window and the QA window are separate webviews with separate capability files. A new plugin command needs its permission added to the right `src-tauri/capabilities/*.json`, or it fails only in the window nobody tested.",
    "- Persisted shape: settings and localStorage are read back on machines that upgraded from an older version. A renamed or newly required field has to tolerate what is already on disk.",
    "- Process and session lifecycle: spawned shells, PTYs and agent sessions that outlive their owner, a turn still in flight when something is cancelled or closed, resume after a dead session.",
    "- Windows paths: backslashes, spaces, and long paths. Anything that builds a path by string concatenation deserves a look.",
    "- Silent fallbacks: a backend that degrades instead of failing (a capture that returns black pixels, an API that exists but does nothing). If the change relies on a capability being present, ask how a failure would be noticed.",
    "",
    "CONCURRENCY: when the change has more than one `await` touching shared state, do this explicitly rather than by eye.",
    "- Write down the invariant that must stay true.",
    "- Split the flow into its reads and its writes.",
    "- Interleave two executions at every await point and look for a pair that breaks the invariant.",
    "- Do not assume an earlier check still holds after an await, and consider failure BETWEEN two writes: what is left behind?",
    "",
    "EVIDENCE BAR: for every finding, give all four.",
    "- the exact location (file and line),",
    "- a concrete input, sequence or interleaving that triggers it,",
    "- the real consequence for the user,",
    "- why it is not already prevented somewhere else.",
    "If you cannot supply those, say you suspect it rather than presenting it as a confirmed bug. Do not report style preferences, and do not report a hypothetical with no reachable path.",
    "",
    "TESTS: read any test the change adds and judge it by whether it reproduces the real failure: it must fail before the fix and pass after. For timing-dependent behaviour it needs a deterministic barrier or hook, not a sleep. A test that mocks the very behaviour it claims to prove is not evidence.",
    "",
    "RULES",
    "- Don't run tests, builds, linters or type checks, and don't start servers. The coding agent ran its own checks.",
    "- Don't edit files, commit or push, and don't run anything else that alters the repo or the machine.",
    "- Keep what you verified yourself separate from what the commit message or the code comments claim.",
    "",
    "DELIVER, in this order:",
    "- Blocking findings, worst first, each meeting the evidence bar above.",
    "- Non-blocking observations, kept short.",
    "- Acceptance criteria: covered / missing / unverified.",
    "- What you could not check, and why.",
    "",
    "When you are done, end your FINAL message with exactly one fenced block:",
    "```octo-review-verdict",
    '{"blocking": <true if there is a bug, regression, or incomplete/incorrect work that MUST be fixed before human QA, otherwise false>, "summary": "<one short line, your overall conclusion>"}',
    "```",
    "Emit that block once, as the very last thing in your final message. If the user replies with follow-up, address it and emit a fresh verdict block again at the end.",
    "On a follow-up pass after fixes, read the new diff with git (`git show HEAD`, `git diff`) and the callers again, since a fix often moves the problem rather than removing it. Then state, for each earlier finding, whether it is fixed or still open and what specifically shows that. What was found, how it was fixed and which test proves it is worth far more than a list of everything that was checked.",
  ].join("\n");
}

/** Extract the review agent's structured verdict from its final message, or null
 *  when none is present yet (treated as still-pending). */
export function parseVerdict(text: string): ReviewVerdict | null {
  const m = text.match(/```octo-review-verdict\s*\n([\s\S]*?)```/i);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1].trim());
    return { blocking: !!j.blocking, summary: typeof j.summary === "string" ? j.summary : "" };
  } catch {
    return null;
  }
}

/** The review agent's machine-readable conclusion. `blocking` gates QA: while any
 *  session's verdict is blocking (or still pending), the orchestrator isn't asked
 *  to offer QA. Filled by {@link parseVerdict} (Phase 4). */
export interface ReviewVerdict {
  blocking: boolean;
  summary: string;
}

export interface ReviewSnapshot {
  /** True once a review agent has been started for this session (drives the
   *  Coding⇄Review switch's visibility). */
  active: boolean;
  /** A turn is in flight. */
  busy: boolean;
  /** The conversation feed (assistant text + tool calls). */
  blocks: Block[];
  /** The orchestrator task context this review is anchored to — shown pinned at
   *  the top of the Review view (2-line, expandable). */
  contextPrompt: string;
  /** When the current/last review turn started (for the "Reviewer Active…" pulse
   *  + elapsed timer). */
  startedAt: number | null;
  /** Parsed verdict once the agent finishes a pass (null until then). */
  verdict: ReviewVerdict | null;
}

/** Aggregate state across every session's review agent — the event-driven signal
 *  that decides when the orchestrator may offer QA. */
export interface ReviewAggregate {
  /** At least one session has a review in progress or concluded. */
  anyActive: boolean;
  /** Sessions whose verdict is blocking (their one-line summaries). */
  blocking: string[];
  /** Active reviews still running or without a parsed verdict. */
  pending: number;
  /** All active reviews are idle AND every one is non-blocking → offer QA now. */
  readyForQa: boolean;
}

/** Fold every session's review snapshot into the QA-gating decision. */
export function aggregateReviews(snaps: ReviewSnapshot[]): ReviewAggregate {
  const active = snaps.filter((s) => s.active);
  const anyActive = active.length > 0;
  const blocking = active.filter((s) => s.verdict?.blocking).map((s) => s.verdict!.summary || "(blocking)");
  const pending = active.filter((s) => s.busy || !s.verdict).length;
  const readyForQa = anyActive && pending === 0 && blocking.length === 0;
  return { anyActive, blocking, pending, readyForQa };
}

const EMPTY: ReviewSnapshot = {
  active: false,
  busy: false,
  blocks: [],
  contextPrompt: "",
  startedAt: null,
  verdict: null,
};

export class ReviewAgentController {
  /** Event id for this session's review stream — namespaced so it never collides
   *  with the coding agent's `sessionId`. */
  private readonly reviewId: string;
  private provider: AgentProvider = "claude";
  private model: string | null = null;
  private configDir: string | null = null;
  private cwd = "";

  private blocks: Block[] = [];
  private active = false;
  private busy = false;
  private contextPrompt = "";
  private startedAt: number | null = null;
  private verdict: ReviewVerdict | null = null;
  /** Review passes started on this session (each `start`), for the test bridge. */
  private passes = 0;

  private agentSessionId: string | null = null; // for resume across replies
  private streamingTextId: string | null = null;
  private readonly agentTools = new Map<string, string>(); // tool_use id → block id

  private snapshot: ReviewSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private unlisten: UnlistenFn[] = [];
  private wired = false;

  constructor(sessionId: string) {
    this.reviewId = `review:${sessionId}`;
  }

  getSnapshot = (): ReviewSnapshot => this.snapshot;
  passCount = (): number => this.passes;
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  /** Lazily wire the backend event stream — only once a review actually starts, so
   *  idle sessions don't each hold a global listener. */
  private async wire(): Promise<void> {
    if (this.wired) return;
    this.wired = true;
    this.unlisten.push(
      await listen<{ id: string; data: string }>("agent://event", (e) => {
        if (e.payload.id === this.reviewId) this.onEvent(e.payload.data);
      }),
    );
    this.unlisten.push(
      await listen<{ id: string; code: number; error?: string }>("agent://done", (e) => {
        if (e.payload.id === this.reviewId) this.onDone(e.payload.error, e.payload.code);
      }),
    );
  }

  /** Kick off (or restart) the review: the orchestrator task context + the coding
   *  agent's diff become the first prompt. Called by the lifecycle wiring (Phase 3).
   *  Resolves false when the agent couldn't be launched. */
  async start(opts: { contextPrompt: string; prompt: string; cwd: string }): Promise<boolean> {
    await this.wire();
    const snap = settingsStore.getSnapshot();
    const ra = snap.reviewAgent;
    this.provider = ra.provider;
    this.model = ra.model;
    // Resolve the selected profile to its CLAUDE_CONFIG_DIR (null = home default).
    this.configDir = snap.profiles.find((p) => p.id === ra.profileId)?.configDir ?? null;
    this.cwd = opts.cwd;
    this.contextPrompt = opts.contextPrompt;

    // Fresh pass: clear the prior conversation & verdict, and its images.
    this.dropImages();
    this.blocks = [];
    this.agentTools.clear();
    this.streamingTextId = null;
    this.agentSessionId = null;
    this.verdict = null;
    this.active = true;
    this.passes++;

    this.pushUser(opts.prompt);
    return this.send(opts.prompt, null);
  }

  /** A user reply from the Review view — continues the review conversation. */
  reply(text: string): void {
    const t = text.trim();
    if (!t || this.busy || !this.active) return;
    this.pushUser(t);
    this.verdict = null; // a reply re-opens the question
    void this.send(t, this.agentSessionId);
  }

  cancel(): void {
    if (!this.active) return;
    const cmd = isAcp(this.provider) ? "acp_cancel" : "agent_cancel";
    invoke(cmd, { id: this.reviewId }).catch(() => {});
    this.busy = false;
    this.emit();
  }

  private pushUser(text: string): void {
    this.blocks.push({ id: crypto.randomUUID(), kind: "agentText", role: "user", text, startedAt: Date.now() });
    this.streamingTextId = null;
  }

  /** Launch one turn. Resolves true once the CLI is running, false (after
   *  showing the error) when it couldn't start. */
  private send(prompt: string, resume: string | null): Promise<boolean> {
    this.busy = true;
    this.startedAt = Date.now();
    this.streamingTextId = null;
    this.emit();
    const failed = (err: unknown) => {
      this.onDone(String(err), 1);
      return false;
    };

    if (isAcp(this.provider)) {
      const sandbox = acpSandboxCommandFor(this.provider, this.model);
      return prepareOpencodeConfig(this.provider, settingsStore.getSnapshot().ollama)
        .then((cfg) =>
          invoke("acp_send", {
            id: this.reviewId,
            prompt,
            cwd: this.cwd,
            command: acpCommandFor(this.provider, this.model, { opencodeConfig: cfg, configDir: this.configDir }),
            sandboxImage: sandbox?.image ?? null,
            sandboxCommand: sandbox?.command ?? null,
            autoApprove: true, // the reviewer reads/diffs — no per-tool approval gate
          }),
        )
        .then(() => true, failed);
    }
    const addDirs = this.provider === "claude" ? addDirsFor(this.cwd).catch((): string[] => []) : Promise.resolve([]);
    return addDirs
      .then((dirs) => {
        // Stopped or closed while the folders were looked up: start nothing.
        if (!this.busy) return false;
        return invoke("agent_send", {
          id: this.reviewId,
          prompt,
          cwd: this.cwd,
          resume,
          model: this.model,
          provider: this.provider,
          approval: false, // the review agent reads/diffs — no per-tool approval gate
          configDir: this.configDir,
          strictMcp: !!projectConfigStore.get(this.cwd).strictMcp,
          addDirs: dirs,
        }).then(() => true);
      })
      .catch(failed);
  }

  private onEvent(data: string): void {
    const events = parseAgentLine(this.provider, data);
    if (!events.length) return;
    const now = Date.now();
    for (const e of events) {
      if (e.session) {
        this.agentSessionId = e.session;
      } else if (e.text !== undefined) {
        const open = this.blocks.find((b) => b.id === this.streamingTextId);
        if (e.delta && open && open.kind === "agentText") {
          open.text += e.text;
        } else {
          const id = crypto.randomUUID();
          this.streamingTextId = e.delta ? id : null;
          this.blocks.push({ id, kind: "agentText", role: "assistant", text: e.text, startedAt: now, provider: this.provider });
        }
      } else if (e.tool) {
        this.streamingTextId = null;
        const id = crypto.randomUUID();
        this.agentTools.set(e.tool.id, id);
        this.blocks.push({ id, kind: "agentTool", toolName: e.tool.name, toolInput: e.tool.input, status: "running", startedAt: now });
      } else if (e.result) {
        const block = this.blocks.find((b) => b.id === this.agentTools.get(e.result!.id));
        if (block && block.kind === "agentTool") {
          block.result = e.result.content;
          block.isError = e.result.isError;
          if (e.result.images) block.images = e.result.images;
          block.status = e.result.isError ? "error" : "success";
        }
        // Stored under this tab's folder; the feed isn't saved, so they live
        // until the next pass or until the review closes.
        for (const p of ownedImagePaths([{ kind: "agentTool", images: e.result.images }])) this.ownedImages.add(p);
      }
      // usage/context/steps are irrelevant to the review feed → ignored.
    }
    this.emit();
  }

  private onDone(error?: string, code = 0): void {
    this.busy = false;
    this.streamingTextId = null;
    if (error && code !== 0) {
      this.blocks.push({
        id: crypto.randomUUID(),
        kind: "agentText",
        role: "assistant",
        text: `⚠️ Review agent error: ${error}`,
        startedAt: Date.now(),
        provider: this.provider,
      });
    } else {
      // Parse the machine-readable verdict from the agent's final message (Phase 4).
      this.verdict = this.parseVerdict();
    }
    this.emit();
  }

  /** The latest assistant text in the feed (the review agent's conclusion).
   *  Auto-QA runs its verifier on this controller and reads its answer here. */
  lastAssistantText(): string {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.kind === "agentText" && b.role === "assistant") return b.text;
    }
    return "";
  }

  /** Parse the review agent's structured verdict from its final message. */
  private parseVerdict(): ReviewVerdict | null {
    return parseVerdict(this.lastAssistantText());
  }

  private emit(): void {
    this.snapshot = {
      active: this.active,
      busy: this.busy,
      blocks: [...this.blocks],
      contextPrompt: this.contextPrompt,
      startedAt: this.startedAt,
      verdict: this.verdict,
    };
    this.listeners.forEach((l) => l());
  }

  /** End the agent's CLI process. A live Claude one otherwise stays up between
   *  turns, waiting for a reply that a one-off run (Auto-QA) never sends. */
  close(): void {
    if (!isAcp(this.provider)) invoke("agent_close", { id: this.reviewId }).catch(() => {});
  }

  /** Image files this review's tool results stored. */
  private ownedImages = new Set<string>();

  private dropImages(): void {
    if (!this.ownedImages.size) return;
    const paths = [...this.ownedImages];
    this.ownedImages.clear();
    void invoke<number>("delete_tab_images", { tabId: this.reviewId, paths }).catch((e) =>
      console.warn("delete_tab_images failed", e),
    );
  }

  dispose(): void {
    this.cancel();
    this.dropImages();
    this.unlisten.forEach((u) => u());
    this.unlisten = [];
    this.listeners.clear();
  }
}
