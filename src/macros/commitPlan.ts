// Smart Commit's decisions: which files, and the command. The AI writes only the
// message, so nothing it says can add a file or a step. Pure, so
// scripts/tests/commitPlan.test.mjs can run it. The paths handling follows
// dimokol's version on handover/workflow.
import type { Block } from "../shell/ShellController";

export interface Changes {
  /** The repo's top folder, with forward slashes. */
  top: string;
  /** The project folder inside it: "" at the top, else "sub/dir/". */
  prefix: string;
  /** Every changed file, from the top. */
  files: string[];
}

/** Read `commitProbeScript`'s output: the top folder, the project's place in it,
 *  then `git status -z`. Null when this is no repo. */
export function parseChanges(out: string): Changes | null {
  const [top = "", prefix = "", ...rest] = out.replace(/\r/g, "").split("\n");
  if (!top.trim()) return null;
  const files: string[] = [];
  const entries = rest.join("\n").split("\0");
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i].replace(/^\n/, "");
    if (e.length < 4) continue;
    files.push(e.slice(3));
    if (/[RC]/.test(e.slice(0, 2))) i++; // its old name follows
  }
  return { top: top.trim().replace(/\\/g, "/"), prefix: prefix.trim(), files };
}

const WRITES = /^(multi|notebook)?_?(edit|write|replace|create|update|apply|patch)/i;

/** The files this feed's agent wrote with its edit tools, as it named them.
 *  What it changed through a shell command is not known. */
export function editedFiles(blocks: Block[]): string[] {
  const out = new Set<string>();
  for (const b of blocks) {
    if (b.kind !== "agentTool" || b.isError || !WRITES.test(b.toolName)) continue;
    const m = b.toolInput.match(/"(?:file_path|notebook_path|filePath|path)":\s*("(?:[^"\\]|\\.)*")/);
    try { if (m) out.add(JSON.parse(m[1])); } catch { /* cut short when it was saved */ }
  }
  return [...out];
}

/** "a/./b/../c" to "a/c". */
function normal(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part !== "." && (part || !out.length)) out.push(part);
  }
  return out.join("/");
}

/** The changed files the agent wrote, from the repo's top. */
export function agentFiles(changes: Changes, cwd: string, edited: string[]): string[] {
  const base = cwd.replace(/\\/g, "/").replace(/\/$/, "");
  // Windows spells one folder in either case.
  const win = /^[A-Za-z]:\//.test(changes.top);
  const fold = (p: string) => (win ? p.toLowerCase() : p);
  const mine = new Set(
    edited.map((file) => {
      const f = file.replace(/\\/g, "/");
      const abs = normal(/^(\/|[A-Za-z]:\/)/.test(f) ? f : `${base}/${f}`);
      // git and the agent can name one place differently (/tmp, /private/tmp).
      if (fold(abs).startsWith(`${fold(changes.top)}/`)) return fold(abs.slice(changes.top.length + 1));
      if (fold(abs).startsWith(`${fold(base)}/`)) return fold(changes.prefix + abs.slice(base.length + 1));
      return "";
    }),
  );
  return changes.files.filter((f) => mine.has(fold(f)));
}

/** The first line of the AI's reply, as a commit subject. */
export function subject(reply: string): string {
  const line = reply.replace(/```\w*/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  // PowerShell 5 loses a double quote on the way to a program, and reads the
  // curly ones as its own.
  return line.replace(/[\u0000-\u001f]/g, " ").replace(/["“”„‘’‚‛`]/g, "'").replace(/^'(.*)'$/, "$1").trim();
}

function quote(s: string, shell: string): string {
  if (shell === "powershell") return `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
  if (shell === "cmd") return `"${s.replace(/["%]/g, "")}"`;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command for the user to read and run. It never pushes. `files` null means
 *  everything; with files, only those are committed, whatever else is staged.
 *  `prefix` is the project's folder in the repo, where the command runs. */
export function commitCommand(files: string[] | null, message: string, shell: string, prefix = ""): string {
  const m = quote(message, shell);
  // As short as it can be read. A file outside the project's folder is named from
  // the repo's top, and `[id].tsx` has to be a name and not a pattern.
  const name = (f: string) => (f.startsWith(prefix) && !/[*?[\]\\:]/.test(f) ? f.slice(prefix.length) : `:(top,literal)${f}`);
  const list = files?.map((f) => quote(name(f), shell)).join(" ");
  const add = list ? `git add -- ${list}` : "git add -A";
  const commit = `git commit -m ${m}${list ? ` -- ${list}` : ""}`;
  return shell === "powershell" ? `${add}; if ($?) { ${commit} }` : `${add} && ${commit}`;
}
