import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ShellController } from "../shell/ShellController";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import {
  currentBranchScript,
  prCommentsScript,
  prCreateScript,
  prViewJsonScript,
  pushBranchScript,
} from "../platform/shellScripts";
import { captureOut } from "../util/capture";
import { Icon, type IconName } from "../ui/icons";
import { settingsStore } from "../settings/settingsStore";

/**
 * One stateful button that walks a branch through its PR lifecycle:
 *
 *   Create → Check → Resolve → Update → Check → … → Done
 *
 * - **Create**: on a Claude tab whose project has a `create-pr` skill, run it in
 *   the tab's session, told to stop once the PR is ready for review. Otherwise
 *   push the branch + `gh pr create --fill`.
 * - **Check**: `gh pr view` → merged/closed ⇒ Done · new review feedback ⇒ Resolve.
 * - **Resolve**: feed the review comments to the agent to fix + commit (NO push),
 *   so you can review the agent's changes before they go up.
 * - **Update**: push the reviewed fixes, then return to Check. Loops until merge.
 *
 * State (PR number + phase) is kept per branch and persisted, so it survives
 * restarts and follows you as you switch branches. Needs the `gh` CLI (authed).
 */
type Phase = "create" | "check" | "resolve" | "update" | "done";
// `seen` = number of reviews/comments already handled, so re-checking doesn't
// re-trigger Update for feedback the agent already addressed.
type PrMap = Record<string, { pr: number; phase: Phase; seen: number }>;

interface GhPr {
  number: number;
  state: string; // OPEN | MERGED | CLOSED
  reviewDecision: string | null; // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
  /** Total reviews + issue comments — our "is there new feedback?" signal. */
  feedback: number;
}

async function cap(cwd: string, command: string): Promise<string> {
  return await captureOut(cwd, command);
}

/** The skill Create runs instead of `gh pr create --fill` when the project has it. */
const CREATE_PR_SKILL = "create-pr";

/** What Create sends the agent: the skill, plus where to stop. Typed as a slash
 *  command, so it reaches Claude as is and the text after it is the skill's
 *  arguments. */
const CREATE_PR_PROMPT =
  `/${CREATE_PR_SKILL} Stop as soon as the PR is open and ready for review. Don't merge it, and don't wait for reviews.`;

/** Whether Create should hand over to the project's `create-pr` skill: a native
 *  Claude tab (slash commands only pass through there, so Codex keeps `gh`), a
 *  project skill by that name, and not turned off in Settings. */
async function hasCreatePrSkill(controller: ShellController, cwd: string): Promise<boolean> {
  const snap = controller.getSnapshot();
  if (snap.agentProvider !== "claude") return false;
  if (settingsStore.getSnapshot().skillsOff.includes(CREATE_PR_SKILL)) return false;
  try {
    const skills = await invoke<{ name: string; source: string }[]>("list_skills", {
      configDir: snap.agentConfigDir,
      cwd,
    });
    return skills.some((s) => s.source === "project" && s.name === CREATE_PR_SKILL);
  } catch {
    return false;
  }
}

/** The last thing a command printed, to say why it failed. */
function lastLine(out: string): string {
  return out.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
}

async function queryPr(cwd: string): Promise<GhPr | null> {
  try {
    const out = await cap(cwd, prViewJsonScript());
    if (!out) return null;
    const j = JSON.parse(out);
    return {
      number: j.number,
      state: j.state,
      reviewDecision: j.reviewDecision ?? null,
      feedback: (j.reviews?.length ?? 0) + (j.comments?.length ?? 0),
    };
  } catch {
    return null;
  }
}

const TITLE =
  "Smart PR takes this branch's PR through Create (the project's create-pr skill, or push and gh pr create), " +
  "Check, Resolve (the agent fixes and commits) and Update (push), until it's merged.";

