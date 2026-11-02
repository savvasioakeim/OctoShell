import { useMemo, useState } from "react";
import { isMac } from "../platform/platform";
import { loadJSON, saveJSON } from "../util/persist";
import { keyParts, keyText, shortcutsFor, type KeyPlatform } from "./shortcuts";

/** Which keyboard the page spells keys for, once the user has picked one. */
const PLATFORM_KEY = "octoshell.settings.keyboardPlatform";

/** Keycaps for one spec, with "or" and "to" between combos. */
function Keys({ spec, p }: { spec: string; p: KeyPlatform }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted">
      {keyParts(spec, p).map((part, i) =>
        part.kind === "word" ? (
          <span key={i}>{part.text}</span>
        ) : (
          <span key={i} className="inline-flex items-center gap-0.5">
            {part.keys.map((k, j) => (
              <kbd
                key={j}
                className="inline-grid h-5 min-w-5 place-items-center rounded-[5px] border border-b-2 border-edge bg-card px-1.5 font-mono text-[11px] leading-none text-gray-100"
              >
                {k}
              </kbd>
            ))}
          </span>
        ),
      )}
    </span>
  );
}

/** Settings > Shortcuts: every shortcut, by where it works. A static list; the
 *  filter runs over it in memory as you type and nothing is stored but the
 *  platform choice. */
export function KeyboardSection() {
  const [p, setP] = useState<KeyPlatform>(() => loadJSON<KeyPlatform | null>(PLATFORM_KEY, null) ?? (isMac() ? "mac" : "other"));
  const [query, setQuery] = useState("");
  const groups = useMemo(() => shortcutsFor(p, query), [p, query]);
  const pick = (next: KeyPlatform) => {
    setP(next);
    saveJSON(PLATFORM_KEY, next);
  };

  const seg = (value: KeyPlatform, label: string) => (
    <button
      type="button"
      aria-pressed={p === value}
      onClick={() => pick(value)}
      className={`px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ${
        p === value ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50 hover:text-gray-200"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-gray-100">Shortcuts</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          Every shortcut in OctoShell, by where it works. {keyText("Mod+/", p)} opens this page from anywhere.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // The first Escape clears the filter; the next one closes Settings.
            if (e.key === "Escape" && query) {
              e.preventDefault();
              setQuery("");
            }
          }}
          placeholder="Find a shortcut or an action…"
          aria-label="Find a shortcut or an action"
          className="min-w-48 flex-1 rounded-md border border-edge bg-ink px-2.5 py-1.5 text-xs text-gray-100 outline-hidden transition-colors focus:border-accent placeholder:text-muted"
        />
        <div role="group" aria-label="Keys for" className="flex overflow-hidden rounded-md border border-edge">
          {seg("mac", "macOS")}
          {seg("other", "Windows / Linux")}
        </div>
      </div>

      {groups.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted">No shortcut matches “{query.trim()}”.</p>
      ) : (
        groups.map(({ group, rows }) => (
          <section key={group.id}>
            <h3 className="text-[11px] font-semibold text-muted">{group.label}</h3>
            {group.note && <p className="text-[11px] text-muted">{group.note}</p>}
            <ul className="mt-1">
              {rows.map(({ shortcut: s, spec }, i) => (
                <li
                  key={`${s.what}-${i}`}
                  className={`flex items-center gap-3 rounded-md px-2.5 py-1.5 text-xs ${i % 2 === 1 ? "bg-card/60" : ""}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="text-gray-200">{s.what}</span>
                    {s.isNew && (
                      <span className="ml-1.5 rounded-full bg-accent/15 px-1.5 text-[10px] text-accent">new</span>
                    )}
                    {s.note && <span className="block text-[11px] text-muted">{s.note}</span>}
                  </span>
                  {spec && <Keys spec={spec} p={p} />}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
