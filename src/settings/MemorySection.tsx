// Settings → Memory: what Claude Code remembers (its own memory files, read-only)
// and what OctoShell's orchestrator remembers (the workspace memory database).
//
// Nothing loads until this section is shown, and nothing watches the disk: the
// Claude list is read once on open (and on Rescan), a body when its row opens.

import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Icon } from "../ui/icons";
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { Markdown } from "../blocks/Markdown";
import { isMac, isWindows } from "../platform/platform";
import { accountKind, useSettings } from "./settingsStore";
import { Section, Select } from "./SettingsPage";
import { memoryStore, useMemoryStats } from "../memory/memoryStore";
import { listMemories, memoriesByIds, type MemoryListRow } from "../memory/memoryDb";
import {
  MEMORY_TYPES,
  NO_FILTER,
  ago,
  aliasesByOwner,
  baseName,
  dirName,
  filterMemories,
  foldCopies,
  groupByProject,
  memoryBlurb,
  memoryTitle,
  projectOptions,
  shortPath,
  stripFrontmatter,
  typeLabel,
  type MemoryAlias,
  type MemoryFileInfo,
  type MemoryFilter,
  type MemoryItem,
  type MemoryScan,
} from "./memoryFiles";

export function MemorySection(): JSX.Element {
  return (
    <div className="space-y-4">
      <ClaudeMemories />
      <WorkspaceMemories />
    </div>
  );
}

const FIELD =
  "rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors placeholder:text-muted hover:border-accent/40 focus:border-accent";
const OUTLINE =
  "inline-flex items-center gap-1.5 rounded-lg border border-edge px-2.5 py-1 text-xs text-gray-200 transition-colors hover:border-accent/40 hover:text-gray-100 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40";
const CHIP = "shrink-0 rounded-sm bg-well px-1.5 py-0.5 text-[10px] text-muted";

/** Rows drawn at first; the rest wait behind "Show more". */
const PAGE = 120;

function revealLabel(): string {
  if (isMac()) return "Show in Finder";
  if (isWindows()) return "Show in Explorer";
  return "Show folder";
}

function open(path: string): void {
  invoke("open_in_file_manager", { path }).catch((e) => console.warn("open failed", e));
}

// ---------------------------------------------------------------------------
// Claude memories
// ---------------------------------------------------------------------------

