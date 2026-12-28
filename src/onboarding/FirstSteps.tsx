// The first minutes, after the check of the tools: whether an agent is logged in, a
// folder, something to ask. A card in the middle column and not a window over it, as the
// first task goes in the input under it. It never logs in for you: it says how.

import { useEffect, useState } from "react";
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

const LOGIN = { claude: "claude auth login", codex: "codex login" };

const defaultDirs = () => {
  const { profileId } = settingsStore.getSnapshot().agent;
  return { claude: settingsStore.configDirFor(profileId, "claude"), codex: settingsStore.configDirFor(profileId, "acp-codex") };
};

export function FirstSteps({
  controller,
  project,
  onFolder,
  onClose,
}: {
  /** The session in front. */
  controller: ShellController;
  /** The name of the project in front. Without one the card has the column to itself. */
  project: string | null;
  onFolder: () => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<"account" | "project" | "task">("account");
  const [accounts, setAccounts] = useState<Accounts | null>(null);
  const [asked, setAsked] = useState(0);
  const [codexForAll, setCodexForAll] = useState(true);
  const { agentBusy, agentProvider } = useShell(controller);
  const { orchestrator } = useSettings();

  // Asked again on coming back to the window: the login happens elsewhere.
  useEffect(() => {
    const again = () => setAsked((n) => n + 1);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, []);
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
  }, [step, asked]);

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
  // Whom the first task would go to, if it is known not to be logged in.
  const loggedOut = agentProvider === "claude" && claudeOut ? "claude" : agentProvider === "acp-codex" && accounts && !accounts.codex ? "codex" : null;
  const leaveAccount = () => {
    const codex = { provider: "acp-codex", model: null, profileId: null } as const;
    if (onlyCodex && settingsStore.getSnapshot().agent.provider === "claude") settingsStore.setAgentDefaults(codex);
    if (onlyCodex && codexForAll && orchestrator.provider === "claude") settingsStore.setOrchestratorDefaults(codex);
    setStep(project ? "task" : "project");
  };

  const at = { account: 1, project: 2, task: 3 }[step];
  const title = { account: "Your agents", project: "Choose a project", task: "Give it a first task" }[step];

  return (
    <div className={!project ? "flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6" : "shrink-0 p-2 pb-0"}>
      <section aria-label="First steps" className={`w-full rounded-xl border border-accent/40 bg-card p-4 ${project ? "" : "max-w-lg"}`}>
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
              OctoShell has no account of its own. The agents use the login their CLI has on this computer.
            </p>
            <ul className="mt-3 space-y-2">
              <Agent name="Claude Code" state={accounts && accounts.claude} />
              <Agent name="Codex" state={accounts && (accounts.codex ? "in" : "out")} />
            </ul>
            {accounts && !ready && (
              <p className="mt-2 text-xs leading-relaxed text-muted">
                To use one, log in from any terminal: <code className="font-mono text-gray-100">{LOGIN.claude}</code> or <code className="font-mono text-gray-100">{LOGIN.codex}</code>.
              </p>
            )}
            {onlyCodex && <p className="mt-2 text-xs text-muted">New projects will use Codex. Each one can change it above its input.</p>}
            {onlyCodex && orchestrator.provider === "claude" && (
              <label className="mt-2 flex items-center gap-2 text-xs text-gray-100">
                <input type="checkbox" checked={codexForAll} onChange={(e) => setCodexForAll(e.target.checked)} className="accent-accent" />
                Use Codex for the orchestrator too. It works with Claude otherwise.
              </label>
            )}
            <div className="mt-4 flex items-center gap-2">
              <button onClick={leaveAccount} className={MAIN}>Continue</button>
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

        {step === "task" && (
          <>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Choose one and it goes in the input of {project ?? "this project"}, where you can change it. Nothing is sent until you press Enter.
            </p>
            {loggedOut && (
              <p className="mt-2 text-xs leading-relaxed text-amber-300">
                {loggedOut === "claude" ? "Claude Code" : "Codex"} is not logged in yet, so a task would end with an error. Run <code className="font-mono">{LOGIN[loggedOut]}</code> first, or send <code className="font-mono">/login</code> to the agent.
              </p>
            )}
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

function Agent({ name, state }: { name: string; state: Accounts["claude"] | null }) {
  const said = { in: "Logged in", out: "Not logged in", missing: "Not found on this computer", unknown: "Could not tell" };
  return (
    <li className="flex items-center gap-2 rounded-lg border border-edge bg-panel px-3 py-2 text-sm">
      <span className="text-gray-100">{name}</span>
      <span className={`ml-auto text-xs ${state === "in" ? "font-medium text-emerald-400" : "text-muted"}`}>
        {state === "in" && <CheckIcon />} {state ? said[state] : "Checking…"}
      </span>
    </li>
  );
}
