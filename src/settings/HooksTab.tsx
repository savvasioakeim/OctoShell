import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Field, ProfileSelect, Section, Select } from "./SettingsPage";
import { profilesFor, useSettings } from "./settingsStore";
import { addHook, canBlock, changeHook, hookText, listHooks, parseRoot, printRoot, removeHook, type Hook, type Root } from "./hooksFile";

interface HookFile {
  path: string;
  text: string | null;
}
interface HookEvent {
  name: string;
  summary: string;
  supportsMatcher: boolean;
}
/** What the CLI answers. Its hooks of the settings file are read from there. */
interface Listing {
  hooks: { event: string; matcher: string; source: string; sourceLabel: string; pluginName?: string; commandText: string }[];
  eventCatalog: HookEvent[];
}
/** A question under a hook before something that can't go unnoticed. */
type Ask = { key: string; does: "off" | "remove" };

const INPUT =
  "rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent disabled:opacity-50";
const BUTTON = "rounded-lg border border-edge px-3 py-1.5 text-xs text-gray-200 transition-colors hover:bg-edge disabled:opacity-40";
const LINK = "shrink-0 rounded-sm px-1 text-xs text-muted hover:text-gray-100";

const read = (configDir: string | null, parked: boolean) => invoke<HookFile>("hook_file_read", { configDir, parked });
const name = (c: Root) => {
  const text = hookText(c);
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
};

export function HooksTab() {
  const { profiles: all, agent } = useSettings();
  const profiles = profilesFor(all, "claude");
  const [profileId, setProfileId] = useState(agent.profileId);
  const configDir = profiles.find((p) => p.id === profileId)?.configDir ?? null;
  return (
    <Section
      title="Hooks"
      desc="Commands Claude Code runs by itself at set moments, such as before a tool call or when an agent finishes. They belong to an account, so they also run in a terminal. A project can have more of its own, in its .claude folder; those are not listed here."
    >
      <Field label="Account">
        <ProfileSelect profiles={profiles} value={profileId} onChange={setProfileId} />
      </Field>
      <AccountHooks key={configDir ?? ""} configDir={configDir} />
    </Section>
  );
}