function ClaudeMemories() {
  const { profiles } = useSettings();
  const accounts = useMemo(
    () =>
      profiles
        .filter((p) => accountKind(p) === "claude" && p.configDir.trim())
        .map((p) => ({ configDir: p.configDir.trim(), name: p.name })),
    [profiles],
  );
  const accountsKey = JSON.stringify(accounts);

  const [scan, setScan] = useState<MemoryScan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);
  const [filter, setFilter] = useState<MemoryFilter>(NO_FILTER);
  const [limit, setLimit] = useState(PAGE);
  const run = useRef(0);

  const load = () => {
    const mine = ++run.current;
    setBusy(true);
    setErr(null);
    invoke<MemoryScan>("memory_files_list", { accounts })
      .then((s) => {
        if (mine !== run.current) return;
        setScan(s);
        setLoadedAt(Date.now());
      })
      .catch((e) => mine === run.current && setErr(String(e)))
      .finally(() => mine === run.current && setBusy(false));
  };

  useEffect(load, [accountsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => (scan ? foldCopies(scan.files) : []), [scan]);
  const shown = useMemo(() => (scan ? filterMemories(scan, items, filter) : []), [scan, items, filter]);
  const groups = useMemo(() => (scan ? groupByProject(scan, shown) : []), [scan, shown]);
  const projects = useMemo(() => projectOptions(items), [items]);
  const aliases = useMemo(() => (scan ? aliasesByOwner(scan) : new Map<string, MemoryAlias[]>()), [scan]);
  const configDirs = useMemo(() => scan?.accounts.map((a) => a.configDir) ?? [], [scan]);
  const copies = items.reduce((n, it) => n + it.copies.length, 0);
  // Project names that more than one folder has: those show their path instead.
  const sameName = useMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const p of projects) {
      const b = baseName(p.path);
      if (seen.has(b)) twice.add(b);
      seen.add(b);
    }
    return twice;
  }, [projects]);
  const home = scan?.home ?? null;
  const set = (patch: Partial<MemoryFilter>) => {
    setFilter((f) => ({ ...f, ...patch }));
    setLimit(PAGE);
  };
  const filtered = Boolean(filter.account || filter.project || filter.type || filter.query.trim());

  let budget = limit;

  return (
    <Section
      title="Claude memories"
      desc="What Claude Code remembers about each project, from every Claude account in Settings. Read-only here."
      more={
        <>
          Claude Code keeps one folder per project, in its config folder under projects/&lt;project&gt;/memory: a
          MEMORY.md index that every session loads, and one file per memory. Claude opens a memory's file when its
          title and description look relevant, so each row shows those first. To change or remove a memory, edit the
          file or ask Claude.
        </>
      }
    >
      {err && <p className="text-xs text-red-300">Couldn't read the memory folders: {err}</p>}
      {!err && !scan && <p className="text-xs text-muted">Reading memory folders…</p>}

      {scan && (
        <>
          <WhereItLooked scan={scan} />

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={filter.query}
              onChange={(e) => set({ query: e.target.value })}
              // Escape clears the search first, then closes Settings.
              data-own-escape={filter.query ? "" : undefined}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter.query) {
                  e.preventDefault();
                  set({ query: "" });
                }
              }}
              placeholder="Search titles and descriptions"
              aria-label="Search Claude memories"
              className={`${FIELD} min-w-48 flex-1`}
            />
            {scan.roots.length > 1 && (
              <Select
                ariaLabel="Account"
                value={filter.account}
                onChange={(v) => set({ account: v })}
                options={[
                  { label: "All accounts", value: "" },
                  ...scan.accounts.filter((a) => a.roots.length).map((a) => ({ label: a.name, value: a.configDir })),
                ]}
              />
            )}
            <Select
              ariaLabel="Project"
              value={filter.project}
              onChange={(v) => set({ project: v })}
              options={[
                { label: "All projects", value: "" },
                ...projects.map((p) => ({
                  label: `${sameName.has(baseName(p.path)) ? shortPath(p.path, home) : baseName(p.path)} (${p.count})`,
                  value: p.id,
                })),
              ]}
            />
            <Select
              ariaLabel="Type"
              value={filter.type}
              onChange={(v) => set({ type: v })}
              options={[
                { label: "All types", value: "" },
                ...MEMORY_TYPES.map((t) => ({ label: typeLabel(t), value: t })),
                { label: "No type", value: "none" },
              ]}
            />
            <button type="button" onClick={load} disabled={busy} className={OUTLINE}>
              <Icon name="rotate-cw" className={`h-3.5 w-3.5 ${busy ? "animate-spin motion-reduce:animate-none" : ""}`} />
              Rescan
            </button>
          </div>

          <p className="mt-2 text-xs text-muted tabular-nums">
            {filtered ? `${shown.length} of ${items.length}` : items.length} memories in {groups.length}{" "}
            {groups.length === 1 ? "project" : "projects"}
            {copies > 0 && ` · ${copies} identical ${copies === 1 ? "copy" : "copies"} folded in`}
            {filtered && (
              <>
                {" · "}
                <button
                  type="button"
                  onClick={() => set(NO_FILTER)}
                  className="rounded-sm text-accent transition-colors hover:text-gray-100 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Clear filters
                </button>
              </>
            )}
          </p>

          <div className="mt-3 space-y-4">
            {items.length > 0 && shown.length === 0 && (
              <p className="text-xs text-muted">No memory matches these filters.</p>
            )}
            {groups.map((g) => {
              if (budget <= 0) return null;
              const rows = g.items.slice(0, budget);
              budget -= rows.length;
              const linked = aliases.get(g.id) ?? [];
              return (
                <div key={g.id}>
                  <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1">
                    <span className="text-sm font-medium text-gray-100">
                      {scan.roots[g.root]?.custom ? "Custom memory folder" : baseName(g.path)}
                    </span>
                    <span className="min-w-0 truncate text-xs text-muted" title={g.path}>
                      {shortPath(g.path, home)}
                      {!g.exact && " (folder not found, best guess)"}
                    </span>
                    <span className="ml-auto flex items-center gap-3 text-xs text-muted">
                      <span className="tabular-nums">{g.items.length}</span>
                      {g.index && (
                        <button
                          type="button"
                          onClick={() => open(g.index!.path)}
                          title={g.index.path}
                          className="rounded-sm text-accent transition-colors hover:text-gray-100 focus-visible:outline-2 focus-visible:outline-accent"
                        >
                          MEMORY.md
                        </button>
                      )}
                    </span>
                  </div>
                  {linked.length > 0 && (
                    <details className="mb-1.5 px-1 text-xs text-muted">
                      <summary className="cursor-pointer select-none rounded-sm transition-colors hover:text-gray-200 focus-visible:outline-2 focus-visible:outline-accent">
                        Also used by {linked.length} linked {linked.length === 1 ? "folder" : "folders"}
                      </summary>
                      <ul className="mt-1 space-y-0.5 pl-4">
                        {linked.map((a) => (
                          <li key={a.slug} className="truncate" title={a.projectPath}>
                            {shortPath(a.projectPath, home)}
                            {!a.projectExact && " (best guess)"}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  <div className="space-y-1">
                    {rows.map((it) => (
                      <MemoryRow
                        key={it.file.key + it.file.path}
                        item={it}
                        now={loadedAt}
                        home={home}
                        configDirs={configDirs}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
            {shown.length > limit && (
              <button type="button" onClick={() => setLimit((n) => n + PAGE * 2)} className={OUTLINE}>
                Show {Math.min(PAGE * 2, shown.length - limit)} more
              </button>
            )}
          </div>
        </>
      )}
    </Section>
  );
}

/** Each account's folder, and which accounts share one, so it's clear where
 *  the list came from and why an account shows nothing. */
function WhereItLooked({ scan }: { scan: MemoryScan }) {
  const home = scan.home;
  const names = (ix: number[]) => ix.map((i) => scan.accounts[i]?.name).filter(Boolean).join(", ");
  const quiet = scan.accounts.filter((a) => a.error || a.autoMemoryOff || !a.roots.length);
  const counts = new Map<number, number>();
  for (const f of scan.files) if (!f.isIndex) counts.set(f.root, (counts.get(f.root) ?? 0) + 1);
  return (
    <div className="space-y-1 rounded-lg border border-edge px-3 py-2 text-xs text-muted">
      {scan.roots.map((r, i) => (
        <div key={r.dir} className="flex flex-wrap items-baseline gap-x-2">
          <span className="truncate text-gray-200" title={r.dir}>
            {shortPath(r.dir, home)}
          </span>
          <span>
            {r.custom
              ? "custom folder (autoMemoryDirectory)"
              : `${r.memoryDirs} project ${r.memoryDirs === 1 ? "folder" : "folders"} with memory`}
            {" · "}
            {counts.get(i) ?? 0} files
          </span>
          <span className="ml-auto">
            {r.accounts.length > 1 ? `Shared by ${names(r.accounts)}` : names(r.accounts)}
          </span>
        </div>
      ))}
      {quiet.map((a) => (
        <div key={a.configDir} className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-gray-200">{a.name}</span>
          <span className="truncate">
            {a.error
              ? `${shortPath(a.configDir, home)}: ${a.error}`
              : a.autoMemoryOff && a.roots.length
                ? "Auto memory is off for this account (autoMemoryEnabled: false). Older memories still show."
                : a.autoMemoryOff
                  ? "Auto memory is off for this account (autoMemoryEnabled: false)."
                  : `No memories yet. Looked in ${shortPath(a.configDir, home)}/projects/*/memory.`}
          </span>
        </div>
      ))}
    </div>
  );
}

function MemoryRow({
  item,
  now,
  home,
  configDirs,
}: {
  item: MemoryItem;
  now: number;
  home: string | null;
  configDirs: string[];
}) {
  const f = item.file;
  const [openRow, setOpenRow] = useState(false);
  const [body, setBody] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const blurb = memoryBlurb(f);

  const toggle = () => {
    const next = !openRow;
    setOpenRow(next);
    if (next && body === null) {
      setErr(null);
      invoke<string>("memory_file_read", { path: f.path, configDirs })
        .then((t) => setBody(stripFrontmatter(t)))
        .catch((e) => setErr(String(e)));
    }
  };

  return (
    <div
      className={`rounded-lg border transition-colors ${openRow ? "border-accent/30 bg-accent/[0.04]" : "border-edge hover:border-accent/40"}`}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={openRow}
        className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Icon
          name="chevron-right"
          className={`mt-0.5 h-3.5 w-3.5 text-muted transition-transform duration-150 motion-reduce:transition-none ${openRow ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm text-gray-100">{memoryTitle(f)}</span>
          {blurb && (
            <span className={`mt-0.5 block text-xs leading-relaxed text-muted ${openRow ? "" : "line-clamp-2"}`}>
              {blurb}
            </span>
          )}
          {(!f.inIndex || item.copies.length > 0) && (
            <span className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted">
              {!f.inIndex && <span>Not listed in MEMORY.md</span>}
              {item.copies.length > 0 && (
                <span>
                  Also in {item.copies.length} other {item.copies.length === 1 ? "project" : "projects"}
                </span>
              )}
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-2 pt-0.5">
          <span className={CHIP}>{typeLabel(f.type)}</span>
          <span className="w-16 text-right text-[11px] text-muted tabular-nums">{ago(f.modified, now)}</span>
        </span>
      </button>

      {openRow && (
        <div className="border-t border-edge/60 px-3 pb-3 pt-2">
          {err && <p className="text-xs text-red-300">Couldn't read this file: {err}</p>}
          {!err && body === null && <p className="text-xs text-muted">Reading…</p>}
          {body !== null && (
            <div className="max-h-96 overflow-auto text-[13px] leading-relaxed text-gray-200">
              {body.trim() ? <Markdown text={body} /> : <span className="text-muted">This file has no text after its frontmatter.</span>}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => open(f.path)} className={OUTLINE}>
              <Icon name="external-link" className="h-3.5 w-3.5" />
              Open file
            </button>
            <button type="button" onClick={() => open(dirName(f.path))} className={OUTLINE}>
              <Icon name="folder-open" className="h-3.5 w-3.5" />
              {revealLabel()}
            </button>
            <span className="min-w-0 truncate font-mono text-[11px] text-muted" title={f.path}>
              {shortPath(f.path, home)}
            </span>
          </div>
          {item.copies.length > 0 && (
            <div className="mt-2 text-[11px] text-muted">
              Same file in:
              <ul className="mt-0.5 space-y-0.5 pl-3">
                {item.copies.map((c: MemoryFileInfo) => (
                  <li key={c.path} className="truncate" title={c.path}>
                    {shortPath(c.projectPath, home)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// OctoShell workspace memory
// ---------------------------------------------------------------------------

const KINDS = ["report", "review", "dispatch", "qa", "note"] as const;
const KIND_LABEL: Record<string, string> = {
  report: "Report",
  review: "Review",
  dispatch: "Dispatch",
  qa: "QA",
  note: "Note",
};
const ROWS = 50;

function WorkspaceMemories() {
  const { memory } = useSettings();
  const stats = useMemoryStats();
  const [rows, setRows] = useState<MemoryListRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = useRef(0);

  // Reading on each keystroke is a query on a local table, not a write.
  const load = (offset: number) => {
    const mine = ++run.current;
    void listMemories(ROWS + 1, offset, query, kind).then((page) => {
      if (mine !== run.current) return;
      setMore(page.length > ROWS);
      const next = page.slice(0, ROWS);
      setRows((prev) => (offset === 0 || !prev ? next : [...prev, ...next]));
    });
  };
  useEffect(() => load(0), [query, kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const forget = async (id: string) => {
    await memoryStore.forget([id]);
    setRows((prev) => prev?.filter((r) => r.id !== id) ?? prev);
  };

  const forgetAll = async () => {
    setConfirmAll(false);
    setBusy(true);
    try {
      await memoryStore.forgetAll();
      setRows([]);
      setMore(false);
    } finally {
      setBusy(false);
    }
  };

  const total = Math.max(stats.memories, rows?.length ?? 0);
  const now = Date.now();

  return (
    <Section
      title="OctoShell workspace memory"
      desc="What the orchestrator remembers from past work in this app: agent reports, review verdicts and dispatched tasks."
      more="It lives in OctoShell's own database, separate from Claude's memory above, and only the orchestrator recalls it. Deleting an entry here removes it from recall at once."
    >
      {!memory.enabled && (
        <p className="mb-3 text-xs text-muted">
          Workspace memory is off, so nothing new is recorded. Turn it on in Accounts &amp; models.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          data-own-escape={query ? "" : undefined}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.preventDefault();
              setQuery("");
            }
          }}
          placeholder="Search text, project or branch"
          aria-label="Search workspace memory"
          className={`${FIELD} min-w-48 flex-1`}
        />
        <Select
          ariaLabel="Kind"
          value={kind}
          onChange={setKind}
          options={[{ label: "All kinds", value: "" }, ...KINDS.map((k) => ({ label: KIND_LABEL[k], value: k }))]}
        />
      </div>

      <div className="mt-3 space-y-1">
        {rows === null && <p className="text-xs text-muted">Reading…</p>}
        {rows?.length === 0 && (
          <p className="text-xs text-muted">
            {query || kind ? "Nothing matches." : "No workspace memories yet."}
          </p>
        )}
        {rows?.map((r) => <WorkspaceRow key={r.id} row={r} now={now} onForget={forget} />)}
        {more && (
          <button type="button" onClick={() => load(rows?.length ?? 0)} className={`${OUTLINE} mt-1`}>
            Show older
          </button>
        )}
      </div>

      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={() => setConfirmAll(true)}
          disabled={busy || total === 0}
          className="rounded-lg border border-edge px-3 py-1.5 text-xs text-muted transition-colors hover:border-red-500/40 hover:text-red-300 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40"
        >
          {busy ? "Forgetting…" : "Forget everything"}
        </button>
        <span className="text-xs text-muted tabular-nums">
          {stats.memories} {stats.memories === 1 ? "memory" : "memories"} stored
        </span>
      </div>

      {confirmAll && (
        <ConfirmRemove
          title="Forget all workspace memory?"
          message={`This deletes all ${stats.memories} memories OctoShell has stored. Claude's own memory files aren't touched.`}
          confirmLabel="Forget everything"
          onConfirm={() => void forgetAll()}
          onCancel={() => setConfirmAll(false)}
        />
      )}
    </Section>
  );
}

function WorkspaceRow({
  row,
  now,
  onForget,
}: {
  row: MemoryListRow;
  now: number;
  onForget: (id: string) => Promise<void>;
}) {
  const [openRow, setOpenRow] = useState(false);
  const [full, setFull] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const cut = row.length > row.preview.length;

  const toggle = () => {
    const next = !openRow;
    setOpenRow(next);
    if (next && cut && full === null) {
      void memoriesByIds([row.id]).then((m) => setFull(m[0]?.text ?? row.preview));
    }
  };

  const remove = async () => {
    setDeleting(true);
    try {
      await onForget(row.id);
    } catch (e) {
      console.warn("forget failed", e);
      setDeleting(false);
      setAsking(false);
    }
  };

  return (
    <div
      className={`rounded-lg border transition-colors ${openRow ? "border-accent/30 bg-accent/[0.04]" : "border-edge hover:border-accent/40"}`}
    >
      <div className="flex items-start gap-2 px-3 py-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={openRow}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-accent"
        >
          <Icon
            name="chevron-right"
            className={`mt-0.5 h-3.5 w-3.5 text-muted transition-transform duration-150 motion-reduce:transition-none ${openRow ? "rotate-90" : ""}`}
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-baseline gap-x-2 text-xs">
              <span className="text-gray-100">{baseName(row.project) || row.project}</span>
              {row.branch && <span className="font-mono text-[11px] text-muted">{row.branch}</span>}
            </span>
            <span
              className={`mt-0.5 block whitespace-pre-wrap text-xs leading-relaxed text-muted ${openRow ? "" : "line-clamp-2"}`}
            >
              {openRow ? (full ?? row.preview) : row.preview}
            </span>
          </span>
        </button>
        <span className="flex shrink-0 items-center gap-2 pt-0.5">
          <span className={CHIP}>{KIND_LABEL[row.kind] ?? row.kind}</span>
          <span className="w-16 text-right text-[11px] text-muted tabular-nums">{ago(row.created_at, now)}</span>
          {asking ? (
            <span className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void remove()}
                disabled={deleting}
                className="rounded-md bg-red-500/20 px-2 py-0.5 text-[11px] text-red-300 transition-colors hover:bg-red-500/30 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
              >
                Delete
              </button>
              <button
                type="button"
                onClick={() => setAsking(false)}
                className="rounded-md px-2 py-0.5 text-[11px] text-muted transition-colors hover:text-gray-100 focus-visible:outline-2 focus-visible:outline-accent"
              >
                Keep
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setAsking(true)}
              aria-label="Delete this memory"
              title="Delete this memory"
              className="rounded-md p-1 text-muted transition-colors hover:bg-red-500/10 hover:text-red-300 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Icon name="trash-2" className="h-3.5 w-3.5" />
            </button>
          )}
        </span>
      </div>
    </div>
  );
}
