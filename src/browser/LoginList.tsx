import { useState } from "react";
import type { SavedProject } from "../projects/closedProjects";
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { DeleteIcon } from "../ui/icons";
import { fmtAgo } from "../util/duration";
import { KEY, loadJSON } from "../util/persist";
import { browserStore, useLogins } from "./browserStore";
import type { Login } from "./logins";
import { readAddress } from "./sites";

const FIELD = "w-full min-w-0 rounded-lg border border-edge bg-well px-2.5 py-1.5 text-sm text-gray-100 outline-hidden transition-colors hover:border-accent/40 focus:border-accent";
const BUTTON = "rounded-md border border-edge px-2 py-1 text-xs text-gray-200 transition-colors hover:bg-edge disabled:opacity-50";
const nameOf = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;

/** The sign-ins that agents may test with. */
export function LoginList() {
  const { all, signing } = useLogins();
  const [projects] = useState(() => loadJSON<SavedProject[]>(KEY.projects, []).filter((p) => p.cwd && !p.worktree));
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [cwd, setCwd] = useState(projects[0]?.cwd ?? "");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<Login | null>(null);
  const address = readAddress(url);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  const add = () => {
    if (!name.trim() || !address || !cwd) return;
    setError("");
    try {
      browserStore.signIn(browserStore.addLogin(name.trim(), cwd, address)).catch(fail);
      setAdding(false);
      setName("");
      setUrl("");
    } catch (e) { fail(e); }
  };

  return (
    <section aria-label="Sign-ins for tests" className="rounded-lg border border-edge bg-card p-3">
      <h2 className="text-sm font-semibold text-gray-100">Sign-ins for tests</h2>
      <p className="mt-1 text-xs leading-relaxed text-muted">
        For an app that asks who you are. You sign in once in the agents' browser, and they find it signed in. They can do there what that account can, so use one for tests. They never see your password or code.
      </p>
      {all.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5">
          {all.map((l) => (
            <li key={l.id} className="flex items-center gap-1.5 rounded-md bg-well px-2 py-1.5">
              <div className="min-w-0 flex-1" title={l.url}>
                <div className="truncate text-sm text-gray-100">{l.name}</div>
                <div className="truncate text-xs text-muted">{nameOf(l.cwd)} · {signing.has(l.id) ? "press Done after it" : l.at ? `signed in ${fmtAgo(l.at)}` : "not signed in yet"}</div>
              </div>
              {signing.has(l.id)
                ? <button onClick={() => browserStore.signedIn(l)} aria-label={`Done with ${l.name}`} className={`${BUTTON} border-accent`}>Done</button>
                : <button onClick={() => { setError(""); browserStore.signIn(l).catch(fail); }} aria-label={`Sign in to ${l.name}`} className={BUTTON}>{l.at ? "Open" : "Sign in"}</button>}
              <button onClick={() => setRemoving(l)} title="Remove" aria-label={`Remove ${l.name}`} className="rounded-md p-1.5 text-muted transition-colors hover:bg-edge hover:text-gray-100"><DeleteIcon /></button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <form onSubmit={(e) => { e.preventDefault(); add(); }} className="mt-2 flex flex-col gap-1.5">
          <input autoFocus aria-label="Name" placeholder="Name, such as Admin" value={name} onChange={(e) => setName(e.target.value)} className={FIELD} />
          <input aria-label="Link of the app" placeholder="Link of the app, https://…" value={url} onChange={(e) => setUrl(e.target.value)} className={FIELD} />
          {projects.length > 1 && (
            <select aria-label="For the project" value={cwd} onChange={(e) => setCwd(e.target.value)} className={FIELD}>
              {projects.map((p) => <option key={p.id} value={p.cwd}>{p.name}</option>)}
            </select>
          )}
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => setAdding(false)} className={BUTTON}>Cancel</button>
            <button type="submit" disabled={!name.trim() || !address || !cwd} className={`${BUTTON} border-accent`}>Open and sign in</button>
          </div>
        </form>
      ) : (
        <button onClick={() => setAdding(true)} disabled={!projects.length} className={`${BUTTON} mt-2`}>Add a sign-in</button>
      )}
      {error && <p role="alert" className="mt-2 text-xs leading-relaxed text-red-300">{error}</p>}
      {removing && (
        <ConfirmRemove
          title="Remove this sign-in?"
          message={<>{removing.name}<br />Its browser is closed and forgets who is signed in. The account itself stays as it is.</>}
          onCancel={() => setRemoving(null)}
          onConfirm={() => { browserStore.removeLogin(removing).catch(fail); setRemoving(null); }}
        />
      )}
    </section>
  );
}
