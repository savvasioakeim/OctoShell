# Test bridge

How the unattended run's verifier drives the "OctoShell Test" build. `mcp.mjs` is an MCP stdio server with no dependencies (Node 18+). Register it as `octotest`:

```json
{ "mcpServers": { "octotest": { "command": "node", "args": ["<repo>/scripts/test-bridge/mcp.mjs"], "env": { "OCTOTEST_EVIDENCE": "<evidence folder>" } } } }
```

Agents inside the app never get these tools. The bridge isn't part of `octo_services`.

## Where it runs

A build has a bridge only when it's a debug build made for a bundle id other than `com.octoshell.app`. That's the test build, with no extra flag:

```
npm run tauri build -- --debug --bundles app --config '{"identifier":"com.octoshell.test","productName":"OctoShell Test"}'
```

- Rust: `src-tauri/src/testbridge.rs`, compiled only under `#[cfg(all(debug_assertions, test_bridge))]`. `build.rs` sets `test_bridge` when the build's bundle id isn't `com.octoshell.app`. It reads the id from `TAURI_CONFIG`, the variable through which the Tauri CLI hands the `--config` override to cargo. A plain debug build or `tauri dev` of the real app has no bridge. `--features test-bridge` forces the cfg on, for `cargo test --features test-bridge`. At run time the bridge checks the bundle id again. At startup it listens on `127.0.0.1` on a random port and writes the endpoint to `~/Library/Caches/OctoShell-com.octoshell.test/test-bridge.json` (mode 600):
  ```json
  { "port": 51234, "token": "<32 hex chars>", "pid": 4321, "bundleId": "com.octoshell.test" }
  ```
- Webview: `src/testbridge/testBridge.ts`. App imports it only when `__TEST_BRIDGE__` is true. `vite.config.ts` sets that from `TAURI_ENV_DEBUG`, which the Tauri CLI sets for `tauri dev` and `tauri build --debug`. A release build or a bare `npm run build` drops the module. A debug build of the real app still carries this module, because Vite doesn't know the bundle id. It only listens there, because nothing on the Rust side sends it requests.
- Wire: one TCP connection per request. Send one JSON line `{"token", "op", "args"}`, read one JSON line back. `{"ok": false, "error"}` is a failure. Until the window has loaded and restored its saved projects, the bridge answers `not ready: …` at once, and `mcp.mjs` retries that for up to 30 s.

Environment for `mcp.mjs`:

| Variable | Default | Meaning |
|---|---|---|
| `OCTOTEST_BUNDLE_ID` | `com.octoshell.test` | Which build to drive |
| `OCTOTEST_ENDPOINT` | `~/Library/Caches/OctoShell-<bundle id>/test-bridge.json` | Endpoint file, if it's somewhere else |
| `OCTOTEST_EVIDENCE` | the current folder | Where `screenshot` writes |

If the endpoint's pid is gone, every tool fails with a message saying so. Start the test build again.

## How input works

Clicks and keys are synthetic DOM events dispatched inside the page. The real cursor doesn't move and the app is never activated, so the test build can sit behind other windows. Because the events are synthetic, the browser does no default action for them. The app's own handlers (React `onClick`, `onKeyDown`, `onChange`) run as usual. The bridge itself adds the two defaults a test needs: Shift+Enter inserts a new line, and a single character key inserts that character, unless the app's handler took the key first.

`type` sets the field's value the way typing does, so React's `onChange` sees it.

## Tools

`tab` is a tab id or tab name everywhere. Without it, the tool uses the active tab. A tab is a project folder. Shell and agent are the two modes of its prompt box.

### snapshot `{id?, max_chars?}`

Returns the visible window as one line per element, indented by nesting:

```
- heading "Settings" [e2]
- textbox "Type a command… (Enter = run, Tab = autocomplete, Shift+Enter = new line)" [e41] focused: hello
- button "Agent" [e40]
- clickable "my-project" [e12]
- text: hello-from-bridge
```

