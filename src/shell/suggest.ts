// The faint rest of a command in the shell input. No imports: the unit tests load it alone.

interface Match { t: string; l: string; k: string }
interface Result { ri: number; rl: number; m: Match[] }

export interface Suggestion {
  /** The whole line once it is taken. */
  value: string;
  /** What to show after what is typed. */
  rest: string;
}

const FOLDERS = /^(cd|chdir|pushd|sl|set-location)$/i;
/** Commands that take a file. For others, like git, a file name is a bad guess. */
const FILES = /^(ls|dir|cat|type|gc|code|cursor|vim?|nvim|nano|less|more|head|tail|rm|del|cp|copy|mv|move|node|python3?|open|start|ii|explorer)$/i;

const isPath = (m: Match) => m.k.startsWith("Provider");
/** Where the last name of a path starts. */
const nameAt = (path: string) => Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
/** The command that the last word of `line` belongs to. */
const commandOf = (line: string) => /(?:^|[|;&(])\s*([^\s|;&(]+)\s[^|;&(]*$/.exec(line)?.[1] ?? "";

/** What a candidate writes in place of `span`. PowerShell puts `.\` before every
 *  file; an argument does not need it, so it stays the way it was typed. */
export function written(line: string, ri: number, span: string, m: Match): string {
  const isArgument = commandOf(line.slice(0, ri) + "x") !== "";
  if (!isPath(m) || !isArgument || /['"]|\\ /.test(span) || !/^[\p{L}\p{N}_.@+-]+\/?$/u.test(m.l)) return m.t;
  return span.slice(0, nameAt(span)) + m.l;
}

/** The newest command that starts with what is typed. Not for `cd`: a folder that
 *  was there the last time may not be in this one. */
export function fromHistory(items: readonly string[], line: string): Suggestion | null {
  if (!line.trim() || FOLDERS.test(commandOf(line))) return null;
  const value = items.filter((x) => x.length > line.length && x.startsWith(line) && !x.includes("\n")).pop();
  return value ? { value, rest: value.slice(line.length) } : null;
}

/** Whether to ask for the files and parameters that fit the last word. */
export function asks(line: string): boolean {
  const word = /\S*$/.exec(line)![0];
  const command = commandOf(line);
  // A network folder can take seconds to answer.
  if (!command || !word || /[\\/]$/.test(word) || /^['"]?(\\\\|\/\/)/.test(word)) return false;
  return /^-|[\\/]|^\./.test(word) || FOLDERS.test(command) || FILES.test(command);
}

export function fromCompletion(line: string, r: Result): Suggestion | null {
  const span = line.slice(r.ri);
  if (!span || r.ri + r.rl !== line.length) return null;
  const onlyFolders = FOLDERS.test(commandOf(line));
  const m = r.m.find((x) => !onlyFolders || x.k === "ProviderContainer" || !isPath(x));
  if (!m) return null;
  const [shown, typed] = isPath(m) ? [m.l, span.slice(nameAt(span))] : [m.t, span];
  if (shown.length <= typed.length || !shown.toLowerCase().startsWith(typed.toLowerCase())) return null;
  return { value: line.slice(0, r.ri) + written(line, r.ri, span, m), rest: shown.slice(typed.length) };
}