function AccountHooks({ configDir }: { configDir: string | null }) {
  const [files, setFiles] = useState<{ main: HookFile; parked: HookFile } | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [listError, setListError] = useState("");
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  /** The hook being edited, or "new". */
  const [form, setForm] = useState<Hook | "new" | null>(null);
  const [draft, setDraft] = useState<{ text: string; base: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);

  const load = useCallback(async () => {
    try {
      const [main, parked] = await Promise.all([read(configDir, false), read(configDir, true)]);
      if (live.current) setFiles({ main, parked });
    } catch (e) {
      if (live.current) setNote({ text: String(e), bad: true });
    }
  }, [configDir]);
  useEffect(() => {
    live.current = true;
    void load();
    invoke<Listing>("claude_hooks", { configDir }).then(
      (l) => { if (live.current) setListing(l); },
      (e) => { if (live.current) setListError(String(e)); },
    );
    return () => { live.current = false; };
  }, [configDir, load]);

  /** Write these in order. The first that fails stops the rest. */
  const save = async (done: string, writes: { parked: boolean; text: string; expected: string | null }[]) => {
    setBusy(true);
    try {
      let copy: string | null = null;
      for (const w of writes) {
        const made = await invoke<string | null>("hook_file_write", { configDir, ...w });
        if (!w.parked) copy = made;
      }
      if (!live.current) return false;
      setNote({ text: `${done} It counts from the next message.${copy ? ` The file as it was: ${copy}` : ""}` });
      return true;
    } catch (e) {
      if (live.current) setNote({ text: String(e), bad: true });
      return false;
    } finally {
      await load();
      if (live.current) {
        // Both point at a place in the file as it was.
        setForm(null);
        setAsk(null);
        setBusy(false);
      }
    }
  };

  if (!files) return <p className="mt-3 text-xs text-muted" role="status">{note?.text ?? "Reading the hooks…"}</p>;
  const { main, parked } = files;
  const root = parseRoot(main.text);
  const offRoot = parseRoot(parked.text);
  const on = root ? listHooks(root) : [];
  const off = offRoot ? listHooks(offRoot) : [];
  const plugins = listing?.hooks.filter((h) => h.source !== "userSettings") ?? [];
  const events = listing?.eventCatalog ?? [];

  const change = (done: string, next: Root) => save(done, [{ parked: false, text: printRoot(next), expected: main.text }]);
  const move = (hook: Hook, toOff: boolean) => {
    if (!root || !offRoot) return;
    const kept = { parked: true, text: printRoot(toOff ? addHook(offRoot, hook) : removeHook(offRoot, hook)), expected: parked.text };
    const own = { parked: false, text: printRoot(toOff ? removeHook(root, hook) : addHook(root, hook)), expected: main.text };
    // Added before it is removed: a failure in between leaves two, not none.
    void save(toOff ? "Turned off." : "Turned on.", toOff ? [kept, own] : [own, kept]);
  };
  const remove = (hook: Hook, isOff: boolean) => {
    if (isOff && offRoot) void save("Removed.", [{ parked: true, text: printRoot(removeHook(offRoot, hook)), expected: parked.text }]);
    else if (root) void change("Removed.", removeHook(root, hook));
  };

  const row = (hook: Hook, isOff: boolean) => {
    const key = `${isOff ? "off" : "on"} ${hook.event} ${hook.at.join()}`;
    const text = hookText(hook.config);
    const asked = ask?.key === key ? ask.does : null;
    return (
      <li key={key} className="rounded-sm border border-edge px-2.5 py-2">
        <div className="flex items-start gap-2.5">
          <input
            type="checkbox"
            checked={!isOff}
            disabled={busy || !root || !offRoot}
            aria-label={`${hook.event}: ${name(hook.config)}`}
            onChange={() => (!isOff && canBlock(hook.event) ? setAsk({ key, does: "off" }) : move(hook, !isOff))}
            className="mt-0.5 accent-accent"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap gap-x-2 text-xs">
              <span className={isOff ? "text-muted line-through" : "font-medium text-gray-100"}>{hook.event}</span>
              {hook.matcher && <span className="font-mono text-muted">{hook.matcher}</span>}
              {hook.config.type !== "command" && <span className="text-muted">{String(hook.config.type)}</span>}
            </div>
            <div className="truncate font-mono text-xs text-muted" title={text}>{text}</div>
          </div>
          {!isOff && hook.config.type === "command" && (
            <button className={LINK} disabled={busy} aria-label={`Edit ${name(hook.config)}`} onClick={() => setForm(hook)}>Edit</button>
          )}
          <button className={LINK} disabled={busy} aria-label={`Remove ${name(hook.config)}`} onClick={() => setAsk({ key, does: "remove" })}>Remove</button>
        </div>
        {asked && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-amber-300" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setAsk(null); } }}>
            <span className="min-w-0 flex-1">
              {asked === "off" ? "This one can block what an agent does. While it is off, nothing makes that check." : "Remove this hook from the account?"}
            </span>
            <button className={BUTTON} autoFocus onClick={() => setAsk(null)}>Cancel</button>
            <button className={BUTTON} disabled={busy} onClick={() => (asked === "off" ? move(hook, true) : remove(hook, isOff))}>
              {asked === "off" ? "Turn it off" : "Remove it"}
            </button>
          </div>
        )}
      </li>
    );
  };

  const text = draft?.text ?? main.text ?? "{}\n";
  const valid = parseRoot(text) !== null;
  return (
    <div className="mt-3 space-y-3">
      <p className="break-all text-xs text-muted">{main.path}{main.text === null ? " (not there yet)" : ""}</p>
      {!root && <p className="text-xs text-red-300">This file is not valid JSON, so its hooks can't be shown. You can fix it below.</p>}
      {!offRoot && <p className="text-xs text-red-300">{parked.path} is not valid JSON, so hooks can't be turned on or off.</p>}
      {root?.disableAllHooks === true && <p className="text-xs text-amber-300">disableAllHooks is on in this file, so no hook runs.</p>}
      {on.length + off.length > 0
        ? <ul className="space-y-1.5" aria-label="Hooks of this account">{on.map((h) => row(h, false))}{off.map((h) => row(h, true))}</ul>
        : root && <p className="text-xs text-muted">No hooks in this account.</p>}

      {plugins.length > 0 && (
        <div>
          <h3 className="mb-1.5 text-xs text-muted">From elsewhere, such as a plugin. They change there.</h3>
          <ul className="space-y-1.5">
            {plugins.map((h, i) => (
              <li key={i} className="rounded-sm border border-edge px-2.5 py-2 text-xs">
                <span className="font-medium text-gray-100">{h.event}</span>{" "}
                <span className="font-mono text-muted">{h.matcher}</span>{" "}
                <span className="text-muted">{h.pluginName ?? h.sourceLabel}</span>
                <div className="truncate font-mono text-muted" title={h.commandText}>{h.commandText}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {listError && <p className="text-xs text-amber-300">Hooks from plugins can't be listed, nor new ones added: {listError}</p>}

      {form
        ? <HookForm key={form === "new" ? "new" : `${form.event} ${form.at.join()}`} events={events} hook={form === "new" ? null : form} busy={busy} onCancel={() => setForm(null)}
            onSave={(now) => { if (root) void change(form === "new" ? "Added." : "Changed.", form === "new" ? addHook(root, now) : changeHook(root, form, now)); }} />
        : <button className={BUTTON} disabled={!root || !events.length || busy} onClick={() => setForm("new")}>Add a hook</button>}

      <p role="status" className={`min-h-4 break-words text-xs ${note?.bad ? "text-red-300" : "text-muted"}`}>{note?.text}</p>

      <details open={!root || undefined} className="border-t border-edge/60 pt-3">
        <summary className="cursor-pointer text-xs text-gray-200">Edit the whole settings.json</summary>
        <p className="my-2 text-xs text-muted">Everything Claude Code keeps for this account, and any keys or tokens in it. A copy is kept at each save, the last 10 of them.</p>
        <textarea
          value={text}
          onChange={(e) => setDraft({ text: e.target.value, base: draft ? draft.base : main.text })}
          spellCheck={false}
          aria-label="settings.json"
          className={`${INPUT} min-h-64 w-full resize-y font-mono text-xs leading-relaxed`}
        />
        <div className="mt-2 flex items-center justify-end gap-2">
          {!valid && <span className="mr-auto text-xs text-red-300">Not valid JSON.</span>}
          <button className={BUTTON} disabled={!draft} onClick={() => setDraft(null)}>Undo changes</button>
          <button
            className={BUTTON}
            disabled={!draft || !valid || busy}
            onClick={() => draft && void save("Saved.", [{ parked: false, text: draft.text, expected: draft.base }]).then((ok) => { if (ok) setDraft(null); })}
          >
            Save settings.json
          </button>
        </div>
      </details>
    </div>
  );
}

function HookForm({ events, hook, busy, onSave, onCancel }: {
  events: HookEvent[];
  hook: Hook | null;
  busy: boolean;
  onSave: (h: Omit<Hook, "at">) => void;
  onCancel: () => void;
}) {
  const [event, setEvent] = useState(hook?.event ?? events[0]?.name ?? "");
  const [matcher, setMatcher] = useState(hook?.matcher ?? "");
  const [command, setCommand] = useState(String(hook?.config.command ?? ""));
  const [timeout, setTimeout] = useState(String(hook?.config.timeout ?? ""));
  const known = events.find((e) => e.name === event);
  const takesMatcher = known?.supportsMatcher ?? true;
  const seconds = Number(timeout);
  const badTime = timeout.trim() !== "" && !(seconds > 0);
  // One a newer or older CLI wrote stays in the list.
  const names = known || !event ? events.map((e) => e.name) : [event, ...events.map((e) => e.name)];
  const submit = () => {
    const config: Root = { type: "command", ...hook?.config, command: command.trim() };
    delete config.timeout;
    if (timeout.trim()) config.timeout = seconds;
    onSave({ event, matcher: takesMatcher ? matcher.trim() : "", config });
  };
  return (
    <form
      aria-label={hook ? "Edit hook" : "Add a hook"}
      className="space-y-3 rounded-lg border border-accent/30 bg-accent/[0.05] p-3"
      onSubmit={(e) => { e.preventDefault(); submit(); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onCancel(); } }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="When">
          <Select value={event} onChange={setEvent} options={names.map((n) => ({ label: n, value: n }))} />
        </Field>
        <Field label="For which tools">
          <input value={takesMatcher ? matcher : ""} disabled={!takesMatcher} onChange={(e) => setMatcher(e.target.value)} spellCheck={false}
            aria-label="For which tools" placeholder={takesMatcher ? "All, or e.g. Bash or Edit|Write" : "Not for this event"} className={INPUT} />
        </Field>
      </div>
      <p className="min-h-4 text-xs text-muted">{known?.summary}</p>
      <Field label="Command">
        <input autoFocus value={command} onChange={(e) => setCommand(e.target.value)} spellCheck={false} aria-label="Command"
          placeholder="node C:/hooks/check.mjs" className={`${INPUT} font-mono`} />
      </Field>
      <Field label="Stop it after (seconds)">
        <input value={timeout} onChange={(e) => setTimeout(e.target.value)} inputMode="decimal" aria-label="Stop it after (seconds)"
          aria-invalid={badTime} placeholder="Claude Code's default" className={INPUT} />
      </Field>
      <div className="flex items-center justify-end gap-2">
        {badTime && <span className="mr-auto text-xs text-red-300">Seconds have to be a number above 0.</span>}
        <button type="button" className={BUTTON} onClick={onCancel}>Cancel</button>
        <button type="submit" className={BUTTON} disabled={!command.trim() || badTime || busy}>Save hook</button>
      </div>
    </form>
  );
}
