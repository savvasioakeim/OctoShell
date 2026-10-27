/** `dir` as seen from `folder`: a relative entry (`..`, `../shared`) becomes
 *  `folder/dir`, anything starting at the root, a drive or `~` stays. A worktree
 *  that inherits its repo's list must read `..` from the repo, not from itself;
 *  the backend folds the dots. */
export function fromFolder(dir: string, folder: string): string {
  const d = dir.trim();
  if (!d || /^(~|\/|\\|[A-Za-z]:[\\/])/.test(d)) return d;
  return `${folder.replace(/[\\/]+$/, "")}/${d}`;
}
