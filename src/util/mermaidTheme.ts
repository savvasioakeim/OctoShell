// Pure: the app palette as mermaid theme variables, and a rendered SVG as an
// image source. The diagram only ever reaches the DOM as an <img>, so its
// markup can't run script or pick up the app's styles.

import type { Palette } from "./theme";

export function mermaidThemeVariables(p: Palette): Record<string, string | boolean> {
  return {
    darkMode: p.mode === "dark",
    background: p.well,
    primaryColor: p.card,
    primaryTextColor: p.fg,
    textColor: p.fg,
    primaryBorderColor: p.accent,
    lineColor: p.muted,
    secondaryColor: p.panel,
    tertiaryColor: p.well,
  };
}

export function svgDataUrl(svg: string): string {
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
