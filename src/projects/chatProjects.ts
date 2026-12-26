// Which projects each orchestrator chat has. A project can be in several, with the
// same terminal and agent, and an open one can be in none. No imports, so node tests
// can load it. The idea is from dimokol's handover/workflow.

export interface ChatProjects {
  /** The chat on screen, or null before the first one is known. */
  open: string | null;
  /** What chats from before this existed have: all that was open then. */
  before: string[];
  /** The projects of each chat that was given its own. */
  chats: Record<string, string[]>;
  /** The project each chat was left on. */
  last: Record<string, string>;
}

const without = <T>(from: Record<string, T>, key: string) => Object.fromEntries(Object.entries(from).filter(([k]) => k !== key));

/** What was stored, or everything that is open when no chat has a project yet. */
export function readChatProjects(saved: Partial<ChatProjects> | null, projects: string[]): ChatProjects {
  const b = { open: null, before: [], chats: {}, last: {}, ...saved };
  return b.before.length || Object.values(b.chats).some((ids) => ids.length) ? b : { ...b, before: projects };
}

export function projectsOf(b: ChatProjects, chat: string | null): string[] {
  return (chat !== null && b.chats[chat]) || b.before;
}

/** The whole set of a chat at once. */
export const give = (b: ChatProjects, chat: string | null, ids: string[]): ChatProjects =>
  chat === null ? { ...b, before: ids } : { ...b, chats: { ...b.chats, [chat]: ids } };

export function addTo(b: ChatProjects, chat: string | null, id: string): ChatProjects {
  const has = projectsOf(b, chat);
  return has.includes(id) ? b : give(b, chat, [...has, id]);
}

export function takeFrom(b: ChatProjects, chat: string | null, id: string): ChatProjects {
  return give(b, chat, projectsOf(b, chat).filter((x) => x !== id));
}

/** Another chat that was given this project. The ones from before do not count: they
 *  have everything, and a project could then never be closed. */
export function alsoIn(b: ChatProjects, id: string): string | undefined {
  return Object.keys(b.chats).find((chat) => chat !== b.open && b.chats[chat].includes(id));
}

export function leftOn(b: ChatProjects, chat: string | null, id: string): ChatProjects {
  return chat === null || b.last[chat] === id ? b : { ...b, last: { ...b.last, [chat]: id } };
}

/** Put a new chat on screen, with the projects of the one before it. */
export function startChat(b: ChatProjects, chat: string): ChatProjects {
  const next = { ...give(b, chat, projectsOf(b, b.open)), open: chat };
  const on = b.open !== null ? b.last[b.open] : undefined;
  return on ? leftOn(next, chat, on) : next;
}

export function dropChat(b: ChatProjects, chat: string): ChatProjects {
  return { ...b, chats: without(b.chats, chat), last: without(b.last, chat) };
}

/** A project that was removed. One that was only closed stays, and is back in its
 *  chats when it is opened again. */
export function dropProject(b: ChatProjects, id: string): ChatProjects {
  const out = (ids: string[]) => ids.filter((x) => x !== id);
  return { ...b, before: out(b.before), chats: Object.fromEntries(Object.entries(b.chats).map(([c, ids]) => [c, out(ids)])) };
}