Each line reads `role "name" [id] flags: value`. Roles come from ARIA where the markup has it, else from the tag (`button`, `textbox`, `link`, `checkbox`, `heading`, `img`, `combobox`). `clickable` is any element with a React click handler. `terminal` is a running command's xterm canvas, whose text isn't in the DOM, so read command output from `state` instead. Flags are `checked`, `pressed`, `selected`, `expanded`, `disabled` and `focused`. A textbox shows its value after the colon, with new lines as `\n`.

Ids stay the same across snapshots for as long as the element exists. Hidden tabs and other `display: none` content are left out. `id` limits the tree to one element's subtree. `max_chars` defaults to 40000, and a cut tree ends with `(truncated)`.

### find `{role?, name?, text?, exact?}`

Lists up to 50 visible matches as `{id, role, name}`. `name` and `text` match a part of the text, ignoring case, unless `exact` is true. `text` picks the innermost element that holds the text.

### click `{id | role / name / text, nth?, exact?}`

Clicks the element: pointerdown, mousedown, pointerup, mouseup, then click, at its centre. `nth` picks among several matches, counting from 0.

```json
{ "role": "button", "name": "Agent" }
{ "text": "my-project" }
{ "id": "e12" }
```

### type `{text, tab?, id? / role? / name?, replace?, submit?}`

Types into the tab's prompt box, or into a field you name by id, role or name. `replace` defaults to true; with false the text is appended. `submit: true` presses Enter afterwards. Answers with the field and its new value.

```json
{ "tab": "t2-shell", "text": "hello" }
{ "tab": "t2-agent", "text": "Reply with the single word pong.", "submit": true }
```

### key `{key, tab?, id? / role? / name? / text?}`

Presses a key on the tab's prompt box, or on a named element. Joins modifiers with `+`: `Enter`, `Ctrl+Enter`, `Cmd+Enter`, `Shift+Enter`, `ArrowUp`, `ArrowDown`, `Escape`, `Tab`. Answers with `handled` (the app called `preventDefault`) and the field's value afterwards.

### screenshot `{name}`

Captures the test build's main window, even when other windows cover it, with `screencapture -l <window number> -x -o`. The window number comes from CoreGraphics' window list: the largest normal window that the endpoint's pid owns. Saves to `$OCTOTEST_EVIDENCE/<name>.png` and answers `{path, bytes, window, frontmost}`. `frontmost` names the app that was in front at the time.

The process that runs `mcp.mjs` needs macOS Screen Recording permission (Terminal, OctoShell, or whatever started the verifier). Without it `screencapture` fails with "could not create image from window".

### state `{tab?, blocks?}`

```json
{
  "activeTab": "<id>",
  "tabs": [{
    "id": "<id>", "name": "t2-shell", "cwd": "/path", "active": true,
    "mode": "shell", "busy": false, "input": "hello",
    "agent": { "status": "idle", "busy": false, "needsInput": false, "activity": null,
               "provider": "claude", "model": null, "effort": null, "configDir": null, "approval": false,
               "sessionId": null, "context": null, "tokens": null, "halt": null, "queue": [] },
    "blockCount": 3,
    "blocks": [{ "kind": "command", "command": "echo hi", "status": "success", "exitCode": 0, "output": "hi" }]
  }],
  "settings": { "...": "every settings value, secrets shown as \"(set)\"" }
}
```

`agent.status` is one of `idle`, `active`, `quiet`, `stuck`, `done` or `error`, the same value the sidebar shows. `queue` lists messages typed during a turn that the agent hasn't read yet. `blocks` holds each tab's last 5 blocks by default. The block kinds are `command`, `agentText` (`role`, `text`, `queued`), `agentTool` (`tool`, `input`, `status`, `isError`) and `agentApproval`.

### wait_for `{text | stream | state, tab?, since_seq?, timeout_ms?, interval_ms?}`

Polls until one condition holds. The default timeout is 30000 ms, and the poll interval is 300 ms.

- `text`: the string appears in the snapshot. It's case-sensitive and includes textbox values.
- `stream`: a stdout line of the tab's agent contains the string. Only lines printed after the call count, so an earlier turn's line can't match. A fast reply can finish before the wait starts. To be safe, read `stream_tail` before the action that triggers the line and pass its last `seq` as `since_seq` (0 when there are no lines yet).
- `state`: a JavaScript expression over `state` (the whole `state` answer) and `tab` (the named or active tab) is true. `mcp.mjs` evaluates it in Node.

