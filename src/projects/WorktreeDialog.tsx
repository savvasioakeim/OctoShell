/** Closing or deleting a worktree: says what its folder holds that would be lost,
 *  before anything is deleted. */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ConfirmRemove } from "../ui/ConfirmRemove";

/** What `worktree_loss` answers (src-tauri/src/worktrees.rs). */
interface Loss {
  branch: string;
  files: string[];
  fileCount: number;
  commits: string[];
  commitCount: number;
  unpushed: number;
  problem: string | null;
}

const SHOWN = 6;

function Lost({ title, items, count }: { title: string; items: string[]; count: number }) {
  if (!count) return null;
  return (
    <div className="mt-2">
      <p className="text-gray-200">{title}</p>
      <ul className="mt-1 font-mono text-[11px]">
        {items.slice(0, SHOWN).map((f) => <li key={f} className="truncate" title={f}>{f}</li>)}
        {count > SHOWN && <li>and {count - SHOWN} more</li>}
      </ul>
    </div>
  );
}

export function WorktreeDialog({ name, path, open, onCancel, onConfirm }: {
  name: string;
  path: string;
  /** Open as a project: it can also just close and leave its folder. */
  open: boolean;
  onCancel: () => void;
  /** `lose`: the user saw work that would be lost and said yes. */
  onConfirm: (fromDisk: boolean, lose: boolean) => void;
}) {
  const [loss, setLoss] = useState<Loss | null>(null);
  const [ticked, setTicked] = useState<boolean | null>(null);
  useEffect(() => {
    let gone = false;
    void invoke<Loss>("worktree_loss", { path }).then((l) => !gone && setLoss(l));
    return () => { gone = true; };
  }, [path]);

  const loses = !!loss && loss.fileCount + loss.commitCount > 0;
  const can = !!loss && !loss.problem;
  const fromDisk = open ? can && (ticked ?? !loses) : true;
  return (
    <ConfirmRemove
      title={open ? `Close the worktree "${name}"?` : `Delete the worktree "${name}"?`}
      confirmLabel={open ? (fromDisk ? "Close and delete" : "Close worktree") : "Delete"}
      disabled={!open && !can}
      onCancel={onCancel}
      onConfirm={() => onConfirm(fromDisk, loses)}
      message={open ? "The project closes either way. Its folder can stay on disk, and you can open it again later with its history." : path}
    >
      {/* Room for the usual answer, so the buttons don't move under the pointer. */}
      <div role="status" className="mt-3 min-h-16 text-xs leading-relaxed text-muted">
        {!loss && "Checking for work that would be lost…"}
        {loss?.problem && <p className="text-gray-200">OctoShell won't delete this folder: {loss.problem}.</p>}
        {can && !loses && <p>All work in it is committed. Files that git ignores, such as .env or node_modules, go with the folder.</p>}
        {loses && (
          <div className="rounded-lg border border-red-400/40 bg-red-500/10 p-3">
            <p className="font-semibold text-red-300">Deleting the folder loses this for good:</p>
            <Lost title={`Not committed (${loss.fileCount})`} items={loss.files} count={loss.fileCount} />
            <Lost title={`Commits on no branch (${loss.commitCount})`} items={loss.commits} count={loss.commitCount} />
          </div>
        )}
        {can && loss.branch && (
          <p className="mt-2">
            The branch "{loss.branch}" stays in the repository
            {loss.unpushed > 0 && `, with ${loss.unpushed === 1 ? "1 commit that is" : `${loss.unpushed} commits that are`} not pushed yet`}.
          </p>
        )}
      </div>
      {open && (
        <label className={`mt-3 flex items-center gap-2.5 rounded-lg border border-edge bg-card/40 p-3 text-xs text-gray-200 ${can ? "cursor-pointer" : "opacity-60"}`}>
          <input type="checkbox" disabled={!can} checked={fromDisk} onChange={(e) => setTicked(e.target.checked)} className="h-3.5 w-3.5 accent-red-400" />
          Delete its folder from disk too
        </label>
      )}
    </ConfirmRemove>
  );
}
