// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksSecret, withoutSecrets } from "../../src/util/secretFilter.ts";

// The rejected list from claude-terminal-restore's commandSafety tests, plus a
// multi-line agent prompt with a key on its second line.
const rejected = [
  "mysql -u root --password hunter2",
  "mysql -u root --password",
  "net user admin --pwd x",
  "cli login --token abc123",
  "deploy --api-key XYZ",
  "tool --access-token foo",
  "svc --secret shhh",
  'curl -H "Authorization: Bearer abcdefgh12345678" https://api.example.com',
  'curl -H "authorization: token abc" https://x',
  "http GET / Bearer abcdefgh.ijklmnop",
  "API_KEY=abc npm run dev",
  "TOKEN=xyz ./run.sh",
  "SECRET=1 make",
  "PASSWORD=pw ./x",
  "MY_PRIVATE_KEY=abc node app.js",
  "export NPM_TOKEN=abc",
  'echo "-----BEGIN RSA PRIVATE KEY-----" > key.pem',
  "git clone https://user:password@example.com/repo.git",
  "curl ftp://bob:hunter2@files.example.com/x",
  "npm token create",
  "npm config set //registry.npmjs.org/:_authToken=abc",
  "gh auth login --with-token",
  "echo tok | gh auth login",
  "echo ghp_0123456789abcdefghij0123456789abcdef",
  "slack post xoxb-123456789012-abcdefg",
  "set OPENAI=sk-abcdefghijklmnopqrstuvwxyz123456",
  "aws configure set aws_access_key_id AKIAIOSFODNN7EXAMPLE",
  "Set up the client for me.\nANTHROPIC_API_KEY=sk-ant-abcdefghijklmnopqrstu\nthen run the tests",
];

for (const [i, text] of rejected.entries()) {
  test(`rejects pattern ${i}, with a reason that holds none of the text`, () => {
    const reason = looksSecret(text);
    assert.ok(reason, "has a reason code");
    assert.equal(reason.includes("hunter2"), false);
    assert.equal(reason.includes("abc"), false);
  });
}

const accepted = [
  "npm run dev",
  'git commit -m "fix: tokenizer edge case"',
  "fix the password reset page",
  "rename the token counter in the status row",
  "the API key field should mask its input",
  "Refactor the login form.\nKeep the layout,\nand add tests.",
  "",
];

for (const text of accepted) {
  test(`accepts ${JSON.stringify(text)}`, () => assert.equal(looksSecret(text), null));
}

test("a stored history list loses its secrets, and says when nothing changed", () => {
  assert.deepEqual(withoutSecrets(["npm run dev", "TOKEN=xyz ./run.sh", "git status"]), ["npm run dev", "git status"]);
  assert.equal(withoutSecrets(["npm run dev", "git status"]), null);
});
