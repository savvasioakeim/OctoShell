import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { EFFORT_LEVELS, modelsFor, supportsProfile, PROVIDERS } from "../agents/providers";
import { aliasFor, effortPillText, modelPillText } from "../agents/pillLabels";
import { OrchestratorStatus, prettyModel } from "../blocks/StatusRow";
import { profilesFor, useSettings } from "../settings/settingsStore";
import { resolveRun, type ChatRun } from "../orchestrator/chatRun";
import { Icon } from "../ui/icons";
import { useDismiss } from "../util/useDismiss";

const SEG = "shrink-0 whitespace-nowrap rounded-sm px-1 transition-colors hover:bg-edge hover:text-gray-200 focus-visible:text-gray-200";
const MENU = "absolute bottom-full left-0 z-30 mb-1 max-h-64 min-w-40 overflow-y-auto rounded-lg border border-edge bg-panel py-1 text-xs shadow-xl motion-safe:animate-[octofade_150ms_ease-out]";
const ROW = "flex w-full items-center justify-between gap-4 whitespace-nowrap px-2.5 py-1 text-left hover:bg-edge";

type Menu = "model" | "effort" | "account" | null;
type Picks = { [K in keyof ChatRun]: string | null | undefined };

const Dot = () => <span className="text-muted" aria-hidden>·</span>;

/** One line under the orchestrator's input, in the shape of a tab's status row:
 *  what this chat's next turn runs on, each a menu, and on the right the limits
 *  and the machine. Picks belong to the chat; "(default)" marks what Settings or
 *  the CLI's own settings would use, and picking it goes back to following them. */
export function OrchestratorRunRow({ session, run }: {
  session: { setRun(patch: Picks): void };
  run: ChatRun;
}) {
  const settings = useSettings();
  const defaults = settings.orchestrator;
  const provider = defaults.provider;
  const models = modelsFor(provider);
  const now = resolveRun(run, defaults);
  const profile = settings.profiles.find((p) => p.id === now.profileId) ?? null;
  const configDir = supportsProfile(provider) ? profile?.configDir ?? null : null;
  const providerName = (PROVIDERS.find((p) => p.value === provider) ?? PROVIDERS[0]).label.replace(" (ACP)", "");
  const claude = provider === "claude";

  // What the account's Claude settings pick when nothing else does: one read when
  // the account changes, no timer.
  const [cli, setCli] = useState<{ model: string | null; effort: string | null } | null>(null);
  useEffect(() => {
    setCli(null);
    if (!claude) return;
    let live = true;
    invoke<{ model: string | null; effort: string | null }>("claude_compact_settings", { configDir, cwd: null })
      .then((s) => { if (live) setCli(s); })
      .catch(() => {});
    return () => { live = false; };
  }, [claude, configDir]);

  const [menu, setMenu] = useState<Menu>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useDismiss(menu !== null, rootRef, () => setMenu(null));
  const pick = (patch: Picks) => { session.setRun(patch); setMenu(null); };
  const toggle = (m: Menu) => setMenu((o) => (o === m ? null : m));

  const modelText = modelPillText(models, now.model, null, cli?.model, providerName, prettyModel);
  const effortText = effortPillText(EFFORT_LEVELS, now.effort, cli?.effort);
  const defaultModel = aliasFor(models, defaults.model) ?? aliasFor(models, cli?.model);
  const defaultEffort = EFFORT_LEVELS.find((e) => e.value !== null && e.value === cli?.effort)?.value ?? null;
  const accounts = profilesFor(settings.profiles, provider);
  const defaultProfile = settings.profiles.find((p) => p.id === defaults.profileId) ?? null;
  const onMark = <Icon name="check" className="h-3 w-3" />;
  const mark = (isDefault: boolean) => (isDefault ? " (default)" : "");

  return (
    <div ref={rootRef} className="@container mt-1.5 w-full">
      <div role="group" aria-label="What this chat runs on" className="flex items-center gap-0.5 text-[11px] leading-5 text-muted">
        <div className="relative max-w-[9rem] shrink-0">
          <button
            onClick={() => toggle("model")}
            aria-haspopup="menu"
            aria-expanded={menu === "model"}
            title={`Model for this chat, on ${providerName}. Applies from the next turn.`}
            className={`${SEG} block max-w-full truncate`}
          >
            {modelText}
          </button>
          {menu === "model" && (
            <div role="menu" className={MENU}>
              {models.filter((m) => m.value !== null || !defaultModel).map((m) => {
                const isDefault = m.value === defaultModel;
                const on = m.value === now.model || (!now.model && isDefault);
                return (
                  <button key={m.value ?? "auto"} role="menuitem" onClick={() => pick({ model: isDefault ? undefined : m.value })} className={`${ROW} ${on ? "text-accent" : "text-gray-200"}`}>
                    <span>{m.value === null ? "Automatic" : m.label}{mark(isDefault)}</span>
                    {on && onMark}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* The orchestrator's other transports take no effort. */}
        {claude && (
          <>
            <Dot />
            <div className="relative">
              <button
                onClick={() => toggle("effort")}
                aria-haspopup="menu"
                aria-expanded={menu === "effort"}
                title="How hard this chat's orchestrator thinks. Applies from the next turn."
                className={SEG}
              >
                {effortText.replace(/ effort$/, "")}
                <span className="@max-[16rem]:hidden"> effort</span>
              </button>
              {menu === "effort" && (
                <div role="menu" className={MENU}>
                  {EFFORT_LEVELS.filter((e) => e.value !== null || !defaultEffort).map((e) => {
                    const isDefault = e.value === defaultEffort;
                    const on = e.value === now.effort || (!now.effort && isDefault);
                    return (
                      <button key={e.value ?? "auto"} role="menuitem" onClick={() => pick({ effort: isDefault ? undefined : e.value })} className={`${ROW} ${on ? "text-accent" : "text-gray-200"}`}>
                        <span>{e.label}{mark(isDefault)}</span>
                        {on && onMark}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {supportsProfile(provider) && (
          <span className="contents @max-[11rem]:hidden">
            <Dot />
            <div className="relative min-w-0 max-w-[7rem] shrink-[2]">
              <button
                onClick={() => toggle("account")}
                aria-haspopup="menu"
                aria-expanded={menu === "account"}
                title={`Account for this chat: ${configDir || "the home folder's login"}. A new account starts a fresh conversation, with a hand-off, from the next turn.`}
                className={`${SEG} block max-w-full truncate`}
              >
                {profile?.name ?? ".claude"}
              </button>
              {menu === "account" && (
                <div role="menu" className={MENU}>
                  <button role="menuitem" onClick={() => pick({ profileId: defaults.profileId === null ? undefined : null })} className={`${ROW} ${!profile ? "text-accent" : "text-gray-200"}`}>
                    <span>Home folder{mark(!defaultProfile)}</span>
                    {!profile && onMark}
                  </button>
                  {accounts.map((p) => (
                    <button key={p.id} role="menuitem" title={p.configDir} onClick={() => pick({ profileId: p.id === defaults.profileId ? undefined : p.id })} className={`${ROW} ${p.id === profile?.id ? "text-accent" : "text-gray-200"}`}>
                      <span>{p.name}{mark(p.id === defaults.profileId)}</span>
                      {p.id === profile?.id && onMark}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </span>
        )}

        <span className="ml-auto flex shrink-0 pl-1.5 @max-[9rem]:hidden">
          <OrchestratorStatus provider={provider} profile={supportsProfile(provider) ? profile : null} model={modelText} />
        </span>
      </div>
    </div>
  );
}
