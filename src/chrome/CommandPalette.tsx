import { useMemo, useRef, useState } from "react";
import { hasModKey, isMac } from "../platform/platform";
import { keyText, specFor, type KeyPlatform, type KeySpec } from "../settings/shortcuts";
import { Icon, type IconName } from "../ui/icons";
import { useDismiss } from "../util/useDismiss";

/** One row: an open project to go to, or a command to run. App builds the list
 *  from the functions it already uses, only while the palette is open. */
export interface PaletteItem {
  id: string;
  label: string;
  /** Muted text after the label (a branch, "worktree of X"), searched too. */
  detail?: string;
  icon: IconName;
  brand?: boolean;
  keys?: KeySpec;
  /** Asks for one line first (a branch name) and runs with what was typed. */
  ask?: string;
  run: (text?: string) => void;
}

/** Enough to scan at a glance; typing narrows the rest. */
const MAX_ROWS = 12;
/** With nothing typed, projects stop here so some commands always show. */
const IDLE_PROJECTS = 6;

type Row = { group: "Projects" | "Commands"; item: PaletteItem };

function matches(projects: PaletteItem[], commands: PaletteItem[], query: string): Row[] {
  const q = query.trim().toLowerCase();
  const hit = (i: PaletteItem) => !q || `${i.label} ${i.detail ?? ""}`.toLowerCase().includes(q);
  return [
    ...projects.filter(hit).slice(0, q ? undefined : IDLE_PROJECTS).map((item) => ({ group: "Projects" as const, item })),
    ...commands.filter(hit).map((item) => ({ group: "Commands" as const, item })),
  ].slice(0, MAX_ROWS);
}

/** The title bar's command palette, under the project box: go to a project or
 *  run a command. Mounted only while open; Escape or a click outside closes it
 *  and focus goes back where it was (useDismiss). */
export function CommandPalette({
  projects,
  commands,
  onClose,
}: {
  projects: PaletteItem[];
  commands: PaletteItem[];
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, box, onClose, { trap: true });
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  // A command that needs a line of text first (New worktree's branch name).
  const [asking, setAsking] = useState<PaletteItem | null>(null);
  const p: KeyPlatform = isMac() ? "mac" : "other";
  const rows = useMemo(() => (asking ? [] : matches(projects, commands, query)), [asking, projects, commands, query]);
  const at = Math.min(sel, rows.length - 1);

  const pick = (item: PaletteItem) => {
    if (item.ask) {
      setAsking(item);
      setQuery("");
      return;
    }
    onClose();
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // The key that opened it closes it again.
    if (hasModKey(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length) setSel((at + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (asking) {
        const text = query.trim();
        if (!text) return;
        onClose();
        asking.run(text);
      } else if (rows[at]) pick(rows[at].item);
    } else if (e.key === "Escape" && asking) {
      // Back to the list first; the next Escape closes the palette.
      e.preventDefault();
      setAsking(null);
      setQuery("");
    }
  };

  const optionId = (i: number) => `palette-row-${i}`;

  return (
    <div
      ref={box}
      role="dialog"
      aria-label="Find a project or command"
      className="absolute left-1/2 top-full z-50 mt-1.5 w-[min(560px,calc(100vw-32px))] -translate-x-1/2 rounded-xl border border-edge bg-panel p-1.5 text-xs text-gray-200 shadow-2xl transition-[opacity,translate] duration-150 ease-out starting:-translate-y-1 starting:opacity-0 motion-reduce:transition-none"
    >
      <input
        data-autofocus
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setSel(0);
        }}
        onKeyDown={onKeyDown}
        placeholder={asking ? asking.ask : "Find a project or command…"}
        aria-label={asking ? asking.ask : "Find a project or command"}
        role="combobox"
        aria-expanded={!asking}
        aria-controls="palette-rows"
        aria-activedescendant={!asking && rows.length ? optionId(at) : undefined}
        spellCheck={false}
        autoComplete="off"
        className="w-full border-b border-edge bg-transparent px-2 pt-1.5 pb-2 text-xs text-gray-100 outline-hidden placeholder:text-muted"
      />
      {asking ? (
        <p className="px-2 pt-2 pb-1 text-muted">
          {asking.label}
          {asking.detail ? ` ${asking.detail}` : ""}. Enter creates it, Esc goes back.
        </p>
      ) : rows.length === 0 ? (
        <p className="px-2 pt-2 pb-1 text-muted">No project or command matches</p>
      ) : (
        <div id="palette-rows" role="listbox" aria-label="Projects and commands">
          {(["Projects", "Commands"] as const).map((group) => {
            const mine = rows.map((r, i) => ({ ...r, i })).filter((r) => r.group === group);
            if (!mine.length) return null;
            return (
              <div key={group} role="group" aria-labelledby={`palette-${group}`}>
                <div id={`palette-${group}`} className="px-2 pt-2 pb-0.5 font-semibold text-muted">
                  {group}
                </div>
                {mine.map(({ item, i }) => {
                  const spec = item.keys ? specFor(item.keys, p) : null;
                  return (
                    <div
                      key={item.id}
                      id={optionId(i)}
                      role="option"
                      aria-selected={i === at}
                      onMouseMove={() => i !== at && setSel(i)}
                      onClick={() => pick(item)}
                      className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 transition-colors duration-150 ${
                        i === at ? "bg-accent/20 text-gray-100" : ""
                      }`}
                    >
                      <Icon name={item.icon} brand={item.brand} className="h-4 w-4 text-muted" />
                      <span className="truncate">{item.label}</span>
                      {item.detail && <span className="min-w-0 shrink-[4] truncate text-muted">{item.detail}</span>}
                      {spec && (
                        <kbd className="ml-auto inline-grid h-5 min-w-5 shrink-0 place-items-center rounded-[5px] border border-edge bg-card px-1.5 font-mono text-[11px] leading-none text-gray-200">
                          {keyText(spec, p)}
                        </kbd>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
