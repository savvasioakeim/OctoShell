import { useEffect, useRef, useState } from "react";
import type { Group } from "../App";
import { useAdapt } from "../util/usePalette";
import { samePath } from "./closedProjects";
import { RightIcon } from "../ui/icons";

export interface Pickable {
  id: string;
  name: string;
  cwd: string;
  /** A worktree is listed right under its project, in the same group. */
  parentId?: string;
  /** Closed ones open when they are picked. */
  open: boolean;
  working: boolean;
}

interface Props {
  /** For a chat about to start, or for the one on screen. */
  fresh: boolean;
  /** Every project there is, open or closed. */
  list: Pickable[];
  /** What the chat on screen has. */
  current: string[];
  groups: Group[];
  assign: Record<string, string>;
  onAssign: (projectId: string, groupId: string | null) => void;
  onCreateGroup: (name: string) => string;
  onRenameGroup: (groupId: string, name: string) => void;
  onSetGroupColor: (groupId: string, color: string) => void;
  palette: string[];
  onDeleteGroup: (groupId: string) => void;
  /** Ask for a folder: one that is new here, or null. */
  onFolder: () => Promise<{ id: string; name: string; cwd: string } | null>;
  /** Open with the form for a worktree of this project. */
  worktreeOf: string | null;
  /** The project in front, which a worktree is offered for first. */
  front: string;
  /** Make a worktree and put it in the chat on screen: why it failed, or its id. */
  onWorktree: (projectId: string, branch: string) => Promise<{ id: string } | { error: string }>;
  /** What was picked, and which of it is new here. */
  onDone: (ids: string[], added: Pickable[]) => void;
  onCancel: () => void;
}

const quiet = "rounded-sm px-1.5 py-0.5 text-[11px] text-muted hover:bg-edge hover:text-gray-200";

/** Which projects a chat has: whole groups with one click, or one by one. The groups
 *  are the ones of the project list, and can be put in order here too. */
