import type { AppearanceSettings } from "../settings/settingsStore";

const CODE = '"JetBrains Mono", "Cascadia Code", Consolas, monospace';
const READING = '"Inter Variable", "Segoe UI", system-ui, sans-serif';

/** Puts the chosen fonts in the theme's variables (styles.css), over what they say
 *  there: `--font-sans` for menus, `--font-chat` for what you and the agents write,
 *  which follows the first until it has its own, and `--font-mono` for code. */
export function applyFonts({ uiFont, chatFont, fontFamily }: AppearanceSettings): void {
  const root = document.documentElement;
  for (const [name, family, rest] of [["--font-sans", uiFont, READING], ["--font-chat", chatFont, READING], ["--font-mono", fontFamily, CODE]]) {
    if (family) root.style.setProperty(name, `${JSON.stringify(family)}, ${rest}`);
    else root.style.removeProperty(name);
  }
}
