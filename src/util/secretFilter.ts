// Spots text that carries a secret, so it never lands on disk: prompt history
// drops it, and a draft that looks like one stays in memory only.
//
// History and drafts hold prompts, which talk about tokens and passwords all
// the time, and a false positive deletes a history entry. So a pattern needs a
// value next to a name that says what it is, or a token in a shape a provider
// issues; a word like "token" or "--password" alone never matches.
//
// Every regex is linear: unbounded runs sit only behind a literal anchor and are
// never followed by something they could also match, and the rest are bounded.
// Callers must never log the text, only the reason code.

/** A value that looks like a credential: no leading dash, and a digit or symbol
 *  somewhere in it, so "--password flag" or "token: none" stay prose. */
const VALUE = String.raw`['"]?(?=[^\s'"]{0,256}[0-9_+/=@#$%^&*~!])[^\s'"-][^\s'"]*`;
/** Env names that hold a secret, matched at the end of the name only, so
 *  MAX_TOKENS or TOKEN_LIMIT stay out. */
const ENV_SECRET = "(?:API_?KEY|ACCESS_KEY|SECRET|SECRET_KEY|SECRET_KEY_BASE|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIALS?)";

/** Each pattern maps to a generic reason code (safe to log). */
const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  // A secret-bearing flag with its value: --password=x, --token abc123.
  // Needs whitespace or the start on its left, so refresh-token never counts.
  {
    re: new RegExp(String.raw`(?:^|\s)--?(?:password|passwd|pwd|token|access-token|auth-token|api-token|api-?key|secret|client-secret)(?:=['"]?[^\s'"]|\s+${VALUE})`, "i"),
    reason: "secret-flag",
  },
  // mysql -phunter2 (the password glued to -p; a bare -p prompts instead).
  { re: /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]{0,200}?\s-p[^\s'"-]/, reason: "mysql-password" },
  // sshpass -p hunter2
  { re: /\bsshpass\s+-p\s*['"]?[^\s'"-]/, reason: "sshpass-password" },
  // curl -u admin:hunter2 (curl only: docker -u 1000:1000 is a uid).
  { re: /\bcurl\b[^\n]{0,300}?\s(?:-u|--user)(?:\s+|=)['"]?[^\s:'"]+:[^\s'"]/, reason: "curl-user" },
  // A config line that is only `password: hunter2` (YAML, TOML-ish).
  {
    re: new RegExp(String.raw`^[ \t]*[\w.-]{0,40}(?:password|passwd|secret|token|api_?key|apikey)[ \t]*:[ \t]*${VALUE}['"]?[ \t]*$`, "im"),
    reason: "config-secret",
  },
  // Authorization: Bearer <token> / Basic <base64>.
  { re: /\bbearer\s+(?=[A-Za-z0-9._~+/=-]{0,4096}\d)[A-Za-z0-9._~+/=-]{16,}/i, reason: "bearer-token" },
  { re: /authorization\s{0,8}:\s{0,8}['"]?basic\s+[A-Za-z0-9+/]{8,}/i, reason: "basic-auth" },
  // GITHUB_TOKEN=..., or any name after `export`.
  { re: new RegExp(String.raw`(?:^|[\s;&|(])[A-Z0-9_]{0,40}${ENV_SECRET}=['"]?[^\s'"=]`), reason: "inline-env-secret" },
  { re: new RegExp(String.raw`(?:^|[\s;&|(])export\s+[A-Za-z0-9_]{0,40}${ENV_SECRET}=['"]?[^\s'"=]`, "i"), reason: "inline-env-secret" },
  // Private key material.
  { re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/, reason: "private-key" },
  // URLs with embedded credentials (https://user:password@host).
  { re: /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@]+:[^/\s@]+@/i, reason: "credential-url" },
  // npm config set //registry/:_authToken=...
  { re: /_authToken\s{0,8}=\s{0,8}[^\s'"]/, reason: "npm-auth-token" },
  // Token shapes providers issue: GitHub, Slack, OpenAI/Anthropic, AWS, Google, GitLab, npm.
  {
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36})/,
    reason: "token-literal",
  },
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

/** Read a stored list and drop the entries that look secret, writing the
 *  cleaned list back only when something was dropped. */
export function loadWithoutSecrets(load: () => string[], save: (items: string[]) => void): string[] {
  const items = load();
  const clean = withoutSecrets(items);
  if (!clean) return items;
  save(clean);
  return clean;
}