export function SmartPrButton({
  controller,
  active = true,
  asMenuItem = false,
  onAgent,
}: {
  controller: ShellController;
  /** Only the visible project should poll git/GitHub. With every project's panel
   *  kept mounted, an unguarded window-focus listener here would fire one git +
   *  `gh` probe PER PROJECT on every focus/alt-tab — an N-way freeze. */
  active?: boolean;
  /** Render as a full-width row of a menu (the project's tab menu) instead of a button. */
  asMenuItem?: boolean;
  /** Called after a step hands work to the tab's agent, so the menu can show
   *  that tab. */
  onAgent?: () => void;
}) {
  const cwd = controller.getCwd();
  const id = controller.sessionId;
  const [branch, setBranch] = useState("");
  const [map, setMap] = useState<PrMap>(() => loadJSON<PrMap>(KEY.pr(id), {}));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => { saveJSON(KEY.pr(id), map); }, [id, map]);

  // Read the latest map without making refreshBranch depend on it.
  const mapRef = useRef(map);
  useEffect(() => { mapRef.current = map; }, [map]);

  // Detect the current branch and, the first time we see a branch, derive its
  // state from GitHub: an open PR ⇒ start at "check", otherwise "create".
  const refreshBranch = useCallback(async () => {
    if (!cwd) { setBranch(""); return; }
    let b = "";
    try {
      b = await cap(cwd, currentBranchScript());
    } catch {
      setBranch("");
      return;
    }
    setBranch(b);
    if (b && !mapRef.current[b]) {
      const pr = await queryPr(cwd); // queries the current branch's PR
      if (pr && pr.state === "OPEN") {
        setMap((m) => (m[b] ? m : { ...m, [b]: { pr: pr.number, phase: "check", seen: 0 } }));
      }
    }
  }, [cwd]);
  useEffect(() => { if (active) void refreshBranch(); }, [active, refreshBranch]);

  // Re-detect the branch after a shell command finishes (catches `git checkout`)
  // and when the window regains focus (branch changed outside the app) — but ONLY
  // for the active project, so N mounted panels don't each probe git+gh on focus.
  useEffect(() => {
    if (!active) return;
    let prevBusy = false;
    const recheck = () => void refreshBranch();
    const unsub = controller.subscribe(() => {
      const s = controller.getSnapshot();
      if (prevBusy && !s.busy) recheck();
      prevBusy = s.busy;
    });
    window.addEventListener("focus", recheck);
    return () => { unsub(); window.removeEventListener("focus", recheck); };
  }, [active, controller, refreshBranch]);

  if (!cwd || !branch) return null; // only for git projects

  const entry = map[branch];
  const phase: Phase = entry?.phase ?? "create";
  const setEntry = (p: Phase, pr?: number, seen?: number) =>
    setMap((m) => ({
      ...m,
      [branch]: { pr: pr ?? entry?.pr ?? 0, phase: p, seen: seen ?? entry?.seen ?? 0 },
    }));
  const flash = (t: string) => { setMsg(t); window.setTimeout(() => setMsg(""), 4000); };

  const run = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try { await fn(); } catch (e) { flash(String(e)); } finally { setBusy(false); }
  };

  const doCreate = run(async () => {
    let pr = await queryPr(cwd);
    // The project's own way first. The skill pushes and opens the PR itself, in
    // the agent's turn, so the PR number is picked up by the next Check.
    if (!pr && (await hasCreatePrSkill(controller, cwd))) {
      // A busy agent would get the skill pushed into its running turn.
      if (controller.getSnapshot().agentBusy) { flash("The agent is busy. Try again when its turn ends."); return; }
      controller.setMode("agent");
      controller.runAgent(CREATE_PR_PROMPT);
      setEntry("check", 0, 0);
      flash(`Sent /${CREATE_PR_SKILL} to the agent. Press Check once it has opened the PR.`);
      onAgent?.();
      return;
    }
    await cap(cwd, pushBranchScript(branch, true));
    let out = "";
    if (!pr) { out = await cap(cwd, prCreateScript()); pr = await queryPr(cwd); }
    // seen=0 so any feedback already on the PR (e.g. when adopting an existing
    // one) shows up as actionable on the next Check.
    if (pr) { setEntry("check", pr.number, 0); flash(`PR #${pr.number} ready`); }
    else flash(lastLine(out) ? `No PR was created. gh said: ${lastLine(out)}` : "No PR was created.");
  });

  const doCheck = run(async () => {
    const pr = await queryPr(cwd);
    if (!pr) {
      // The create-pr skill may still be opening it: no number yet, agent at work.
      if (entry && !entry.pr && controller.getSnapshot().agentBusy) {
        flash("No PR yet. The agent is still working on it.");
        return;
      }
      setEntry("create");
      flash("No PR for this branch");
      return;
    }
    if (pr.state === "MERGED" || pr.state === "CLOSED") { setEntry("done", pr.number); flash(pr.state); return; }
    // New feedback (formal CHANGES_REQUESTED, or any review/comment we haven't
    // handled yet — needed since you can't request-changes on your own PR).
    const hasNew = pr.reviewDecision === "CHANGES_REQUESTED" || pr.feedback > (entry?.seen ?? 0);
    if (hasNew) { setEntry("resolve", pr.number); flash("New comments. Press Resolve."); }
    else {
      // After the create-pr skill, this is where the PR's number is learned.
      if (pr.number !== entry?.pr) setEntry("check", pr.number);
      flash(pr.reviewDecision === "APPROVED" ? "Approved, ready to merge" : "No new comments");
    }
  });

  // Resolve: the agent reads the review comments and fixes the code + commits,
  // but does NOT push — so you can review the changes before they go up.
  const doResolve = run(async () => {
    const n = entry!.pr;
    const comments = await cap(cwd, prCommentsScript(n));
    const pr = await queryPr(cwd);
    controller.runAgent(
      `Changes were requested on PR #${n}. Read the review comments below, ` +
        `make the required code fixes and **commit** them. ` +
        `Do NOT push — that happens manually after review.\n\n${comments}`,
    );
    // Mark this feedback as handled so the loop converges after the push.
    setEntry("update", n, pr?.feedback ?? entry?.seen ?? 0);
    flash("Sent to the agent. Review its changes, then press Update.");
    onAgent?.();
  });

  // Update: push the agent's (reviewed) fixes, then back to Check.
  const doUpdate = run(async () => {
    const n = entry!.pr;
    await cap(cwd, pushBranchScript(branch, false));
    setEntry("check", n);
    flash("Pushed. Press Check.");
  });

  const doDone = () => setMap((m) => { const c = { ...m }; delete c[branch]; return c; });

  // 0 until Check learns the number of a PR the create-pr skill opened.
  const n = entry?.pr ? ` #${entry.pr}` : "";
  const highlight = "border border-accent/60 bg-accent/25 hover:bg-accent/30 text-gray-100";
  const plain = "bg-edge/70 hover:bg-accent/30";
  const cfg: Record<Phase, { label: string; icon: IconName; brand?: boolean; onClick: () => void; cls: string }> = {
    create: { label: "Create PR", icon: "git-pull-request-create", onClick: doCreate, cls: plain },
    check: { label: `Check PR${n}`, icon: "git-pull-request", onClick: doCheck, cls: plain },
    resolve: { label: `Resolve changes${n}`, icon: "agent", brand: true, onClick: doResolve, cls: highlight },
    update: { label: `Update PR${n}`, icon: "git-pull-request", onClick: doUpdate, cls: highlight },
    done: { label: `Merged${n}`, icon: "circle-check", onClick: doDone, cls: plain },
  };
  const c = cfg[phase];
  // Resolve/Update need the user's attention — flag them even inside the menu.
  const actionable = phase === "resolve" || phase === "update";

  if (asMenuItem) {
    return (
      <div>
        <button
          onClick={c.onClick}
          disabled={busy}
          title={TITLE}
          className={`block w-full whitespace-nowrap px-3 py-1.5 text-left text-xs hover:bg-edge disabled:opacity-70 ${
            actionable ? "text-accent" : "text-gray-200"
          }`}
        >
          <span className="inline-flex items-center gap-2">
            {busy && <span className="octo-spinner" aria-hidden />}
            <Icon name={c.icon} brand={c.brand} className="h-3.5 w-3.5" />
            {c.label}
          </span>
        </button>
        {msg && (
          <div className="px-3 pb-1 text-[10px] text-muted">{msg}</div>
        )}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1.5">
      {msg && (
        <span className="truncate text-[11px] text-muted" style={{ maxWidth: 180 }} title={msg}>
          {msg}
        </span>
      )}
      <button
        onClick={c.onClick}
        disabled={busy}
        title={TITLE}
        className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs disabled:opacity-70 ${c.cls}`}
      >
        <span className="inline-flex items-center gap-1.5">
          {busy && <span className="octo-spinner" aria-hidden />}
          <Icon name={c.icon} brand={c.brand} className="h-3.5 w-3.5" />
          {c.label}
        </span>
      </button>
    </div>
  );
}
