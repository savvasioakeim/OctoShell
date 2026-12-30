// Keys as the DevTools protocol wants them.

const NAMED: Record<string, [code: string, number: number, text?: string]> = {
  Enter: ["Enter", 13, "\r"], Tab: ["Tab", 9], Escape: ["Escape", 27], Backspace: ["Backspace", 8], Delete: ["Delete", 46], Space: ["Space", 32, " "],
  ArrowUp: ["ArrowUp", 38], ArrowDown: ["ArrowDown", 40], ArrowLeft: ["ArrowLeft", 37], ArrowRight: ["ArrowRight", 39],
  Home: ["Home", 36], End: ["End", 35], PageUp: ["PageUp", 33], PageDown: ["PageDown", 34],
};
const HELD: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };

export interface Key {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  commands?: string[];
}

/** "a", "Enter", "Control+Shift+K". */
export function readKey(said: string): Key {
  const parts = said === "+" ? ["+"] : said.split("+").map((p) => p.trim());
  const last = parts.pop()!;
  let modifiers = 0;
  for (const p of parts) {
    if (!HELD[p]) throw new Error(`there is no key "${p}" to hold`);
    modifiers |= HELD[p];
  }
  const named = NAMED[last];
  // With Control held a key writes nothing.
  const writes = !(modifiers & ~HELD.Shift);
  if (named) return { key: last === "Space" ? " " : last, code: named[0], windowsVirtualKeyCode: named[1], modifiers, text: writes ? named[2] : undefined };
  if (/^F([1-9]|1[0-2])$/.test(last)) return { key: last, code: last, windowsVirtualKeyCode: 111 + Number(last.slice(1)), modifiers };
  if ([...last].length !== 1) throw new Error(`there is no key "${last}"`);
  const upper = last.toUpperCase();
  const plain = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^\d$/.test(last) ? `Digit${last}` : "";
  const key: Key = { key: modifiers & HELD.Shift ? upper : last, code: plain, windowsVirtualKeyCode: plain ? upper.charCodeAt(0) : 0, modifiers, text: writes ? (modifiers & HELD.Shift ? upper : last) : undefined };
  if (modifiers & (HELD.Control | HELD.Meta)) {
    const edit = { A: "selectAll", C: "copy", V: "paste", X: "cut", Z: "undo" }[upper];
    if (edit) key.commands = [edit];
  }
  return key;
}
