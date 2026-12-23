import { test } from "node:test";
import assert from "node:assert/strict";
import { collectRunning, onRelaunch } from "../../src/services/wasRunning.ts";

const isServer = (c) => /\b(dev|start|serve)\b/.test(c);
test("live managed services and server-looking shell commands; nothing else", () => {
  const r = collectRunning(
    [{ name: "fe", cwd: "/fe", command: "npm run dev", status: "running", port: 3022 }, { name: "x", cwd: "/x", command: "npm run dev", status: "exited" }],
    [{ tabId: "t1", name: "be", cwd: "/be", running: "npm start" }, { tabId: "t2", name: "c", cwd: "/c", running: "git rebase -i" }, { tabId: "t3", name: "d", cwd: "/d", running: null }],
    isServer,
  );
  assert.deepEqual(r.map((w) => [w.kind, w.name, w.port]), [["service", "fe", 3022], ["shell", "be", undefined]]);
  assert.equal(r[1].tabId, "t1");
});
test("the same command in the same folder counts once, as the service", () =>
  assert.equal(collectRunning([{ name: "fe", cwd: "/fe", command: "npm run dev", status: "running" }], [{ tabId: "t", name: "fe", cwd: "/FE/", running: "npm run dev" }], isServer).length, 1));
test("a service still starting counts", () =>
  assert.equal(collectRunning([{ name: "fe", cwd: "/fe", command: "npm run dev", status: "starting" }], [], isServer).length, 1));
test("never starts anything unless the setting says restart", () => {
  const one = [{ kind: "service", name: "fe", cwd: "/fe", command: "npm run dev" }];
  assert.equal(onRelaunch("ask", one), "prompt");
  assert.equal(onRelaunch("stop", one), "none");
  assert.equal(onRelaunch("restart", one), "restart");
  assert.equal(onRelaunch("ask", []), "none");
  assert.equal(onRelaunch("restart", []), "none");
});
