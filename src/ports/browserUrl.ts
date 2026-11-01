// Pure: what "Open in browser" may open. `open_url` already refuses non-web
// links, but these rows only ever hold local dev servers, so plain http is the
// whole allowed set and anything else hides the button.

/** A tracked port as a local address, or null when it isn't a real port. */
export function portUrl(port: number): string | null {
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? `http://localhost:${port}` : null;
}

/** The URL trimmed when it is plain http with a host, else null. */
export function httpOnly(url: string | undefined): string | null {
  const u = url?.trim() ?? "";
  return u.startsWith("http://") && u.length > "http://".length ? u : null;
}
