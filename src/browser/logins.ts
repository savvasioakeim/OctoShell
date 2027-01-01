// The sign-ins that a user keeps for tests: each is a browser profile of its own, in which the
// user signed in once. Here are only its name and address. What it is signed in with stays in the
// browser's own files, and no agent sees it.
import type { SavedProject } from "../projects/closedProjects";
import { samePath } from "../projects/closedProjects";
import { KEY, loadJSON, saveJSON } from "../util/persist";

export interface Login {
  id: string;
  name: string;
  /** The project's folder. Its worktrees have it too. */
  cwd: string;
  url: string;
  /** Sites it may open without asking. */
  sites: string[];
  /** When the user last signed in. */
  at?: number;
}

export const savedLogins = () => loadJSON<Login[]>(KEY.browserLogins, []);
export const saveLogins = (all: Login[]) => saveJSON(KEY.browserLogins, all);

/** The folder of the project itself, for that of a worktree. */
export function projectOf(cwd: string, projects = loadJSON<SavedProject[]>(KEY.projects, [])): string {
  return projects.find((p) => samePath(p.cwd, cwd))?.worktree?.repoRoot ?? cwd;
}

export const loginsOf = (cwd: string, all: Login[]) => all.filter((l) => samePath(l.cwd, projectOf(cwd)));

/** Which profile it is. */
export const profileOf = (cwd: string, login?: Login) => (login ? `${login.cwd}#${login.id}` : cwd);