export function ProjectPicker({ fresh, list: known, current, groups, assign, onAssign, onCreateGroup, onRenameGroup, onSetGroupColor, palette, onDeleteGroup, onFolder, worktreeOf, front, onWorktree, onDone, onCancel }: Props) {
  const adapt = useAdapt();
  /** Folders added here. They become projects when the window is saved. */
  const [added, setAdded] = useState<Pickable[]>([]);
  const list = [...added, ...known];
  /** The folder that was added last. */
  const [show, setShow] = useState<string | null>(null);
  const shownRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    // In a body of its own: newer engines answer with a promise, which is no cleanup.
    void shownRow.current?.scrollIntoView({ block: "nearest" });
  }, [show]);
  const [picked, setPicked] = useState(() => new Set(fresh ? [] : current));
  const [query, setQuery] = useState("");
  /** Groups opened or shut by hand. The rest show their projects while there are few. */
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  const [naming, setNaming] = useState<string | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  /** The group whose colours are shown. */
  const [colouring, setColouring] = useState<string | null>(null);
  // A worktree comes from a project that is open.
  const repos = known.filter((p) => p.open && !p.parentId);
  const [tree, setTree] = useState<{ of: string; branch: string; busy?: boolean; error?: string } | null>(worktreeOf ? { of: worktreeOf, branch: "" } : null);
  const makeTree = async () => {
    if (!tree?.branch.trim() || tree.busy) return;
    setTree({ ...tree, busy: true, error: undefined });
    const made = await onWorktree(tree.of, tree.branch);
    if ("error" in made) return setTree({ ...tree, error: made.error });
    // It is in the chat already. What was ticked meanwhile still waits for Save.
    if (picked.size === current.length && current.every((id) => picked.has(id))) return onCancel();
    toggle([made.id], true);
    setTree(null);
  };
  const search = useRef<HTMLInputElement>(null);

  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      cancel.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  const groupOf = (p: Pickable) => assign[p.parentId && list.some((x) => x.id === p.parentId) ? p.parentId : p.id];
  const q = query.trim().toLowerCase();
  const sections = [...groups, null].map((group) => {
    const all = list.filter((p) => (group ? groupOf(p) === group.id : !groups.some((g) => g.id === groupOf(p))));
    const whole = !q || group?.name.toLowerCase().includes(q);
    return { group, all, shown: whole ? all : all.filter((p) => p.name.toLowerCase().includes(q)) };
  });
  const found = q ? sections.flatMap((s) => s.shown) : [];

  const toggle = (ids: string[], on: boolean) =>
    setPicked((was) => {
      const next = new Set(was);
      for (const id of ids) on ? next.add(id) : next.delete(id);
      return next;
    });
  const count = list.filter((p) => picked.has(p.id)).length;
  const done = () => onDone(list.filter((p) => picked.has(p.id)).map((p) => p.id), added.filter((p) => picked.has(p.id)));
  const addFolder = async () => {
    const folder = await onFolder();
    if (!folder) return;
    const have = list.find((p) => samePath(p.cwd, folder.cwd));
    if (!have) setAdded((was) => [{ ...folder, open: false, working: false }, ...was]);
    const at = have?.id ?? folder.id;
    toggle([at], true);
    // In sight, wherever it is in the list.
    setQuery("");
    setUnfolded((u) => ({ ...u, [groups.find((g) => g.id === (have && groupOf(have)))?.id ?? ""]: true }));
    setShow(at);
  };
  const dropped = !fresh && current.some((id) => !picked.has(id) && list.some((p) => p.id === id && p.open));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Projects of the chat"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl"
      >
        <div className="border-b border-edge p-3">
          <h2 className="text-sm font-semibold text-gray-100">{fresh ? "New chat: pick its projects" : "Projects of this chat"}</h2>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">The orchestrator sees only these. Closed projects open when you pick them.</p>
          <div className="mt-2 flex gap-2">
            <input
              ref={search}
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                if (!q) return done();
                if (!found.length) return;
                toggle([found[0].id], !picked.has(found[0].id));
                setQuery("");
              }}
              aria-label="Search projects"
              placeholder="Search… (Enter picks the first)"
              className="min-w-0 flex-1 rounded-lg border border-edge bg-card px-3 py-1.5 text-sm text-gray-100 outline-hidden placeholder:text-muted focus:border-accent"
            />
            {fresh && current.length > 0 && (
              <button onClick={() => setPicked(new Set(current))} className="shrink-0 rounded-lg border border-edge px-3 text-xs text-gray-200 hover:bg-edge">
                Same as this chat
              </button>
            )}
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {sections.map(({ group, all, shown }) => {
            const key = group?.id ?? "";
            if (q ? !shown.length : !group && !all.length) return null;
            const on = shown.filter((p) => picked.has(p.id)).length;
            const open = q ? true : (unfolded[key] ?? (list.length <= 15 || (on > 0 && on < shown.length)));
            const name = group?.name ?? "No group";
            return (
              <section
                key={key}
                aria-label={name}
                onDragOver={(e) => { if (drag) e.preventDefault(); }}
                onDrop={(e) => { e.preventDefault(); if (drag) onAssign(drag, group?.id ?? null); setDrag(null); }}
                className="rounded-lg border border-edge bg-card"
              >
                <div className="group flex items-center gap-2 px-2.5 py-1.5">
                  <input
                    type="checkbox"
                    aria-label={`All of ${name}`}
                    disabled={!shown.length}
                    checked={on > 0 && on === shown.length}
                    ref={(el) => { if (el) el.indeterminate = on > 0 && on < shown.length; }}
                    onChange={() => toggle(shown.map((p) => p.id), on < shown.length)}
                    className="accent-accent"
                  />
                  {group && (
                    <button
                      onClick={() => setColouring(colouring === group.id ? null : group.id)}
                      aria-label={`Colour of ${name}`}
                      aria-expanded={colouring === group.id}
                      title="Change its colour"
                      className="shrink-0 rounded-full p-1 hover:bg-edge"
                    >
                      <span className="block h-2.5 w-2.5 rounded-full" style={{ background: adapt(group.color, 2.2) }} />
                    </button>
                  )}
                  {group && naming === group.id ? (
                    <input
                      autoFocus
                      aria-label="Group name"
                      defaultValue={group.name}
                      onFocus={(e) => e.target.select()}
                      onBlur={(e) => { onRenameGroup(group.id, e.target.value); setNaming(null); }}
                      onKeyDown={(e) => { if (e.key === "Enter") { onRenameGroup(group.id, e.currentTarget.value); setNaming(null); } }}
                      className="min-w-0 flex-1 rounded-sm bg-ink px-2 py-0.5 text-sm text-gray-100 outline-hidden"
                    />
                  ) : (
                    <button
                      onClick={() => setUnfolded((u) => ({ ...u, [key]: !open }))}
                      aria-expanded={open}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm font-medium text-gray-100"
                    >
                      <span className="truncate">{name}</span>
                      <span className="shrink-0 text-[11px] font-normal text-muted">{on ? `${on} of ${shown.length}` : shown.length}</span>
                      <RightIcon className={`text-muted transition-transform ${open ? "rotate-90" : ""}`} />
                    </button>
                  )}
                  {group && naming !== group.id && (
                    <span className="flex shrink-0 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
                      <button onClick={() => setNaming(group.id)} aria-label={`Rename ${name}`} className={quiet}>Rename</button>
                      <button onClick={() => onDeleteGroup(group.id)} aria-label={`Delete the group ${name}`} title="Its projects stay, with no group" className={quiet}>Delete</button>
                    </span>
                  )}
                </div>
                {group && colouring === group.id && (
                  <div className="flex flex-wrap gap-1 px-9 pb-1.5">
                    {palette.map((c, i) => (
                      <button
                        key={c}
                        onClick={() => { onSetGroupColor(group.id, c); setColouring(null); }}
                        aria-label={`Colour ${i + 1}`}
                        aria-pressed={c === group.color}
                        className={`rounded-full border-2 p-0.5 hover:border-gray-400 ${c === group.color ? "border-gray-200" : "border-transparent"}`}
                      >
                        <span className="block h-4 w-4 rounded-full" style={{ background: adapt(c, 2.2) }} />
                      </button>
                    ))}
                  </div>
                )}
                {open && (
                  <ul className="pb-1.5">
                    {!all.length && <li className="px-9 py-1 text-[11px] text-muted">Empty. Drag projects here, or use the menu next to each one.</li>}
                    {shown.map((p) => (
                      <li
                        key={p.id}
                        ref={p.id === show ? shownRow : undefined}
                        draggable={!p.parentId}
                        onDragStart={(e) => { setDrag(p.id); e.dataTransfer.effectAllowed = "move"; }}
                        onDragEnd={() => setDrag(null)}
                        className={`group/row flex items-center gap-2 pr-2.5 hover:bg-edge/50 ${p.parentId ? "pl-12" : "pl-7"} ${p.id === (q ? found[0]?.id : show) ? "bg-edge/40" : ""}`}
                      >
                        <label title={p.cwd} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 text-[13px] text-gray-200">
                          <input type="checkbox" aria-label={p.name} checked={picked.has(p.id)} onChange={(e) => toggle([p.id], e.target.checked)} className="accent-accent" />
                          <span className="truncate">{p.name}</span>
                          {p.working ? <span className="shrink-0 text-[10px] text-accent">working</span> : !p.open && <span className="shrink-0 text-[10px] text-muted">{added.includes(p) ? "new" : "closed"}</span>}
                        </label>
                        {!p.parentId && groups.length > 0 && (
                          <select
                            value={group?.id ?? ""}
                            onChange={(e) => onAssign(p.id, e.target.value || null)}
                            aria-label={`Group of ${p.name}`}
                            className="max-w-32 shrink-0 rounded-sm border border-edge bg-panel text-[11px] text-muted opacity-0 focus:opacity-100 group-hover/row:opacity-100"
                          >
                            <option value="">No group</option>
                            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                          </select>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
          {q && !found.length && <p className="py-6 text-center text-xs text-muted">No project or group matches.</p>}
          {!list.length && <p className="py-6 text-center text-xs text-muted">No projects yet. Add a folder below.</p>}
        </div>

        <div className="border-t border-edge p-3">
          {dropped && <p className="mb-2 text-[11px] leading-relaxed text-muted">The ones you took out close, and keep their history. One that is working, or that another chat has, stays open.</p>}
          {tree && (
            <form onSubmit={(e) => { e.preventDefault(); void makeTree(); }} aria-label="New worktree" className="mb-3 rounded-lg border border-edge bg-card p-2.5">
              <div className="flex items-center gap-2 text-sm">
                <select value={tree.of} disabled={tree.busy} onChange={(e) => setTree({ ...tree, of: e.target.value })} aria-label="Project of the worktree" className="max-w-44 rounded-lg border border-edge bg-panel px-2 py-1.5 text-gray-200">
                  {repos.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
                <input
                  autoFocus
                  value={tree.branch}
                  disabled={tree.busy}
                  onChange={(e) => setTree({ ...tree, branch: e.target.value })}
                  aria-label="Branch name"
                  placeholder="Branch name"
                  className="min-w-0 flex-1 rounded-lg border border-edge bg-ink px-3 py-1.5 text-gray-100 outline-hidden placeholder:text-muted focus:border-accent"
                />
                <button type="submit" disabled={!tree.branch.trim() || tree.busy} className="shrink-0 rounded-lg border border-edge px-3 py-1.5 text-gray-200 hover:bg-edge disabled:cursor-default disabled:opacity-50">
                  {tree.busy ? "Making it…" : "Create"}
                </button>
              </div>
              <p className={`mt-1.5 text-[11px] leading-relaxed ${tree.error ? "text-red-300" : "text-muted"}`}>
                {tree.error ?? "A folder of its own for a branch, so that an agent can work there without touching the project."}
              </p>
            </form>
          )}
          <div className="flex items-center gap-2">
            <button onClick={() => void addFolder()} title="Add a project that is not in OctoShell yet" className="rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge">
              + Add folder…
            </button>
            <button onClick={() => { setQuery(""); setNaming(onCreateGroup(`Group ${groups.length + 1}`)); }} className="rounded-lg px-2 py-1.5 text-sm text-muted hover:bg-edge hover:text-gray-200">
              + New group
            </button>
            {!fresh && repos.length > 0 && (
              <button onClick={() => setTree(tree ? null : { of: repos.find((p) => p.id === front)?.id ?? repos[0].id, branch: "" })} aria-expanded={!!tree} className="rounded-lg px-2 py-1.5 text-sm text-muted hover:bg-edge hover:text-gray-200">
                + New worktree
              </button>
            )}
            <button onClick={onCancel} className="ml-auto rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge">Cancel</button>
            <button onClick={done} className="rounded-lg bg-accent/25 px-3 py-1.5 text-sm font-semibold text-gray-100 hover:bg-accent/35">
              {fresh ? (count ? `Start with ${count}` : "Start with none") : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
