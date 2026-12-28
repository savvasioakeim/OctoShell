// What every scenario needs: named checks, a tally, and an app that is always
// ended, whatever happened on the way.
import { STUB_DIR, call, kill, until } from "../test-bridge/client.mjs";

const results = [];
export function check(name, pass, detail) {
  results.push(!!pass);
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass || detail === undefined ? "" : `\n      ${JSON.stringify(detail)}`}`);
}

/** Run `body`, then `cleanup` once the app is gone, and exit 0 only if every
 *  check passed. */
export async function scenario(body, cleanup) {
  try {
    await body();
  } catch (e) {
    check(`ran to the end (${e.message})`, false);
  } finally {
    kill();
    // Thrown from here, it would end the run without its tally.
    try { cleanup?.(); } catch (e) { check(`cleaned up (${e.message})`, false); }
  }
  const bad = results.filter((r) => !r).length;
  console.log(`\n${results.length - bad} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}

/** Whether a text, or an element given as for `find`, comes on screen. A busy machine can take three times as long, and
 *  waiting costs nothing when the text is there. The state can have a block a moment
 *  before it is drawn, as after a restart. */
export async function appears(what, seconds = 20) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 100)))
    if ((await call("find", typeof what === "string" ? { text: what } : what)).matches.length) return true;
  return false;
}

/** Go to a category of the open Settings. What lies under the page can have the same
 *  names, so the one that is not covered counts. */
export async function settingsTab(section, tab) {
  for (const name of [section, tab]) {
    const { matches } = await call("find", { role: "button", name, exact: true });
    const on = matches.find((m) => !m.flags.includes("covered"));
    if (!on) throw new Error(`Settings has no "${name}"`);
    await call("click", { id: on.id });
  }
}

/** Put the stub first in the open tab's terminal, and stop unless it is what runs
 *  there. The terminal loads the user's profile, which can put the real CLI first,
 *  and that one would use a real account. Asked the way OctoShell runs it. */
export async function stubInTerminal(account) {
  const win = process.platform === "win32";
  const ask = win ? "cmd /c 'claude --version'" : "env claude --version";
  const set = win
    ? `$env:PATH='${STUB_DIR};'+$env:PATH; $env:CLAUDE_CONFIG_DIR='${account}'; ${ask}`
    : `export PATH='${STUB_DIR}':"$PATH" CLAUDE_CONFIG_DIR=${account}; ${ask}`;
  const lastBlock = (s) => s.tabs.find((t) => t.active).blocks.at(-1);
  await call("type", { text: set, submit: true });
  const which = lastBlock(await until("the terminal's CLI", (s) => lastBlock(s)?.status === "success" && s));
  if (which.output.trim() !== "0.0.0 (stub)") throw new Error(`the terminal runs a real CLI: ${JSON.stringify(which)}`);
}
