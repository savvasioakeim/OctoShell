// Lets an agent try the steps of one feature in a browser of its own, filmed when OBS is
// there. It is another agent than the one that wrote the code, and can change nothing. What
// it reports as passed counts only when OctoShell finds the proof on the page itself.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { parseAgentLine } from "../agents/providers";
import { browserStore, type Tester } from "../browser/browserStore";
import { recordingStore } from "../recording/recordingStore";
import { readReport, tryPrompt } from "./browserPlan";
import type { CheckPoint } from "./checkPlan";

/** OctoShell ends the videos of agents after ten minutes too. */
const LIMIT_MS = 10 * 60_000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface Trial {
  title: string;
  about: string;
  steps: { n: number; text: string }[];
  cwd: string;
  url: string;
  project: string;
  /** The name of the sign-in to use. */
  login?: string;
  model: string | null;
  configDir: string | null;
  ask: Tester["ask"];
  askSignIn: Tester["askSignIn"];
  found: (step: number, point: CheckPoint) => void;
}

export interface Outcome {
  video?: string;
  /** Why there is no video. */
  unfilmed?: string;
  problems: string[];
  /** Why it ended before its time. */
  error?: string;
}

/** `stopped` is asked now and then, and `id` can be cancelled from outside. */
export async function tryInBrowser(id: string, t: Trial, stopped: () => boolean): Promise<Outcome> {
  const who: Tester = { id, cwd: t.cwd, apart: true, ask: t.ask, askSignIn: t.askSignIn };
  const owner = { id, name: "QA", project: t.project, asked: true as const };
  const out: Outcome = { problems: [] };
  const numbers = t.steps.map((s) => s.n);
  const offs: (() => void)[] = [];
  const began = Date.now();
  try {
    const page = await browserStore.answer("br_open", { url: t.url, login: t.login ?? "" }, who);
    if (!page.ok) throw new Error(String(page.error));
    if (stopped()) return out;
    const title = `QA: ${t.title}`;
    const filmed: Record<string, unknown> = await browserStore.named(who, (window) => recordingStore.answer("rec_start", { title }, owner, window)).catch((e) => ({ ok: false, error: message(e) }));
    if (!filmed.ok) out.unfilmed = String(filmed.error);
    if (stopped()) return out;

    const answer = async (op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (op !== "qa_step") {
        if (!/^br_(open|act|read|picture|log|sign_in)$/.test(op)) return { ok: false, error: "you have only the browser here" };
        // Whom it is signed in as was chosen before.
        const { login: _, ...rest } = args;
        return browserStore.answer(op, rest, who);
      }
      const said = readReport(args, numbers);
      if ("error" in said) return { ok: false, error: said.error };
      let at = recordingStore.now(id);
      if (said.result === "passed") {
        const proof = await browserStore.showed(who, said.shows).catch(() => null);
        if (!proof) return { ok: false, error: `the page does not show ${JSON.stringify(said.shows)}, and did not since the test began. Copy the words exactly from what the browser returned. If there are none that prove it, report failed or person` };
        at = proof.at;
      }
      recordingStore.note(id, `step ${said.step}: ${said.result === "person" ? "for a person" : said.result}`);
      t.found(said.step, said.result === "person"
        ? { why: said.why, at }
        : { state: said.result, by: "browser", output: said.why, at, ...(said.result === "passed" ? { saw: said.shows } : {}) });
      return { ok: true };
    };

    let last = "";
    let end = (_: { code: number; error?: string }) => {};
    const over = new Promise<{ code: number; error?: string }>((ok) => { end = ok; });
    offs.push(...(await Promise.all([
      listen<{ id: string; requestId: string; op: string; args: Record<string, unknown> }>("services://request", (e) => {
        if (e.payload.id !== id) return;
        const { requestId, op, args } = e.payload;
        void answer(op, args ?? {}).catch((err) => ({ ok: false, error: message(err) })).then((result) => invoke("services_respond", { requestId, result }).catch(() => {}));
      }),
      listen<{ id: string; data: string }>("agent://event", (e) => {
        if (e.payload.id === id) for (const ev of parseAgentLine("claude", e.payload.data)) if (ev.text) last = ev.delta ? (last + ev.text).slice(-400) : ev.text;
      }),
      listen<{ id: string; code: number; error?: string }>("agent://done", (e) => {
        if (e.payload.id === id) end(e.payload);
      }),
    ])));
    const limit = setTimeout(() => end({ code: 1, error: "It took more than 10 minutes." }), LIMIT_MS);
    const watch = setInterval(() => { if (stopped()) end({ code: 0 }); }, 300);
    offs.push(() => clearTimeout(limit), () => clearInterval(watch));
    await invoke("agent_send", {
      id,
      prompt: tryPrompt({ ...t, folder: t.cwd, page: String(page.page ?? ""), loggedInAs: t.login }),
      cwd: t.cwd, resume: null, model: t.model, provider: "claude", approval: false, configDir: t.configDir, keepOut: true, tester: true,
    });
    const { code, error } = await over;
    if (code !== 0) out.error = [error, last.trim()].filter(Boolean).join(" ").slice(0, 400) || "The agent ended with an error.";
  } catch (e) {
    out.error = message(e);
  } finally {
    offs.forEach((off) => off());
    await invoke("agent_cancel", { id }).catch(() => {});
    out.problems = await browserStore.problems(who).catch(() => []);
    if (!out.unfilmed) out.video = await film(id, `QA: ${t.title}`, began);
    await browserStore.leave(who).catch(() => {});
  }
  return out;
}

/** The video of this test, also when it ended by itself. */
async function film(id: string, title: string, began: number): Promise<string | undefined> {
  const { live } = recordingStore.getSnapshot();
  if (live?.owner?.id === id) {
    const clip = await recordingStore.stop().catch(() => null);
    if (clip) return clip.path;
  }
  const clip = recordingStore.getSnapshot().clips[0];
  return clip?.title === title && clip.at >= began ? clip.path : undefined;
}
