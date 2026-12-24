// The hooks in a Claude settings file, and the changes the Hooks tab makes to them.
// No imports, so the unit tests load it in plain Node.

export type Root = Record<string, unknown>;

export interface Hook {
  event: string;
  /** Which tools it is for. "" for all. */
  matcher: string;
  config: Record<string, unknown>;
  /** Where it sits: its group under the event, and its place in the group. */
  at: [number, number];
}

const isObject = (v: unknown): v is Root => !!v && typeof v === "object" && !Array.isArray(v);

/** The file's object, {} when there is no file, null when it isn't valid. */
export function parseRoot(text: string | null): Root | null {
  if (text === null) return {};
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** As Claude Code writes it, so a save changes only the lines it is about. */
export const printRoot = (root: Root): string => JSON.stringify(root, null, 2) + "\n";

export function listHooks(root: Root): Hook[] {
  if (!isObject(root.hooks)) return [];
  return Object.entries(root.hooks).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups : []).flatMap((g, gi) =>
      (isObject(g) && Array.isArray(g.hooks) ? g.hooks : []).flatMap((config, i) =>
        isObject(config) ? [{ event, matcher: typeof g.matcher === "string" ? g.matcher : "", config, at: [gi, i] as [number, number] }] : [],
      ),
    ),
  );
}

type Groups = { matcher?: string; hooks: Root[] }[];

export function addHook(root: Root, { event, matcher, config }: Omit<Hook, "at">): Root {
  const next = structuredClone(root);
  const hooks = (isObject(next.hooks) ? next.hooks : (next.hooks = {})) as Record<string, Groups>;
  const groups = Array.isArray(hooks[event]) ? hooks[event] : (hooks[event] = []);
  const group = groups.find((g) => isObject(g) && Array.isArray(g.hooks) && (g.matcher ?? "") === matcher);
  if (group) group.hooks.push(config);
  else groups.push(matcher ? { matcher, hooks: [config] } : { hooks: [config] });
  return next;
}

/** Without the hook, or the group and event it leaves empty. */
export function removeHook(root: Root, { event, at: [g, i] }: Hook): Root {
  const next = structuredClone(root);
  const hooks = next.hooks as Record<string, Groups>;
  hooks[event][g].hooks.splice(i, 1);
  if (!hooks[event][g].hooks.length) hooks[event].splice(g, 1);
  if (!hooks[event].length) delete hooks[event];
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

/** In its place, unless it is for another event or other tools now. */
export function changeHook(root: Root, was: Hook, now: Omit<Hook, "at">): Root {
  if (was.event !== now.event || was.matcher !== now.matcher) return addHook(removeHook(root, was), now);
  const next = structuredClone(root);
  (next.hooks as Record<string, Groups>)[was.event][was.at[0]].hooks[was.at[1]] = now.config;
  return next;
}

/** What it runs, whatever its type. */
export const hookText = (c: Root): string =>
  String(c.command ?? c.prompt ?? c.url ?? [c.server, c.tool].filter(Boolean).join(" "));

/** Whether it can stop a tool call or answer a permission question. */
export const canBlock = (event: string): boolean => event === "PreToolUse" || event === "PermissionRequest";
