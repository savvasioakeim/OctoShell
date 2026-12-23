import { AiClient } from "../ai/AiClient";
import { supportsProfile } from "../agents/providers";
import { settingsStore } from "../settings/settingsStore";
import type { ShellController } from "../shell/ShellController";
import { commitFilesCommand, commitProbeScript, filesDiffScript, lastCommitTimesScript } from "../platform/shellScripts";
import { capture } from "../util/capture";

/**
 * Smart Commit: commit only what this tab's agent edited, never push.
 *
 * "The agent's files" are the paths its edit tool calls named
 * (`ShellController.agentEditedFiles`), kept only where git also sees a change
 * and the agent's latest edit is no older than that file's own last commit. A file the agent changed through a shell command isn't one of them,
 * and neither is a file only the user or another tab edited. The command is built
 * here, so the AI writes only the message, and it goes into the input for the
 * user to read and run.
 */

const client = new AiClient();

/** The diff the AI reads for the message, cut to keep the request small. */
const MAX_DIFF = 20000;

export interface CommitProbe {
  /** The repo's top folder, with forward slashes. */
  top: string;
  /** The cwd's path inside the repo: "" at the top, else "sub/dir/". */
  prefix: string;
  /** Every changed file, relative to the repo's top. */
  changed: string[];
}

/** Undo git's C-style quoting of a path ("a\"b" becomes a"b). */
function unquote(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p;
  const bytes: number[] = [];
  const body = p.slice(1, -1);
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") { bytes.push(...new TextEncoder().encode(c)); continue; }
    const n = body[i + 1];
    if (/[0-7]/.test(n)) { bytes.push(parseInt(body.slice(i + 1, i + 4), 8)); i += 3; }
    else { bytes.push(esc[n] ?? n.charCodeAt(0)); i += 1; }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Read `commitProbeScript`'s output. Null when the folder isn't in a repo. */
export function parseCommitProbe(out: string): CommitProbe | null {
  const lines = out.replace(/\r/g, "").split("\n");
  const top = (lines[0] ?? "").trim().replace(/\\/g, "/");
  if (!top) return null;
  const changed = new Set<string>();
  for (const line of lines.slice(2)) {
    if (line.length < 4) continue;
    const path = line.slice(3);
    // A rename reads "old -> new": the new name is the file that changed.
    const arrow = path.indexOf(" -> ");
    changed.add(unquote(arrow >= 0 && "RC".includes(line[0]) ? path.slice(arrow + 4) : path));
  }
  return { top, prefix: (lines[1] ?? "").trim(), changed: [...changed] };
}

/** Collapse "." and ".." in a slash path. */
function normalize(p: string): string {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "..") out.pop();
    else if (part !== "." && (part !== "" || out.length === 0)) out.push(part);
  }
  return out.join("/");
}

/** A path the agent named, relative to the repo's top, or null when it's outside
 *  the repo. Tried against both the repo's own top folder and the tab's folder,
 *  since the two can spell one place differently (/tmp and /private/tmp). */
function repoPath(file: string, cwd: string, probe: CommitProbe): string | null {
  const f = file.replace(/\\/g, "/");
  const base = cwd.replace(/\\/g, "/").replace(/\/$/, "");
  const abs = normalize(/^(\/|[A-Za-z]:\/)/.test(f) ? f : `${base}/${f}`);
  const top = probe.top.replace(/\/$/, "");
  if (abs.startsWith(`${top}/`)) return abs.slice(top.length + 1);
  if (abs.startsWith(`${base}/`)) return normalize(probe.prefix + abs.slice(base.length + 1));
  return null;
}

/** A repo-relative path as the cwd sees it: "src/a.ts" from "sub/" is "../src/a.ts". */
function fromCwd(path: string, prefix: string): string {
  const from = prefix.split("/").filter(Boolean);
  const to = path.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => ".."), ...to.slice(i)].join("/");
}

