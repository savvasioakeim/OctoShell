// The workspaces of OctoShell, one entry each, in the order of the hub's four places: up left,
// up right, down left, down right. One that is not `ready` says that it is coming.
import { EditorIcon, ImageIcon, RecordingIcon, UnrealIcon } from "../ui/icons";

export type WorkspaceId = "coding" | "unreal" | "media" | "recording";

export const WORKSPACES: { id: WorkspaceId; name: string; about: string; Icon: typeof EditorIcon; ready: boolean }[] = [
  { id: "coding", name: "Coding", about: "Agents, terminals and git for your projects.", Icon: EditorIcon, ready: true },
  { id: "unreal", name: "Unreal Engine", about: "", Icon: UnrealIcon, ready: false },
  { id: "media", name: "Media", about: "", Icon: ImageIcon, ready: false },
  { id: "recording", name: "Recording", about: "Film what you and your agents make, with OBS.", Icon: RecordingIcon, ready: true },
];

/** What was in front when the app closed, from its stored form. Null is the hub. */
export function readWorkspace(saved: string, hasProjects: boolean): WorkspaceId | null {
  // Nothing stored yet: someone from before the hub was in the coding workspace.
  if (!saved) return hasProjects ? "coding" : null;
  return WORKSPACES.find((w) => w.ready && w.id === saved)?.id ?? null;
}
