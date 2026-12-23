// Local LLM's "Agent assignment" toggle (Cloud API / Local LLM) for the
// orchestrator, coding agents and reviewer. The provider and model it changes
// are the same ones Profiles & AI sets, so the toggle must never replace a cloud
// choice made there: "Cloud API" on a role that is already on the cloud does
// nothing, and coming back from local restores the cloud choice it had before.

import type { AgentProvider } from "../agents/providers";

export interface RoleChoice {
  provider: AgentProvider;
  model: string | null;
}

const LOCAL: AgentProvider = "acp-ollama";

/** What "Cloud API" sets, or null when the role is on the cloud already.
 *  `before` is the cloud choice remembered when the role went local. */
export function cloudChoice(current: RoleChoice, before: RoleChoice | null): RoleChoice | null {
  if (current.provider !== LOCAL) return null;
  if (before && before.provider !== LOCAL) return before;
  return { provider: "claude", model: null };
}

/** What "Local LLM" sets, or null when there's nothing to change. A local role
 *  keeps a model that is still downloaded; one with no model, or a model since
 *  deleted, gets the first downloaded one. `localModels` are the downloaded
 *  models as picker values. */
export function localChoice(current: RoleChoice, localModels: string[]): RoleChoice | null {
  const first = localModels[0] ?? null;
  if (current.provider === LOCAL) {
    if (current.model && localModels.includes(current.model)) return null;
    return first ? { provider: LOCAL, model: first } : null;
  }
  return { provider: LOCAL, model: first };
}
