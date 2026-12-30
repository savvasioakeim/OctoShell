// Where agents may go in their browser without asking.

/** A page of this computer. */
export function isLocal(url: string): boolean {
  if (/^about:(blank|srcdoc)$/.test(url)) return true;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const h = u.hostname;
  return h === "localhost" || h.endsWith(".localhost") || /^127(\.\d+){3}$/.test(h) || h === "[::1]";
}

/** What an agent said as an address, or null for what is none. */
export function readAddress(said: string): string | null {
  const s = said.trim();
  if (!s) return null;
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(s) ? s : `${/^(localhost|127\.|\[::1\])/i.test(s) ? "http" : "https"}://${s}`;
  try {
    const u = new URL(full);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
