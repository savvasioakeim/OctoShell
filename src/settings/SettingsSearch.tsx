// Settings → search. Every registry entry is findable by its label, its
// tooltip, its section or tab, and a few extra words. A setting the registry
// can read and write is changed right in the results; the rest, and every
// result, has a link to where it lives on the page.

import { createContext } from "react";
import { platform } from "../platform/platform";
import { isStored, searchSettings, TABS, type SettingDef } from "./registry";
import { RiskBadge, SettingControl, Section, Ticks } from "./SettingsPage";

/** The setting the page is scrolling to after "Show", so a section that keeps
 *  its Advanced part closed in state (not a `<details>`) can open it. */
export const RevealContext = createContext<string | null>(null);

const tabLabel = (d: SettingDef) => TABS.find((t) => t.id === d.tab)?.label ?? d.tab;

export function SettingsSearch({ query, onShow }: { query: string; onShow: (id: string) => void }) {
  const mac = platform().os === "macos";
  const results = searchSettings(query).filter((d) => mac || !d.macOnly);
  if (results.length === 0) {
    return <p className="px-1 py-2 text-sm text-muted">No setting matches "{query.trim()}".</p>;
  }
  // One card per section, in page order.
  const groups: { key: string; first: SettingDef; items: SettingDef[] }[] = [];
  for (const d of results) {
    const key = `${d.tab}\u0000${d.section}`;
    const g = groups.find((x) => x.key === key);
    if (g) g.items.push(d);
    else groups.push({ key, first: d, items: [d] });
  }
  return (
    <>
      {groups.map((g) => (
        <Section key={g.key} title={g.first.section} desc={tabLabel(g.first)}>
          <div className="space-y-3">
            {g.items.map((d) => (
              <div key={d.id} className="space-y-1">
                {isStored(d) ? (
                  <SettingControl id={d.id} />
                ) : (
                  <div className="rounded-lg border border-edge px-3 py-2.5">
                    <div className="flex items-center gap-1.5 text-sm font-medium text-gray-100">
                      {d.label}
                      {d.risk === "risky" && <RiskBadge />}
                    </div>
                    <div className="mt-0.5 text-xs leading-relaxed text-muted"><Ticks text={d.tooltip} /></div>
                  </div>
                )}
                <button
                  onClick={() => onShow(d.id)}
                  className="text-[11px] text-muted underline decoration-edge underline-offset-2 hover:text-gray-200"
                >
                  Show in {tabLabel(d)}
                  {d.advanced ? ", under Advanced" : ""}
                </button>
              </div>
            ))}
          </div>
        </Section>
      ))}
    </>
  );
}
