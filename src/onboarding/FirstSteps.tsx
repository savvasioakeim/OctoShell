// The first minutes, after the check of the tools: an account, a folder, something to
// ask. A card in the middle column and not a window over it, because the sign-in runs in
// the terminal under it and the first task goes in the input there.

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ShellController } from "../shell/ShellController";
import { useShell } from "../shell/useShell";
import { settingsStore, useSettings } from "../settings/settingsStore";
import { CheckIcon, CloseIcon, FolderIcon } from "../ui/icons";

interface Accounts {
  claude: "in" | "out" | "missing" | "unknown";
  codex: boolean;
}

const TASKS = [
  { label: "Explain this project to me", text: "Explain what this project does and how its parts fit together. Do not change anything." },
  { label: "Run the tests", text: "Find out how the tests of this project are run, run them, and tell me what fails and why. Do not change anything yet." },
  { label: "Find something to improve", text: "Find one small thing worth improving in this project and explain it. Wait for my answer before you change anything." },
];

const MAIN = "btn-grad rounded-lg px-4 py-1.5 text-sm font-semibold";
const PLAIN = "rounded-lg border border-edge bg-card px-3 py-1.5 text-sm text-gray-100 transition-colors hover:border-accent disabled:opacity-50";
const SKIP = "rounded-lg px-3 py-1.5 text-sm text-muted transition-colors hover:text-gray-100";

const defaultDirs = () => {
  const { profileId } = settingsStore.getSnapshot().agent;
  return { claude: settingsStore.configDirFor(profileId, "claude"), codex: settingsStore.configDirFor(profileId, "acp-codex") };
};

