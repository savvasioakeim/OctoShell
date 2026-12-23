// npm run test:build: a debug build under its own bundle id, which is what puts
// the test bridge in it and keeps it out of the installed app's files.
import { spawnSync } from "node:child_process";

const mac = process.platform === "darwin";
const config = JSON.stringify({ identifier: "com.octoshell.test", productName: "OctoShell Test", bundle: { createUpdaterArtifacts: false } });
const args = ["node_modules/@tauri-apps/cli/tauri.js", "build", "--debug", ...(mac ? ["--bundles", "app"] : ["--no-bundle"]), "--config", config];
process.exit(spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1);
