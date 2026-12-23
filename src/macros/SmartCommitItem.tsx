import { useEffect, useState } from "react";
import type { ShellController } from "../shell/ShellController";
import { currentBranchScript } from "../platform/shellScripts";
import { captureOut } from "../util/capture";
import { smartCommit } from "./smartCommit";
import { Icon } from "../ui/icons";

/** Smart Commit as a row of the project's tab menu, for git projects only. What
 *  it found stays under the row until the menu closes, since the command it
 *  leaves in the input says nothing about the files it left out. */
export function SmartCommitItem({ controller, onReady }: { controller: ShellController; onReady?: () => void }) {
  const cwd = controller.getCwd();
  const [repo, setRepo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    if (!cwd) return;
    let live = true;
    void captureOut(cwd, currentBranchScript()).then((b) => { if (live) setRepo(!!b); }).catch(() => {});
    return () => { live = false; };
  }, [cwd]);

  if (!repo) return null;

  const onClick = async () => {
    setBusy(true);
    try {
      const { text, ready } = await smartCommit(controller);
      setMsg(text);
      if (ready) onReady?.();
    } catch (e) {
      setMsg(`Smart Commit failed: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <button
        onClick={() => void onClick()}
        disabled={busy}
        title="Put a commit of only the files this tab's agent edited since the last commit in the input, with a message the AI writes. Nothing runs until you press Enter, and it never pushes."
        className="block w-full whitespace-nowrap px-3 py-1.5 text-left text-xs text-gray-200 hover:bg-edge disabled:opacity-70"
      >
        <span className="inline-flex items-center gap-2">
          {busy && <span className="octo-spinner" aria-hidden />}
          <Icon name="sparkles" className="h-3.5 w-3.5 text-muted" /> Smart Commit
        </span>
      </button>
      {msg && <div className="px-3 pb-1 text-[10px] text-muted">{msg}</div>}
    </div>
  );
}