```json
{ "state": "tab.agent.status === \"idle\" && tab.agent.sessionId !== null", "tab": "t2-agent", "timeout_ms": 120000 }
{ "stream": "\"type\":\"result\"", "tab": "t2-agent", "since_seq": 0, "timeout_ms": 180000 }
```

A timeout is a tool error that names the condition. A `state` expression that throws (say `tab` isn't there yet) counts as false, and the timeout message quotes its last error.

### stream_tail `{tab?, lines?, since_seq?}`

Returns the last stdout lines of the tab's agent CLI, 20 by default and at most 2000: `{lines: [{seq, line}]}`. For Claude these are the raw stream-json lines, including the `"isReplay": true` echoes of our own messages, which the app itself doesn't forward to the UI. For Codex they're the ACP session updates as JSON. The bridge keeps each tab's last 2000 lines and cuts any line at 20000 characters. Use the last `seq` as `since_seq` to see only what comes next.

### open_tab `{cwd, name?, kind?, provider?, model?, effort?, profile?, config_dir?, approval?}`

Opens a folder as a project tab and focuses it inside the app. A folder that's already open returns its existing tab. `kind` is `shell` (default) or `agent`. `provider` is `claude`, `codex` (`acp-codex`), `gemini`, or any provider id. `profile` is an account profile id or name from settings. `config_dir` is an account folder (CLAUDE_CONFIG_DIR or CODEX_HOME) to use without a profile.

```json
{ "cwd": "/tmp", "name": "t2-agent", "kind": "agent", "provider": "claude", "model": "claude-haiku-5-5", "config_dir": "/Users/me/.claude-a" }
{ "cwd": "/tmp/codex-test", "name": "codex", "kind": "agent", "provider": "codex", "model": "gpt-6-luna", "config_dir": "/Users/me/.codex-a" }
```

### select_tab `{tab}`

Brings a tab to the front inside the app. The app itself isn't activated.

### settings_get `{path?}`

Returns the test build's settings, or one value by dotted path such as `agent.model` or `mobile.port`. Secrets come back as `"(set)"` or `""`.

### settings_set `{section, value}`

Changes settings through the app's own store, the same code path the Settings page uses.

- Sections that take a partial object: `agent`, `orchestrator`, `dispatchTiers`, `workspace`, `appearance`, `notifications`, `system`, `reviewAgent`, `ollama`, `memory`, `mobile`.
- Sections that take the whole new value: `globalRules`, `spendLimitUsd`, `questionTimeoutMin`, `sttEngine`, `autoUpdateCheck`, `orchestratorReadonly`, `envVars`.
- `profiles` takes `{name, configDir, provider?}`, adds that profile, and answers its id as `result`.

```json
{ "section": "agent", "value": { "model": "claude-haiku-5-5" } }
{ "section": "profiles", "value": { "name": "test", "configDir": "/Users/me/.claude-a" } }
```

## Release check

A release build must contain none of this:

```
npm run build
grep -rlE 'testbridge|test-bridge' dist/assets/*.js            # prints nothing
(cd src-tauri && cargo build --release)
strings "$CARGO_TARGET_DIR/release/octoshell" | grep -cE 'testbridge|test-bridge\.json'   # 0
```

To confirm the check can find the strings, run the same `strings` command on the test build's binary. It prints 1 or more:

```
strings ~/Documents/Code/octoshell-run/app/"OctoShell Test.app"/Contents/MacOS/* | grep -cE 'testbridge|test-bridge\.json'
```

The release profile strips symbols, so `nm` has nothing to search there. `strings` is the check that matters. The release `.js.map` files still hold App.tsx's source text, including the gated import line, but no bridge code.

## Limits

- Synthetic events only. A step that needs real HID input (an OS menu, a native file dialog) can't run through the bridge. The P8 real-click pass covers those.
- Output of a command that's still running lives in an xterm canvas. Read finished output from `state` blocks.
- There's no eval tool. The app's CSP has no `unsafe-eval`, so the page can't evaluate strings. `wait_for state` evaluates its expression in Node instead.
