// Spots text that carries a secret, so it never lands on disk: prompt history
// drops it, and a draft that looks like one stays in memory only.
//
// The patterns are SECRET_PATTERNS from the user's claude-terminal-restore
// (src/services/commandSafety.ts, MIT), verbatim with their reason codes. Its
// length, single-line and control-character rules stay out: history and drafts
// hold multi-line agent prompts. Callers must never log the text, only the code.

/** Each pattern maps to a generic reason code (safe to log). */
const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  // Explicit secret-bearing flags (`--password` alone, which prompts
  // interactively, is still rejected: err on caution).
  { re: /--?(password|passwd|pwd)\b/i, reason: "password-flag" },
  { re: /--?(token|access-token|auth-token|api-token)\b/i, reason: "token-flag" },
  { re: /--?api-?key\b/i, reason: "api-key-flag" },
  { re: /--?(secret|client-secret)\b/i, reason: "secret-flag" },
  // Authorization headers (curl -H "Authorization: Bearer …" and friends).
  { re: /authorization\s*:/i, reason: "authorization-header" },
  { re: /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i, reason: "bearer-token" },
  // Inline environment secret assignments (FOO_TOKEN=…, API_KEY=…, …).
  { re: /\b[A-Z0-9_]*(API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIALS?)[A-Z0-9_]*\s*=\s*\S/i, reason: "inline-env-secret" },
  // Private key material.
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, reason: "private-key" },
  // URLs with embedded credentials (https://user:password@host).
  { re: /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i, reason: "credential-url" },
  // npm auth tokens (`npm token …`, `npm config set //…:_authToken`).
  { re: /\bnpm\s+token\b/i, reason: "npm-token" },
  { re: /_authToken/i, reason: "npm-auth-token" },
  // gh auth login (may carry piped or inline token material).
  { re: /\bgh\s+auth\b.*\b(--with-token|token)\b/i, reason: "gh-auth-secret" },
  { re: /\bgh\s+auth\s+login\b/i, reason: "gh-auth-secret" },
  // Well-known token literal shapes (defense in depth).
  { re: /\b(gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/, reason: "token-literal" },
];

/** A reason code when the text looks like it carries a secret, else null.
 *  The code never contains any part of the text. */
export function looksSecret(text: string): string | null {
  for (const { re, reason } of SECRET_PATTERNS) {
    if (re.test(text)) return reason;
  }
  return null;
}

/** A stored list without the entries that look secret, or null when there were
 *  none, so the caller writes the cleaned list back only when it changed. */
export function withoutSecrets(items: string[]): string[] | null {
  const kept = items.filter((t) => looksSecret(t) === null);
  return kept.length === items.length ? null : kept;
}
