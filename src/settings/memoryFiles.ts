// Claude Code's memory files as Settings → Memory shows them. Pure helpers over
// what `memory_files_list` returns (src-tauri/src/memory_files.rs), so they can
// be tested without the app.

export interface MemoryAccount {
  configDir: string;
  name: string;
  /** Why nothing was read for this account, when nothing was. */
  error: string | null;
  /** `autoMemoryEnabled: false` in the account's settings.json. */
  autoMemoryOff: boolean;
  /** Indices into `roots`. */
  roots: number[];
}

export interface MemoryRoot {
  /** `<configDir>/projects` with links resolved, or an `autoMemoryDirectory`. */
  dir: string;
  custom: boolean;
  /** Indices into `accounts`. */
  accounts: number[];
  memoryDirs: number;
}

export interface MemoryFileInfo {
  root: number;
  slug: string;
  projectPath: string;
  projectExact: boolean;
  path: string;
  fileName: string;
  isIndex: boolean;
  name: string | null;
  description: string | null;
  type: string | null;
  indexTitle: string | null;
  indexHook: string | null;
  inIndex: boolean;
  indexOrder: number | null;
  size: number;
  modified: number | null;
  key: string;
}

export interface MemoryAlias {
  root: number;
  slug: string;
  projectPath: string;
  projectExact: boolean;
  ownerSlug: string;
}

export interface MemoryScan {
  home: string | null;
  accounts: MemoryAccount[];
  roots: MemoryRoot[];
  files: MemoryFileInfo[];
  aliases: MemoryAlias[];
}

/** One memory, with any byte-identical copies in other projects folded in. */
export interface MemoryItem {
  file: MemoryFileInfo;
  copies: MemoryFileInfo[];
}

export interface MemoryFilter {
  /** "" = every account, else a config dir. */
  account: string;
  /** "" = every project, else a `projectId`. */
  project: string;
  /** "" = every type, "none" = no type, else the type. */
  type: string;
  query: string;
}

export const NO_FILTER: MemoryFilter = { account: "", project: "", type: "", query: "" };

/** The types Claude Code writes, in the order the filter offers them. */
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;

/** A project folder within one root. */
export function projectId(f: { root: number; slug: string }): string {
  return `${f.root}:${f.slug}`;
}

/** What Claude reads first: the link text in MEMORY.md, else the file's name. */
export function memoryTitle(f: MemoryFileInfo): string {
  return f.indexTitle || f.name || f.fileName.replace(/\.md$/i, "");
}

/** The line under the title: the frontmatter description, else the index hook. */
export function memoryBlurb(f: MemoryFileInfo): string {
  return f.description || f.indexHook || "";
}

export function typeLabel(type: string | null): string {
  if (!type) return "No type";
  return type.charAt(0).toUpperCase() + type.slice(1);
}

/** `~/…` for a path under the home folder. */
export function shortPath(path: string, home: string | null): string {
  if (!home) return path;
  const h = home.replace(/[\\/]+$/, "");
  if (path === h) return "~";
  if (path.startsWith(h + "/") || path.startsWith(h + "\\")) return "~" + path.slice(h.length);
  return path;
}

/** The last folder of a path, for a project's name. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** The folder a file is in. */
export function dirName(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : path;
}

/** "3 d ago", short enough for a row. */
export function ago(ms: number | null, now: number): string {
  if (ms == null) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d} d ago`;
  if (d < 60) return `${Math.round(d / 7)} wk ago`;
  if (d < 365) return `${Math.round(d / 30)} mo ago`;
  return `${Math.round(d / 365)} y ago`;
}

/** The text after a leading `---` frontmatter block. */
export function stripFrontmatter(text: string): string {
  const t = text.replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(t);
  return (m ? t.slice(m[0].length) : t).replace(/^\s*\n/, "");
}

/** Every memory once (index files left out), copies folded under the one in the
 *  shortest project path, which is usually the repo rather than a worktree. */
export function foldCopies(files: MemoryFileInfo[]): MemoryItem[] {
  const byKey = new Map<string, MemoryFileInfo[]>();
  for (const f of files) {
    if (f.isIndex) continue;
    const list = byKey.get(f.key);
    if (list) list.push(f);
    else byKey.set(f.key, [f]);
  }
  const out: MemoryItem[] = [];
  for (const list of byKey.values()) {
    const sorted = [...list].sort(
      (a, b) => a.projectPath.length - b.projectPath.length || a.projectPath.localeCompare(b.projectPath),
    );
    out.push({ file: sorted[0], copies: sorted.slice(1) });
  }
  return out;
}

/** The account config dirs that read a root. */
function rootAccounts(scan: MemoryScan, root: number): string[] {
  return (scan.roots[root]?.accounts ?? []).map((i) => scan.accounts[i]?.configDir).filter(Boolean) as string[];
}

/** Items matching the filter. A copy counts, so a project filter also finds a
 *  memory whose first copy lives in another project. */
export function filterMemories(scan: MemoryScan, items: MemoryItem[], filter: MemoryFilter): MemoryItem[] {
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(({ file, copies }) => {
    const all = [file, ...copies];
    if (filter.account && !all.some((f) => rootAccounts(scan, f.root).includes(filter.account))) return false;
    if (filter.project && !all.some((f) => projectId(f) === filter.project)) return false;
    if (filter.type) {
      const t = file.type?.toLowerCase() ?? "";
      if (filter.type === "none" ? t !== "" : t !== filter.type) return false;
    }
    if (words.length) {
      const hay = [memoryTitle(file), file.name, file.description, file.indexHook, file.fileName]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

export interface ProjectGroup {
  id: string;
  root: number;
  path: string;
  exact: boolean;
  /** The project's MEMORY.md, when it has one. */
  index: MemoryFileInfo | null;
  items: MemoryItem[];
}

/** Items under their project, projects by path, memories in MEMORY.md's order
 *  (the order Claude reads them), then the ones it doesn't list, newest first. */
export function groupByProject(scan: MemoryScan, items: MemoryItem[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const it of items) {
    const id = projectId(it.file);
    let g = groups.get(id);
    if (!g) {
      const index = scan.files.find((f) => f.isIndex && projectId(f) === id) ?? null;
      g = { id, root: it.file.root, path: it.file.projectPath, exact: it.file.projectExact, index, items: [] };
      groups.set(id, g);
    }
    g.items.push(it);
  }
  const out = [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const g of out) {
    g.items.sort((a, b) => {
      const ao = a.file.indexOrder;
      const bo = b.file.indexOrder;
      if (ao != null && bo != null) return ao - bo;
      if (ao != null) return -1;
      if (bo != null) return 1;
      return (b.file.modified ?? 0) - (a.file.modified ?? 0);
    });
  }
  return out;
}

export interface ProjectOption {
  id: string;
  path: string;
  count: number;
}

/** Projects that hold at least one memory, for the project filter. */
export function projectOptions(items: MemoryItem[]): ProjectOption[] {
  const map = new Map<string, ProjectOption>();
  for (const it of items) {
    for (const f of [it.file, ...it.copies]) {
      const id = projectId(f);
      const o = map.get(id);
      if (o) o.count++;
      else map.set(id, { id, path: f.projectPath, count: 1 });
    }
  }
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Project folders that use another project's memory through a link, by owner. */
export function aliasesByOwner(scan: MemoryScan): Map<string, MemoryAlias[]> {
  const out = new Map<string, MemoryAlias[]>();
  for (const a of scan.aliases) {
    const id = projectId({ root: a.root, slug: a.ownerSlug });
    const list = out.get(id);
    if (list) list.push(a);
    else out.set(id, [a]);
  }
  return out;
}
