// What one orchestrator chat runs on. Each chat can pick its own model, effort
// and account from its status row; whatever it hasn't picked follows Settings.
// Pure, so scripts/tests/chatRun.test.mjs can run it.

/** A key that's absent follows Settings. `null` is a pick too: the CLI's own
 *  model, the CLI's own effort, or the home folder's login. */
export interface ChatRun {
  model?: string | null;
  effort?: string | null;
  profileId?: string | null;
}

export interface RunDefaults {
  model: string | null;
  profileId: string | null;
}

export function resolveRun(run: ChatRun | undefined, defaults: RunDefaults): { model: string | null; effort: string | null; profileId: string | null } {
  return {
    model: run?.model !== undefined ? run.model : defaults.model,
    // Settings has no effort for the orchestrator: unpicked, the CLI decides.
    effort: run?.effort ?? null,
    profileId: run?.profileId !== undefined ? run.profileId : defaults.profileId,
  };
}

/** `patch` with `undefined` for a key goes back to following Settings. */
export function withRun(run: ChatRun | undefined, patch: { [K in keyof ChatRun]: string | null | undefined }): ChatRun {
  const next: ChatRun = { ...run };
  for (const k of ["model", "effort", "profileId"] as const) {
    if (!(k in patch)) continue;
    if (patch[k] === undefined) delete next[k];
    else next[k] = patch[k];
  }
  return next;
}
