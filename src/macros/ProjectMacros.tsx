import { useState, type ComponentType } from "react";
import { modStore, useMods } from "../mods/modStore";
import { shellLabel } from "../platform/platform";
import { testableStackLabels } from "../projects/stacks";
import { testsOf } from "../review/afterTask";
import type { ShellController } from "../shell/ShellController";
import { smartCommit } from "./smartCommit";
import { SmartPr, type BranchPr } from "./SmartPr";
import { SmartCommitIcon, TestsIcon } from "../ui/icons";

/** What a macro has to say. Without a `note` the menu closes. */
interface Outcome {
  /** Show the project's tab, where the result is. */
  show?: boolean;
  note?: string;
}

/** Run the project's tests: npm, cargo, pytest and whatever mods add. */
async function runTests(controller: ShellController): Promise<Outcome> {
  if (controller.getSnapshot().busy) return { note: "The terminal is busy." };
  const command = await testsOf(controller.getCwd());
  if (!command) return { note: `No tests found. Looked for ${testableStackLabels()}.` };
  controller.setMode("shell");
  controller.submit(command);
  return { show: true };
}

/** The rows of a project's menu that work on its code. */
export function ProjectMacros({ controller, pr, onShow, close }: {
  controller: ShellController;
  pr: BranchPr | "looking" | null;
  onShow: () => void;
  close: () => void;
}) {
  useMods(); // draws again when one is turned on or off
  const run = (fn: () => Promise<Outcome>) => async () => {
    const { show, note } = await fn();
    if (show) onShow();
    if (!note) close();
    return note ?? "";
  };
  return (
    <>
      <MacroRow
        Icon={SmartCommitIcon}
        label="Smart Commit"
        title="Puts a commit of the files this agent wrote in the input, or of all changes when it wrote none. The orchestrator's model writes the message. Nothing runs until you press Enter, and it never pushes."
        run={run(async () => {
          const { ready, note } = await smartCommit(controller);
          return { show: ready, note };
        })}
      />
      <SmartPr controller={controller} found={pr} onAgent={() => { onShow(); close(); }} />
      <MacroRow Icon={TestsIcon} label="Run tests" title={`Finds the project's test command and runs it in ${shellLabel()}`} run={run(() => runTests(controller))} />
      {modStore.macros().map((m, i) => (
        <MacroRow
          key={`${i}${m.label}`}
          label={m.label}
          title={m.title ?? m.command}
          // A mod gives a command and never code: typed for you to read, or run.
          run={run(async () => {
            if (m.mode === "submit") { controller.setMode("shell"); controller.submit(m.command); }
            else controller.propose(m.command);
            return { show: true };
          })}
        />
      ))}
    </>
  );
}

/** One row. `run` answers what to say under it. */
export function MacroRow({ Icon, label, title, run, disabled, strong }: {
  Icon?: ComponentType;
  label: string;
  title: string;
  run: () => Promise<string>;
  disabled?: boolean;
  strong?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const onClick = async () => {
    setBusy(true);
    setNote("");
    try { setNote(await run()); } catch (e) { setNote(String(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <button
        onClick={() => void onClick()}
        disabled={busy || disabled}
        title={title}
        className={`flex w-full items-center gap-1.5 px-3 py-1.5 text-left hover:bg-edge disabled:cursor-default disabled:opacity-60 ${strong ? "text-accent" : "text-gray-200"}`}
      >
        {Icon && <Icon />}
        {label}
        {busy && <span className="octo-spinner" aria-hidden />}
      </button>
      <div role="status" className={note ? "break-words px-3 pb-1.5 text-[11px] leading-snug text-muted" : ""}>{note}</div>
    </>
  );
}
