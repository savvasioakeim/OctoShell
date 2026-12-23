// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksSecret } from "../../src/util/secretFilter.ts";

// Text that carries a real secret: a value next to a name that says what it is,
// or a token in a shape a provider issues.
const rejected = [
  "mysql -u root --password hunter2",
  "mysql -u root --password=hunter2",
  "mysql -u root -phunter2 mydb",
  "cli login --token abc123def456ghi789",
  "deploy --api-key XYZ123",
  "tool --access-token=foo",
  "svc --client-secret s3cr3t",
  "curl -u admin:hunter2 https://x",
  "curl -s --user admin:hunter2 https://x",
  "sshpass -p hunter2 ssh x",
  "password: hunter2",
  "db:\n  host: localhost\n  password: hunter2\n",
  "  api_key: 'abc123xyz'",
  'curl -H "Authorization: Bearer abcdefgh12345678" https://api.example.com',
  'curl -H "Authorization: Basic dXNlcjpwYXNz" https://x',
  "http GET / Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
  "API_KEY=abc npm run dev",
  "TOKEN=xyz ./run.sh",
  "SECRET=1 make",
  "PASSWORD=pw ./x",
  "MY_PRIVATE_KEY=abc node app.js",
  "export NPM_TOKEN=abc",
  "export GITHUB_TOKEN=ghp_0123456789abcdefghij0123456789abcdef",
  "export github_token=abc123",
  "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG ./deploy",
  'echo "-----BEGIN RSA PRIVATE KEY-----" > key.pem',
  "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----",
  "git clone https://user:password@example.com/repo.git",
  "curl ftp://bob:hunter2@files.example.com/x",
  "connect to postgres://app:s3cret@db.internal:5432/app",
  "npm config set //registry.npmjs.org/:_authToken=abc",
  "echo ghp_0123456789abcdefghij0123456789abcdef",
  "use github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
  "slack post xoxb-123456789012-abcdefg",
  "set OPENAI=sk-abcdefghijklmnopqrstuvwxyz123456",
  "the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
  "aws configure set aws_access_key_id AKIAIOSFODNN7EXAMPLE",
  "gitlab glpat-abcdefghij0123456789",
  "maps key AIzaSyA1234567890abcdefghijklmnopqrstuv",
  "Set up the client for me.\nANTHROPIC_API_KEY=sk-ant-abcdefghijklmnopqrstu\nthen run the tests",
];

for (const [i, text] of rejected.entries()) {
  test(`rejects pattern ${i}, with a reason that holds none of the text`, () => {
    const reason = looksSecret(text);
    assert.ok(reason, `has a reason code: ${JSON.stringify(text)}`);
    assert.equal(reason.includes("hunter2"), false);
    assert.equal(reason.includes("abc"), false);
  });
}

// Ordinary dev prompts and commands that only mention secrets, tokens or auth.
// A false positive here deletes the entry from history, so each one matters.
const accepted = [
  "npm run dev",
  'git commit -m "fix: tokenizer edge case"',
  "git checkout -b fix/reset-password",
  "fix the refresh-token flow",
  "send the csrf-token header on every POST",
  "csrf-token",
  "top-secret",
  "Authorization: add role checks",
  "if (token === null) return;",
  "const secret = x",
  "claude --max_tokens=4096",
  "--max_tokens=4096",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000 claude",
  "MAX_TOKENS=4096 npm run eval",
  "tokenizer",
  "token counter",
  "rename the token counter in the status row",
  "password reset page",
  "fix the password reset page",
  "the API key field should mask its input",
  "add a --password flag to the CLI",
  "add a --token option that reads from stdin",
  "the access token expires after an hour, refresh it",
  "use bearer authentication for the internal API",
  "Bearer tokens go in the Authorization header",
  "store the secret in the keychain, not in localStorage",
  "mkdir -p src/util && git add -p",
  "docker run -u 1000:1000 node:22",
  "open http://localhost:3000/login",
  "ssh://git@github.com/org/repo.git",
  "mysql -u root -p mydb",
  "the password: field needs a show/hide toggle",
  "max_tokens: 4096",
  "secret: true",
  "risk-free refactor of scikit-learn sk-learn usage",
  "Refactor the login form.\nKeep the layout,\nand add tests.",
  "",
];

for (const text of accepted) {
  test(`accepts ${JSON.stringify(text)}`, () => assert.equal(looksSecret(text), null));
}

