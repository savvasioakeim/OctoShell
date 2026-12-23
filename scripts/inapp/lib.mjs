// What every scenario needs: named checks, a tally, and an app that is always
// ended, whatever happened on the way.
import { kill } from "../test-bridge/client.mjs";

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
    cleanup?.();
  }
  const bad = results.filter((r) => !r).length;
  console.log(`\n${results.length - bad} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
