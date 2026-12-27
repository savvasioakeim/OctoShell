import type { ReactNode } from "react";
import { EFFORT_LEVELS, isAcp, PROVIDERS, type AgentProvider } from "../agents/providers";
import { AccountIcon, CheckIcon, ModelIcon, MoreIcon, NewSessionIcon, PlusIcon, TerminalIcon, TokensIcon } from "../ui/icons";
import { Meter, fmtTokens, type MenuProps } from "./StatusMeters";

// The menus above the agent's input. Each chip says two things that go together, and
// its menu lists both, so that a choice is two clicks and the row stays one line.

const ROW = "flex w-full items-center justify-between gap-2 rounded-sm px-1.5 py-1 text-left hover:bg-edge";

function Choice({ on, title, onPick, children }: { on: boolean; title?: string; onPick: () => void; children: ReactNode }) {
  return (
    <button onClick={onPick} title={title} aria-pressed={on} className={`${ROW} ${on ? "text-accent" : "text-gray-200"}`}>
      <span className="truncate">{children}</span>
      {on && <CheckIcon />}
    </button>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={title} className="mb-1.5 border-b border-edge/60 pb-1.5 last:mb-0 last:border-0 last:pb-0">
      <div className="px-1.5 pb-0.5 text-[11px] font-semibold text-muted">{title}</div>
      {children}
    </div>
  );
}

/** "(ACP)" says how we talk to the CLI. Kept only where two are the same but for that. */
function nameOf(provider: AgentProvider): string {
  const full = PROVIDERS.find((p) => p.value === provider)?.label ?? provider;
  const short = full.replace(" (ACP)", "");
  return PROVIDERS.some((p) => p.value !== provider && p.label === short) ? full : short;
}

/** Which CLI does the work, and on which account. */
export function AgentMenu({ provider, onProvider, accounts, ...menu }: MenuProps & {
  provider: AgentProvider;
  onProvider: (p: AgentProvider) => void;
  /** Absent for a CLI that has only one. */
  accounts?: {
    list: { id: string; name: string; configDir: string }[];
    current: string | null;
    name: string;
    onPick: (configDir: string | null) => void;
    onAdd: () => void;
  };
}) {
  const says = `${nameOf(provider)}${accounts?.current ? ` · ${accounts.name}` : ""}`;
  return (
    <Meter
      {...menu}
      name="Agent and account"
      says={says}
      label={<>{accounts && <AccountIcon />}<span className={`max-w-48 truncate ${accounts ? "@max-[26rem]/bar:hidden" : ""}`}>{says}</span></>}
    >
      {accounts && (
        <Part title="Account">
          <Choice on={!accounts.current} onPick={() => accounts.onPick(null)}>Default (home)</Choice>
          {accounts.list.map((p) => (
            <Choice key={p.id} on={p.configDir === accounts.current} title={p.configDir} onPick={() => accounts.onPick(p.configDir)}>{p.name}</Choice>
          ))}
          <button onClick={accounts.onAdd} className={`${ROW} !justify-start text-accent`}><PlusIcon /> Add an account…</button>
        </Part>
      )}
      <Part title="Agent">
        {[...PROVIDERS].sort((a, b) => Number(isAcp(a.value)) - Number(isAcp(b.value))).map((p) => (
          <Choice key={p.value} on={p.value === provider} onPick={() => onProvider(p.value)}>{nameOf(p.value)}</Choice>
        ))}
      </Part>
    </Meter>
  );
}

/** The model, and how hard it thinks. */
export function ModelMenu({ models, model, onModel, effort, onEffort, ...menu }: MenuProps & {
  models: { label: string; value: string | null }[];
  model: string | null;
  onModel: (m: string | null) => void;
  /** Undefined for a CLI without the choice. */
  effort?: string | null;
  onEffort: (e: string | null) => void;
}) {
  const level = effort && EFFORT_LEVELS.find((e) => e.value === effort)?.label;
  const says = `${models.find((m) => m.value === model)?.label ?? model ?? "Default"}${level ? ` · ${level}` : ""}`;
  return (
    <Meter
      {...menu}
      name="Model and effort"
      says={says}
      label={<><ModelIcon /><span className="max-w-48 truncate @max-[26rem]/bar:hidden">{says}</span></>}
    >
      <Part title="Model">
        {models.map((m) => <Choice key={m.label} on={m.value === model} onPick={() => onModel(m.value)}>{m.label}</Choice>)}
      </Part>
      {effort !== undefined && (
        <Part title="Effort">
          {EFFORT_LEVELS.map((e) => <Choice key={e.label} on={e.value === effort} onPick={() => onEffort(e.value)}>{e.label}</Choice>)}
        </Part>
      )}
      <p className="mt-1.5 px-1.5 text-muted">From the next message.</p>
    </Meter>
  );
}

/** What you need now and then. Absent while there is nothing in it. */
export function MoreMenu({ onNewSession, terminal, tokens, ...menu }: MenuProps & {
  onNewSession?: () => void;
  terminal?: { open: () => void; busy: boolean };
  /** The cost only where each token is paid for. */
  tokens: { input: number; output: number; costUsd: number } | null;
}) {
  if (!onNewSession && !terminal && !tokens) return null;
  return (
    <Meter {...menu} name="More for this agent" label={<MoreIcon />}>
      {onNewSession && (
        <>
          <button onClick={onNewSession} className={`${ROW} !justify-start`}><NewSessionIcon /> New session</button>
          <p className="px-1.5 pb-1.5 text-muted">The next task starts with an empty context. What you see here stays.</p>
        </>
      )}
      {terminal && (
        <>
          <button onClick={terminal.open} disabled={terminal.busy} className={`${ROW} !justify-start disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent`}>
            <TerminalIcon /> Open in terminal
          </button>
          <p className="px-1.5 pb-1.5 text-muted">
            {terminal.busy ? "The terminal of this project is running a command." : "Goes on with this conversation in Claude's own screen. Quit it there to come back."}
          </p>
        </>
      )}
      {tokens && (
        <p className="flex items-center gap-1 px-1.5 pt-0.5 tabular-nums text-muted">
          <TokensIcon /> {fmtTokens(tokens.input)} sent, {fmtTokens(tokens.output)} received
          {tokens.costUsd > 0 && ` · $${tokens.costUsd.toFixed(tokens.costUsd < 1 ? 3 : 2)}`}
        </p>
      )}
    </Meter>
  );
}
