import { useMemo, useRef, useState } from "react";
import { useDismiss } from "../util/useDismiss";
import { modStore, useMods } from "../mods/modStore";
import { buildProbe, parseProbe, testCommandFor, testableStackLabels } from "../projects/stacks";
import { invoke } from "@tauri-apps/api/core";
import type { ShellController } from "../shell/ShellController";
import { SmartPrButton } from "./SmartPrButton";
import { captureOut } from "../util/capture";
import { Icon, type IconName } from "../ui/icons";

interface Macro {
  label: string;
  title: string;
  icon?: IconName;
  run: (c: ShellController) => Promise<void>;
}

const MACROS: Macro[] = [
  {
    label: "VSCode",
    title: "Open the project folder in VS Code",
    icon: "code-xml",
    run: async (controller) => {
      const cwd = controller.getCwd();
      if (!cwd) {
        controller.setInput("# (no project folder yet)");
        return;
      }
      await invoke("open_editor", { path: cwd });
    },
  },
  {
    label: "Run tests",
    title: "Run the project tests (auto-detect: npm / cargo / pytest / go)",
    icon: "flask-conical",
    run: async (controller) => {
      const cwd = controller.getCwd();
      // One round trip: ask which marker files exist (and, for JS projects, which
      // npm scripts are defined), then decide HERE. The probe is generated from
      // the stack table, so teaching OctoShell a new stack needs no shell code.
      const out = await captureOut(cwd, buildProbe());
      const hit = testCommandFor(parseProbe(out));
      if (!hit) {
        controller.setInput(`# No test command found (looked for ${testableStackLabels()})`);
        return;
      }
      // Run it as a real command so its output lands in the feed as a block.
      controller.submit(hit.command);
    },
  },
];

export function MacroBar({ controller, active = true }: { controller: ShellController; active?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useDismiss(moreOpen, moreRef, () => setMoreOpen(false));
  // Mod-contributed buttons, appended after the built-ins so a mod extends the
  // menu without reordering what the user already knows. useMods() is the
  // subscription; the store applies the enabled/disabled filter.
  const mods = useMods();
  const modMacros: Macro[] = useMemo(
    () =>
      modStore.macros().map((m) => ({
        label: m.label,
        title: m.title ?? m.command,
        // A mod supplies a command, never behaviour: "input" types it out for the
        // user to read first, "submit" runs it. Nothing else is reachable from here.
        run: async (c: ShellController) => {
          if (m.mode === "submit") c.submit(m.command);
          else c.setInput(m.command);
        },
      })),
    [mods],
  );

  const run = async (m: Macro) => {
    setBusy(m.label);
    try {
      await m.run(controller);
    } catch (e) {
      controller.setInput(`# Macro error: ${e}`);
    } finally {
      setBusy(null);
      setMoreOpen(false);
    }
  };

  // All macros live in the "⋯" menu — keeps the toolbar uncluttered.
  return (
    <div className="flex shrink-0 items-center justify-end gap-1">
      <div ref={moreRef} className="relative">
        <button
          title="Macros"
          disabled={busy !== null}
          onClick={() => setMoreOpen((o) => !o)}
          className="rounded-md bg-edge/70 px-2.5 py-1 text-xs hover:bg-accent/30 disabled:opacity-50"
        >
          {busy !== null ? <span className="octo-spinner" aria-hidden /> : <Icon name="ellipsis" className="h-3.5 w-3.5" />}
        </button>
        {moreOpen && (
          <ul
            className="absolute right-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-edge bg-panel shadow-lg"
            style={{ minWidth: "12rem" }}
          >
            <li><SmartPrButton controller={controller} active={active} asMenuItem /></li>
            {[...MACROS, ...modMacros].map((m) => (
              <li key={m.label}>
                <button
                  title={m.title}
                  disabled={busy !== null}
                  onClick={() => { setMoreOpen(false); run(m); }}
                  className="block w-full whitespace-nowrap px-3 py-1.5 text-left text-xs text-gray-200 hover:bg-edge disabled:opacity-70"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {busy === m.label && <span className="octo-spinner" aria-hidden />}
                    {m.icon && <Icon name={m.icon} className="h-3.5 w-3.5" />}
                    {m.label}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
