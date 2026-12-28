// The workspaces of OctoShell, one entry each. The hub draws a card per entry, and App
// asks for a screen and a status for each id, so a new one can't be half added.
// Only what is ready goes here: everything listed is shown.
import { EditorIcon } from "../ui/icons";

export type WorkspaceId = "coding";

export const WORKSPACES: { id: WorkspaceId; name: string; about: string; Icon: typeof EditorIcon }[] = [
  { id: "coding", name: "Coding", about: "Agents, terminals and git for your projects.", Icon: EditorIcon },
];

/** What was in front when the app closed, from its stored form. Null is the hub. */
export function readWorkspace(saved: string, hasProjects: boolean): WorkspaceId | null {
  // Nothing stored yet: someone from before the hub was in the coding workspace.
  if (!saved) return hasProjects ? "coding" : null;
  return WORKSPACES.find((w) => w.id === saved)?.id ?? null;
}