/** The changed files the agent edited, as paths from the cwd, each with the
 *  time of the agent's latest edit to it (epoch ms). */
export function agentChangedFiles(
  probe: CommitProbe,
  cwd: string,
  edited: { file: string; at: number }[],
): { path: string; at: number }[] {
  // One file can be named two ways (absolute and relative): keep its latest edit.
  const mine = new Map<string, number>();
  for (const { file, at } of edited) {
    const p = repoPath(file, cwd, probe);
    if (p !== null) mine.set(p, Math.max(at, mine.get(p) ?? 0));
  }
  return probe.changed
    .filter((p) => mine.has(p))
    .sort()
    .map((p) => ({ path: fromCwd(p, probe.prefix), at: mine.get(p)! }));
}

/** Keep the files whose latest agent edit is no older than the file's own last
 *  commit. `out` is `lastCommitTimesScript`'s answer for the same files, in order. */
export function sinceLastCommit(files: { path: string; at: number }[], out: string): string[] {
  const secs = out.replace(/\r/g, "").split("\n");
  return files.filter((f, i) => f.at >= (Number(secs[i]?.trim()) || 0) * 1000).map((f) => f.path);
}

/** The first line of the AI's reply, without code fences or wrapping quotes. */
function cleanMessage(reply: string): string {
  const line = reply
    .replace(/```[a-zA-Z]*/g, "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean) ?? "";
  return line.replace(/^["'`]+|["'`]+$/g, "").trim();
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Put the commit command for the agent's files in the tab's input, in shell
 *  mode. `text` is what to tell the user, `ready` whether the command is in the
 *  input. Nothing runs and nothing is pushed. */
export async function smartCommit(controller: ShellController): Promise<{ text: string; ready: boolean }> {
  const no = (text: string) => ({ text, ready: false });
  const cwd = controller.getCwd();
  if (!cwd) return no("This tab has no folder.");
  const probe = parseCommitProbe((await capture(cwd, commitProbeScript())).stdout);
  if (!probe) return no("This folder isn't in a git repository.");
  if (!probe.changed.length) return no("Nothing to commit.");
  const edited = agentChangedFiles(probe, cwd, controller.agentEditedFiles());
  const files = edited.length
    ? sinceLastCommit(edited, (await capture(cwd, lastCommitTimesScript(edited.map((f) => f.path)))).stdout)
    : [];
  if (!files.length) {
    return no(
      probe.changed.length === 1
        ? "The changed file has no edit by the agent since its last commit."
        : `None of the ${probe.changed.length} changed files has an edit by the agent since its last commit.`,
    );
  }
  const leftOut = probe.changed.length - files.length;
  const others = leftOut ? ` ${plural(leftOut, "other changed file was", "other changed files were")} left out.` : "";

  const diff = (await capture(cwd, filesDiffScript(files))).stdout.slice(0, MAX_DIFF);
  const system = "You write git commit messages. Reply with the message only, on one line: no quotes, no markdown.";
  const prompt =
    `Write a concise Conventional Commits message for this change.\nFiles: ${files.join(", ")}\n\n` +
    (diff.trim() ? `Diff against HEAD:\n${diff}` : "All of these files are new.");
  // The orchestrator's provider, model and account, as its other one-shot asks use.
  const orch = settingsStore.getSnapshot().orchestrator;
  const reply = await client.chat([{ role: "user", content: prompt }], system, {
    provider: orch.provider,
    model: orch.model,
    configDir: supportsProfile(orch.provider) ? settingsStore.configDirFor(orch.profileId) : null,
  });
  const message = cleanMessage(reply);
  if (!message) return no("The AI gave no commit message. Try again.");

  controller.setMode("shell");
  controller.setInput(commitFilesCommand(files, message));
  return {
    text: `The commit for ${plural(files.length, "file", "files")} is in the input. Press Enter to run it.${others}`,
    ready: true,
  };
}
