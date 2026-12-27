/** Pick open pull requests of a project, and see how they do together. */
import { useEffect, useRef, useState } from "react";
import { openQaSession, orchestratorReady, sendPlanToOrchestrator } from "../strategy/orchestratorBridge";
import type { ShellController } from "../shell/ShellController";
import { notify } from "../util/notify";
import { qaChecks } from "./qaChecks";
import { qaHistory } from "./qaHistory";
import { FIX, commonBase, installsLine, leftOutLine, report, testsLine, wantsFix, type Outcome, type Pr } from "./together";
import { openPrs, qaOf, runTogether } from "./runTogether";
import { FixIcon } from "../ui/icons";

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function TogetherDialog({ name, cwd, worktree, onClose }: {
  name: string;
  cwd: string;
  worktree: (branch: string) => Promise<{ controller: ShellController } | { error: string }>;
  onClose: () => void;
}) {
  const [open, setOpen] = useState<Pr[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ outcome: Outcome; qa: string | null } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  /** Closed meanwhile: it goes on, and says how it went in a notification. */
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    void openPrs(cwd).then(
      (prs) => {
        setOpen(prs);
        setPicked(new Set(prs.filter((p) => !p.isDraft && !p.isCrossRepository).map((p) => p.number)));
      },
      (e) => setError(`The open pull requests could not be read: ${said(e)}`),
    );
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      gone.current = true;
      document.removeEventListener("keydown", onKey, true);
    };
  }, [cwd]);

  const prs = open?.filter((p) => picked.has(p.number)) ?? [];
  const base = open && commonBase(prs, open);
  const problem = prs.length > 1 && !base ? "These lead to different branches. Pick ones that lead to the same." : "";

  const start = async () => {
    setError("");
    setStep("Starting…");
    try {
      const outcome = await runTogether({ cwd, picked: prs, open: open!, worktree, onStep: setStep });
      const qa = outcome.merged.length ? qaHistory.add({ items: qaOf(name, cwd, outcome), title: `${name}: ${outcome.merged.map((p) => `#${p.number}`).join(", ")} together` }) : null;
      if (qa) qaChecks.auto(qa);
      setDone({ outcome, qa });
      if (gone.current) notify(`🐙 ${name}: pull requests together`, `${testsLine(outcome)}${outcome.leftOut.length ? ` ${outcome.leftOut.length} left out.` : ""} The QA is in QA history.`);
    } catch (e) {
      setError(said(e));
      if (gone.current) notify(`🐙 ${name}: pull requests together`, said(e));
    } finally {
      setStep("");
    }
  };

  const button = "rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 hover:bg-edge";
  const main = "rounded-lg bg-accent/25 px-3 py-1.5 text-sm font-semibold text-gray-100 hover:bg-accent/35 disabled:opacity-50";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Test pull requests together" onClick={(e) => e.stopPropagation()} className="flex max-h-[80vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl">
        <div className="border-b border-edge p-3">
          <h2 className="text-sm font-semibold text-gray-100">Test pull requests of {name} together</h2>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">
            OctoShell merges them into a worktree of their own and runs the project's tests there. Nothing changes on GitHub or in your branches.
          </p>
        </div>

        <div role="status" className="min-h-24 flex-1 overflow-y-auto p-3 text-xs leading-relaxed text-gray-200">
          {!open && !error && <p className="text-muted">Asking GitHub for the open pull requests…</p>}
          {open && !open.length && <p className="text-muted">There are no open pull requests.</p>}
          {!done && open && open.length > 0 && (
            <ul className="space-y-0.5">
              {open.map((p) => (
                <li key={p.number}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-edge/50">
                    <input
                      type="checkbox"
                      aria-label={`#${p.number}`}
                      disabled={!!step}
                      checked={picked.has(p.number)}
                      onChange={() => setPicked((was) => { const now = new Set(was); if (!now.delete(p.number)) now.add(p.number); return now; })}
                      className="accent-accent"
                    />
                    <span className="shrink-0 text-muted">#{p.number}</span>
                    <span className="min-w-0 flex-1 truncate" title={p.title}>{p.title}</span>
                    {p.isDraft && <span className="shrink-0 text-[10px] text-muted">draft</span>}
                    {p.isCrossRepository && <span className="shrink-0 text-[10px] text-amber-300" title="Trying it runs its code on your computer. Read it first.">from a fork</span>}
                    <span className="max-w-40 shrink-0 truncate font-mono text-[10px] text-muted" title={`${p.headRefName} into ${p.baseRefName}`}>→ {p.baseRefName}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {done && <Result outcome={done.outcome} />}
          {problem && <p className="mt-2 text-amber-300">{problem}</p>}
          {error && <p className="mt-2 break-words text-red-300">{error}</p>}
          {step && <p className="mt-2 text-accent"><span className="animate-pulse">●</span> {step}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-edge p-3">
          {step && <span className="mr-auto text-[11px] text-muted">You can close this. A notification will say how it went.</span>}
          <button onClick={onClose} className={button}>{done || step ? "Close" : "Cancel"}</button>
          {!done && <button onClick={() => void start()} disabled={!base || !!step} className={main}>{prs.length ? `Test ${prs.length} together` : "Test together"}</button>}
          {done && wantsFix(done.outcome) && orchestratorReady() && (
            <button
              onClick={() => { sendPlanToOrchestrator({ text: `${report(name, done.outcome)}\n\n${FIX}`, newChat: false }); onClose(); }}
              title="It sends the fix to the agent of the later pull request, which pushes it to that pull request. You confirm it first, unless Auto is on."
              className={button}
            >
              <FixIcon /> Have the orchestrator fix it
            </button>
          )}
          {done?.qa && orchestratorReady() && (
            <button onClick={() => { openQaSession(done.qa!); onClose(); }} className={main}>Open QA</button>
          )}
        </div>
      </div>
    </div>
  );
}

function Result({ outcome: o }: { outcome: Outcome }) {
  const tone = o.tests === "passed" ? "text-emerald-300" : o.tests === "failed" ? "text-red-300" : "text-muted";
  return (
    <div className="space-y-2">
      <p>{o.merged.length ? <>Together in <b>{o.branch}</b>: {o.merged.map((p) => `#${p.number}`).join(", ")}</> : "None of them could be merged."}</p>
      {o.leftOut.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-200">
          <p className="font-semibold">Left out</p>
          {o.leftOut.map((l) => <p key={l.pr.number} className="break-words">#{l.pr.number} {leftOutLine(l, o.base)}</p>)}
        </div>
      )}
      {o.merged.length > 0 && <p className={tone}>{testsLine(o)}</p>}
      {o.why && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-well/60 p-2 text-[11px] text-gray-300">{o.why}</pre>}
      {o.installs.length > 0 && <p className="text-muted">{installsLine(o)}</p>}
    </div>
  );
}