export function FirstSteps({
  controller,
  project,
  alone,
  onFolder,
  onClose,
}: {
  /** The session in front: the project's, or the one that stands in while there is none. */
  controller: ShellController;
  /** The name of the project in front, if there is one. */
  project: string | null;
  /** Nothing is under the card, so it takes the middle of the column. */
  alone: boolean;
  onFolder: () => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<"account" | "project" | "task">("account");
  const [accounts, setAccounts] = useState<Accounts | null>(null);
  const [asked, setAsked] = useState(0);
  const [codexForAll, setCodexForAll] = useState(true);
  const { busy, agentBusy, agentProvider } = useShell(controller);
  const { orchestrator } = useSettings();

  // Asked again when the terminal comes to rest: what ran there may be the sign-in.
  // CMD and WSL never tell, so there is a button for it too.
  useEffect(() => {
    if (step === "project") return;
    let gone = false;
    const { claude, codex } = defaultDirs();
    invoke<Accounts>("agent_accounts", { claudeDir: claude, codexDir: codex })
      .catch((): Accounts => ({ claude: "unknown", codex: false }))
      .then((a) => {
        if (!gone) setAccounts(a);
      });
    return () => {
      gone = true;
    };
  }, [step, busy, asked]);

  useEffect(() => {
    if (step === "project" && project) setStep("task");
  }, [step, project]);

  // The first task is on its way, which is all this was for.
  useEffect(() => {
    if (step === "task" && agentBusy) onClose();
  }, [step, agentBusy, onClose]);

  const ready = !!accounts && (accounts.claude === "in" || accounts.codex);
  const onlyCodex = !!accounts && accounts.claude !== "in" && accounts.codex;
  const claudeOut = accounts?.claude === "out" || accounts?.claude === "missing";
  // Whom the first task would go to, if it is known to have no account.
  const signedOut = agentProvider === "claude" && claudeOut ? "Claude Code" : agentProvider === "acp-codex" && accounts && !accounts.codex ? "Codex" : null;
  // What this card moved to Codex, to move back if Claude gets an account after all.
  const moved = useRef({ agent: false, orchestrator: false });
  const leaveAccount = () => {
    const { agent, orchestrator } = settingsStore.getSnapshot();
    const codex = { provider: "acp-codex", model: null, profileId: null } as const;
    const claude = { provider: "claude", model: null, profileId: null } as const;
    if (onlyCodex && agent.provider === "claude") {
      settingsStore.setAgentDefaults(codex);
      moved.current.agent = true;
    }
    if (onlyCodex && codexForAll && orchestrator.provider === "claude") {
      settingsStore.setOrchestratorDefaults(codex);
      moved.current.orchestrator = true;
    }
    if (accounts?.claude === "in") {
      if (moved.current.agent) settingsStore.setAgentDefaults(claude);
      if (moved.current.orchestrator) settingsStore.setOrchestratorDefaults(claude);
      moved.current = { agent: false, orchestrator: false };
    }
    setStep(project ? "task" : "project");
  };

  const at = { account: 1, project: 2, task: 3 }[step];
  const title = { account: "Sign in to an agent", project: "Choose a project", task: "Give it a first task" }[step];

  return (
    <div className={alone ? "flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6" : "shrink-0 p-2 pb-0"}>
      <section aria-label="First steps" className={`w-full rounded-xl border border-accent/40 bg-card p-4 ${alone ? "max-w-lg" : ""}`}>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted">Step {at} of 3</span>
          <span className="flex gap-1" aria-hidden>
            {[1, 2, 3].map((n) => (
              <span key={n} className={`h-1 w-5 rounded-full ${n <= at ? "bg-accent" : "bg-edge"}`} />
            ))}
          </span>
          <button onClick={onClose} title="Close the first steps" className="ml-auto rounded-sm px-1 text-muted hover:text-gray-100">
            <CloseIcon />
          </button>
        </div>
        <h2 className="mt-2 text-base font-semibold text-gray-100">{title}</h2>

        {step === "account" && (
          <>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              {busy && accounts?.claude !== "in"
                ? "The sign-in runs in the terminal below and opens your browser. This goes on when it ends."
                : "OctoShell has no account of its own. The agents work with yours, and one is enough."}
            </p>
            <ul className="mt-3 space-y-2">
              <Account name="Claude Code" state={accounts && accounts.claude} busy={busy} onSignIn={() => controller.signInTo(defaultDirs().claude)} />
              <Account name="Codex" state={accounts && (accounts.codex ? "in" : "out")} busy={busy} onSignIn={() => controller.signInToCodex(defaultDirs().codex)} />
            </ul>
            {onlyCodex && <p className="mt-2 text-xs text-muted">New projects will use Codex. Each one can change it above its input.</p>}
            {onlyCodex && orchestrator.provider === "claude" && (
              <label className="mt-2 flex items-center gap-2 text-xs text-gray-100">
                <input type="checkbox" checked={codexForAll} onChange={(e) => setCodexForAll(e.target.checked)} className="accent-accent" />
                Use Codex for the orchestrator too. It works with Claude otherwise.
              </label>
            )}
            <div className="mt-4 flex items-center gap-2">
              {ready && <button onClick={leaveAccount} className={MAIN}>Continue</button>}
              {(!ready || busy) && (
                <button onClick={() => { setAccounts(null); setAsked((n) => n + 1); }} disabled={!accounts} className={PLAIN}>Check again</button>
              )}
              {!ready && <button onClick={leaveAccount} className={SKIP}>Skip</button>}
            </div>
          </>
        )}

        {step === "project" && (
          <>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              A project is a folder on this computer. OctoShell opens a terminal in it and gives it an agent of its own.
            </p>
            <div className="mt-4 flex items-center gap-2">
              <button onClick={onFolder} className={MAIN}><FolderIcon /> Choose a folder</button>
              <button onClick={onClose} className={SKIP}>Skip</button>
            </div>
          </>
        )}

        {step === "task" && signedOut && (
          <>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              The agent of {project ?? "this project"} is {signedOut}, which has no account here yet. A task would end with an error.
            </p>
            <div className="mt-4 flex items-center gap-2">
              <button onClick={() => setStep("account")} className={MAIN}>Back to the sign-in</button>
              <button onClick={onClose} className={SKIP}>Skip</button>
            </div>
          </>
        )}

        {step === "task" && !signedOut && (
          <>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Choose one and it goes in the input of {project ?? "this project"}, where you can change it. Nothing is sent until you press Enter.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {TASKS.map((t) => (
                <button key={t.label} onClick={() => controller.proposeTask(t.text)} className={PLAIN}>{t.label}</button>
              ))}
              <button onClick={onClose} className={SKIP}>Skip</button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function Account({ name, state, busy, onSignIn }: { name: string; state: Accounts["claude"] | null; busy: boolean; onSignIn: () => void }) {
  return (
    <li className="flex min-h-10 items-center gap-2 rounded-lg border border-edge bg-panel px-3 py-1.5 text-sm">
      <span className="text-gray-100">{name}</span>
      <span className="ml-auto" />
      {state === null && <span className="text-xs text-muted">Checking…</span>}
      {state === "missing" && <span className="text-xs text-muted">Not found on this computer</span>}
      {state === "unknown" && <span className="text-xs text-muted">Could not tell</span>}
      {state === "in" && <span className="text-xs font-medium text-emerald-400"><CheckIcon /> Signed in</span>}
      {(state === "out" || state === "unknown") && (
        <button onClick={onSignIn} disabled={busy} aria-label={`Sign in to ${name}`} className="rounded-md border border-accent/50 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/15 disabled:opacity-50">
          Sign in
        </button>
      )}
    </li>
  );
}
