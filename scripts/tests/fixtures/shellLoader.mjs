// Loads the real ShellController, its stores and the orchestrator's real
// dependencies in node, by faking only what lies outside the page: Tauri, xterm
// and the DOM (shellFakes.mjs). Importing this file installs the module hooks for
// that one test process; `node --test` gives each test file its own.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const FAKES = pathToFileURL(resolvePath(here, "shellFakes.mjs")).href;
const FAKED = /^(@tauri-apps\/|@xterm\/)/;
const ASSET = /\.(wav|css|svg|png)$/;

registerHooks({
  resolve(specifier, context, next) {
    if (FAKED.test(specifier)) return { url: FAKES, shortCircuit: true };
    if (ASSET.test(specifier)) return { url: "data:text/javascript,export default ''", shortCircuit: true };
    if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      const base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      for (const file of [`${base}.ts`, `${base}/index.ts`]) {
        if (existsSync(file)) return { url: pathToFileURL(file).href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".ts")) return next(url, context);
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
    return { format: "module", source, shortCircuit: true };
  },
});
