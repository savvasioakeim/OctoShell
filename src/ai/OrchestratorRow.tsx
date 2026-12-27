import { useRef, useState } from "react";
import { modelsFor, supportsProfile } from "../agents/providers";
import { ContextMeter, LimitsMeter, Meter } from "../blocks/StatusMeters";
import { profilesFor, settingsStore, useSettings } from "../settings/settingsStore";
import { useDismiss } from "../util/useDismiss";
import { AccountIcon, CheckIcon, ModelIcon } from "../ui/icons";

type Menu = "model" | "account" | "context" | "limits";

function Choices({ items, onPick }: { items: { label: string; title?: string; on: boolean }[]; onPick: (i: number) => void }) {
  return (
    <>
      {items.map((it, i) => (
        <button
          key={i}
          onClick={() => onPick(i)}
          title={it.title}
          aria-pressed={it.on}
          className={`flex w-full items-center justify-between gap-2 rounded-sm px-1.5 py-1 text-left hover:bg-edge ${it.on ? "text-accent" : "text-gray-200"}`}
        >
          <span className="truncate">{it.label}</span>
          {it.on && <CheckIcon />}
        </button>
      ))}
      <p className="mt-1.5 px-1.5 text-muted">For the orchestrator, from the next message. The conversation then starts over, with your chat so far.</p>
    </>
  );
}

/** Over the orchestrator's input: what it runs on, how full its conversation is and
 *  what is left of the plan. The same readings as in an agent's row. */
export function OrchestratorRow({ context, idle, onCompact }: {
  context?: { used: number; window: number };
  idle: boolean;
  onCompact: () => void;
}) {
  const { orchestrator, profiles: all } = useSettings();
  const { provider, model, profileId } = orchestrator;
  const profiles = profilesFor(all, provider);
  const [menu, setMenu] = useState<Menu | null>(null);
  const row = useRef<HTMLDivElement>(null);
  useDismiss(menu !== null, row, () => setMenu(null));
  const props = (name: Menu) => ({ open: menu === name, onToggle: () => setMenu((m) => (m === name ? null : name)) });

  const models = modelsFor(provider);
  const modelName = models.find((m) => m.value === model)?.label ?? model ?? "Default";
  const profile = profiles.find((p) => p.id === profileId);
  const accounts = [{ id: null, name: "Default (home)", configDir: undefined }, ...profiles];
  return (
    <div ref={row} role="group" aria-label="The orchestrator" className="@container/side relative mb-1.5 flex items-center gap-1">
      {models.length > 1 && (
        <Meter {...props("model")} name="Orchestrator model" whole says={modelName} label={<><ModelIcon /><span className="truncate @max-[17.5rem]/side:hidden">{modelName}</span></>}>
          <Choices
            items={models.map((m) => ({ label: m.label, on: m.value === model }))}
            onPick={(i) => {
              settingsStore.setOrchestratorDefaults({ model: models[i].value });
              setMenu(null);
            }}
          />
        </Meter>
      )}
      {supportsProfile(provider) && (
        <Meter {...props("account")} name="Orchestrator account" says={profile?.name ?? "Default"} label={<><AccountIcon /><span className="max-w-28 truncate @max-[17.5rem]/side:hidden">{profile?.name ?? "Default"}</span></>}>
          <Choices
            items={accounts.map((p) => ({ label: p.name, title: p.configDir, on: p.id === (profile?.id ?? null) }))}
            onPick={(i) => {
              settingsStore.setOrchestratorDefaults({ profileId: accounts[i].id });
              setMenu(null);
            }}
          />
        </Meter>
      )}
      {context && (
        <ContextMeter
          {...props("context")}
          context={context}
          canCompact={provider === "claude"}
          idle={idle}
          onCompact={() => {
            setMenu(null);
            onCompact();
          }}
        />
      )}
      {provider === "claude" && <LimitsMeter {...props("limits")} provider={provider} configDir={profile?.configDir ?? null} sandboxed={false} />}
    </div>
  );
}
