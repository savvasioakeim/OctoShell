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

`click`, `type` and `key` refuse an element a person couldn't reach. That covers an element hidden behind another one at its centre, such as an overlay, and a disabled one. The error names what covers it. Pass `force: true` to act anyway. A tab that isn't selected has no layout, so its prompt box counts as reachable, and typing there works without `force`.

Before that check, they scroll the element to the middle of its scroll container when a person would have to scroll to reach it: its centre is off the window or cut off by a scrolling ancestor (a button below the fold of Settings), or it's covered by something next to the list it scrolls in (a dialog's own edge or footer). An overlay from elsewhere, like the welcome screen, scrolls nothing and is still an error. `click` answers `scrolledIntoView: true` when it scrolled.

## First run

The test build starts on a fresh profile, so it opens with the "Welcome to OctoShell" overlay over the whole window. Everything under it is marked `covered`, and `click`, `type` and `key` on it fail. Dismiss it the way a person would, before anything else:

```
wait_for {text: "AI Orchestration Engines"}
click {role: "button", name: "Get started", exact: true}
wait_for {text: "Welcome to OctoShell", gone: true}
```

That runs the overlay's own button, which records that onboarding is done for this profile. The overlay doesn't come back on later launches of the same profile. The first wait matters: while the environment scan runs, the button already reads "Get started" but is disabled, and `click` would say so. The check list, which starts with "AI Orchestration Engines", appears when the scan ends. If no agent CLI or shell was found, the button stays disabled and reads "Fix required dependencies". Click "Continue anyway" in that case.

## The QA window

QA opens in a window of its own, "OctoShell · QA", which runs the bridge too. Add `window: "qa"` to `snapshot`, `find`, `click`, `scroll`, `type`, `key`, `screenshot` or `wait_for {text}` to act there instead of in the main window. Every other tool, and every call without `window`, goes to the main window. While the QA window isn't open, a call with `window: "qa"` fails at once with `the qa window isn't open`, and `wait_for {text}` keeps waiting (with `gone: true`, a closed window counts as gone). The window closes with its ✕ button, `click {window: "qa", role: "button", name: "Close QA (verdicts are sent)"}`.

`screenshot {window: "qa"}` captures the window titled "OctoShell · QA". It floats above other windows, so it's found on any layer.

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

Each line reads `role "name" [id] flags: value`. Roles come from ARIA where the markup has it, else from the tag (`button`, `textbox`, `link`, `checkbox`, `heading`, `img`, `combobox`). `clickable` is any element with a React click handler. A clickable that holds controls (a button, field, link, heading or anything with a role) lists them under it like any container. That's how an open modal shows: its backdrop and panel both have a click handler, and every line of the dialog sits beneath them. A `dialog` or `alertdialog` role always lists its children. Loose text lines carry the whole text, however long. Names stay cut at 80 characters, ending in `…`. `terminal` is a running command's xterm canvas, whose text isn't in the DOM, so read command output from `state` instead. Flags are `checked`, `pressed`, `selected`, `expanded`, `disabled`, `focused` and `covered`. `covered` means another element sits on top of this one's centre, so a person couldn't click it. A textbox shows its value after the colon, with new lines as `\n`.

A link's name is its text, so `the T14 docs` for `[the T14 docs](https://example.com/t14)`. A link with no text falls back to `aria-label`, then `title`, then `href`. A checkbox, radio or slider without an `aria-label` is named by its `<label>`, so the Updates box in Settings reads `checkbox "Check for updates on launch and once a day"`.

Ids stay the same across snapshots for as long as the element exists. Hidden tabs and other `display: none` content are left out. `id` limits the tree to one element's subtree. `max_chars` defaults to 40000, and a cut tree ends with `(truncated)`.

### find `{role?, name?, text?, exact?}`

Lists up to 50 visible matches as `{id, role, name, flags}`. `flags` holds the same words as a snapshot line: `checked`, `pressed`, `selected`, `expanded`, `disabled`, `focused`, `covered`.

```json
{ "id": "e88", "role": "button", "name": "⬇ Pull model", "flags": ["disabled"] }
```

`name` and `text` match a part of the text, ignoring case, unless `exact` is true. They match the whole name and the whole text, not the snapshot's cut name, so a long sentence is found. A text field's value counts as its text. `text` picks the innermost element that holds the text, so a sentence split over a few inline tags finds the element that holds all of it. The answer's `name` is cut at 80 characters like the snapshot's.

### click `{id | role / name / text, nth?, exact?, force?, button?}`

Clicks the element: pointerdown, mousedown, pointerup, mouseup, then click, at its centre. `nth` picks among several matches, counting from 0. `button: "right"` sends a right click instead, ending in `contextmenu` rather than `click`, which opens a project's tab menu in the sidebar.

```json
{ "role": "button", "name": "Agent" }
{ "text": "my-project" }
{ "id": "e12" }
```

An element its scroll container cuts off is scrolled into view first (see How input works).

### scroll `{ref | id | role / name / text, nth?, exact?}` or `{to, feed?}` or `{to, ref | role / name / text}`

Moves a scroll container so a screenshot can see what's in it. Nothing scrolls on its own except a feed jumping to its newest message.

- With an element and no `to`: `scrollIntoView({block: "center"})` on it, so it lands in the middle of whatever scrolls around it (the orchestrator's chat, a tab's feed, a list, Settings). `ref` and `id` are the same, a snapshot id. The answer holds the element and the container's new `scrollTop`.
- With `to: "top"` or `"bottom"` and no element: scrolls a whole feed. `feed` is `tab` (default, the active tab's feed) or `orchestrator` (its chat log).
- With `to` and an element: scrolls that element's own scroll container to its top or bottom.

Scrolling is instant, not smooth, so a `screenshot` right after shows the new place. Answers `{to, scrollTop, scrollHeight, clientHeight}` for a `to` call.

```json
{ "text": "pings answered with no action", "nth": 8 }
{ "to": "bottom", "feed": "orchestrator" }
{ "role": "heading", "name": "Accounts", "exact": true, "to": "top" }
```

### type `{text, tab?, id? / role? / name?, replace?, submit?, force?}`

Types into the tab's prompt box, or into a field you name by id, role or name. `replace` defaults to true; with false the text is appended. `submit: true` presses Enter afterwards. Answers with the field and its new value.

On a `combobox` (a `<select>`), `text` picks the option with that label or value, the way choosing it with the mouse does.

```json
{ "tab": "t2-shell", "text": "hello" }
{ "tab": "t2-agent", "text": "Reply with the single word pong.", "submit": true }
{ "role": "combobox", "name": "Context strategy", "text": "Save tokens" }
```

### key `{key, tab?, id? / role? / name? / text?, force?}`

Presses a key on the tab's prompt box, or on a named element. Joins modifiers with `+`: `Enter`, `Ctrl+Enter`, `Cmd+Enter`, `Shift+Enter`, `ArrowUp`, `ArrowDown`, `Escape`, `Tab`. Answers with `handled` (the app called `preventDefault`) and the field's value afterwards.

### focus `{id? / role? / name? / text?, force?}`

Gives an element real keyboard focus, which a synthetic click doesn't. Focusing another element afterwards blurs the first, so its `onBlur` runs (the tunnel token saves on blur). Guards that read the focused element, like ⌘J's "not from the orchestrator column", see it too. Answers with `active: true` when the element took focus.

### run_script `{source, window?}`

Evaluates one JS expression in the page through the webview's native eval (`WebviewWindow::eval`, answered in `src-tauri/src/testbridge.rs`). The page's CSP (`script-src 'self'`) blocks `eval` and `new Function`, but not this. It answers `{started: true}` as soon as the script is handed over; the page keeps the value, as JSON, in `window.__octotest_result`, or `{"error": ...}` if it threw. Collect it with `script_result`. It exists only where the bridge does (test builds, token-checked). Made for a layout checker: `a layout script` sends a layout checker's script this way and prints the findings.

### script_result `{window?}`

Answers `{result}`: the last `run_script`'s value as a JSON string, or null while it hasn't finished. Reading it clears it, so poll until it isn't null.

### screenshot `{name}`

Captures the test build's main window, even when other windows cover it, with `screencapture -l <window number> -x -o`. The window number comes from CoreGraphics' window list: the largest normal window that the endpoint's pid owns. Saves to `$OCTOTEST_EVIDENCE/<name>.png` and answers `{path, bytes, window, frontmost}`. `frontmost` names the app that was in front at the time.

The process that runs `mcp.mjs` needs macOS Screen Recording permission (Terminal, OctoShell, or whatever started the verifier). Without it `screencapture` fails with "could not create image from window".

### state `{tab?, blocks?}`

```json
{
  "page": { "visibility": "visible", "focused": false },
  "activeTab": "<id>",
  "tabs": [{
    "id": "<id>", "name": "t2-shell", "cwd": "/path", "active": true, "built": true,
    "mode": "shell", "busy": false, "input": "hello",
    "agent": { "status": "idle", "busy": false, "needsInput": false, "activity": null,
               "provider": "claude", "model": null, "effort": null, "configDir": null, "approval": false,
               "sessionId": null, "inTerminal": false, "context": null, "limits": null, "liveModel": null, "branch": "",
               "tokens": null, "halt": null, "waiting": null, "progress": null, "queue": [], "mcp": [] },
    "shell": { "freezing": false, "readyPending": false, "running": null },
    "blockCount": 3,
    "blocks": [{ "kind": "command", "command": "echo hi", "status": "success", "exitCode": 0, "output": "hi" }]
  }],
  "notifyLog": [{ "seq": 7, "id": "orchestratorDone", "tab": null, "fired": true, "dot": "done", "...": "the last 20 notify_log entries" }],
  "away": { "awaySince": null, "card": null, "timing": { "awayMs": 900000, "turnMs": 300000 } },
  "closed": [{ "id": "<id>", "name": "t3", "cwd": "/path", "closedAt": 1761900000000, "worktrees": 0 }],
  "foreground": "<chat id>",
  "sessions": [{ "id": "<chat id>", "title": "New chat", "messageCount": 0, "tabIds": [], "...": "as the sessions tool" }],
  "orchestrator": { "thinking": true, "queue": ["also say hi"], "messageCount": 4,
                    "messages": [{ "role": "user", "text": "count the files" }] },
  "settings": { "...": "every settings value, secrets shown as \"(set)\"" }
}
```

`built` is false for a tab whose shell hasn't started yet. A tab starts the first time it is shown (the chat's tab in front after a launch or a chat switch, then each one when it is first selected) or when an action needs it, so after a restart only the active tab is built. An unbuilt tab answers only `{id, name, cwd, active, built: false, mode, busy: false, agent: {status: "idle", busy: false, sessionId}, blockCount: null, blocks: []}`: its stored folder, and the mode and agent session id it comes back with, read from the keys the tab reads when it starts. `select_tab` builds it. `type` and `key` on its prompt box fail until then.

`agent.inTerminal` is true while the tab's session runs as `claude --resume` in its terminal ("Open in terminal" in the tab menu). Then `mode` is `shell` and `shell.running` holds that command.

`agent.mcp` lists the MCP servers of the tab's live Claude session that failed or need a login, as the MCP chip shows them: `{name, status, error}`, with `status` either `failed` or `needs-auth`.

`agent.limits` is what the status row shows for the plan: `{session, week}`, each `{usedPercent, resetsAt}` (epoch seconds), read from the live Claude session with `get_usage` after a turn. `agent.liveModel` is the session's model id from `get_context_usage`, and `agent.branch` is the tab's git branch. After each Claude turn `stream_tail` holds one `{"type":"octo_status","request":"get_context_usage",...}` line and, at most once a minute, one for `get_usage`, with what the row was given.

`agent.waiting` is the watchdog's flag: `{on, at}` when the last turn ended on `STATUS: WAITING` with no background task left running, else null. `on` is what the status line says it waits on, without the brackets (`on the deploy`), or `""` for a bare `WAITING`. `at` is when that turn ended (ms since the epoch). The flag shows as a row in the orchestrator's "Waiting on you" strip, `<tab name> is waiting (<on>) with nothing running to wake it`, and is told once as `agentWaiting` in place of `agentDone`. The tab's next turn or the row's Dismiss clears it.

`agent.progress` is the progress bar over the tab's feed, or null when none shows: one `{text, status}` per step, `status` being `completed`, `in_progress` or `pending`. With Progress steps set to Off (Settings, or the project's own setting) it's always null. Once a turn has ended it's null unless every step is `completed`.

`agent.doneGate` is the Done gate (Settings, Review agent, "Done gate") of the tab's last turn that ended on `STATUS: DONE`: `{state, command, code, output, at}`, or null when the gate is off, the folder (and its repo's main checkout) has no Tests command in Project scripts, or the next turn started. `state` is `running` while the Tests command runs, then `passed` or `failed`. `code` is its exit code, null while running or when it was stopped after 10 minutes. `output` is its last 40 lines, stdout then stderr. `at` is when the turn ended. A failure adds an assistant block to the feed that starts `⛔ Done gate failed, so this STATUS: DONE doesn't count.`, makes `agent.status` read `error`, and is told as `agentFailed` in place of `agentDone`. While it runs, `agent.status` reads `active` and nothing is told yet.

`agent.status` is one of `idle`, `active`, `quiet`, `stuck`, `waiting`, `blocked`, `done` or `error`, the same value the sidebar shows. `waiting` is a turn that ended on `STATUS: WAITING` with no background task left (the tab the "Waiting on you" strip lists), `blocked` one that ended on `STATUS: BLOCKED`; a `wait_for` on `done` never fires for those. `queue` lists messages typed during a turn that the agent hasn't read yet. `blocks` holds each tab's last 5 blocks by default. The block kinds are `command`, `agentText` (`role`, `text`, `queued`), `agentTool` (`tool`, `input`, `status`, `isError`), `agentApproval`, `agentCommand` (a slash command the CLI ran itself: `command`, `args`, `text`, for `/context` a `context` with `used`, `window` and the number of `categories`, and `recap`, which is `away` or `turn` for a `/recap` OctoShell sent itself and null otherwise) and `agentCompact` (`trigger`, `before`, `after`).

`away` is the "While you were away" state. `awaySince` is when the window went away (ms since the epoch), or null while it's in focus. `card` is the card on screen, or null: `{since, back, tabs}`, where each tab is `{id, name, turns, waiting, workedMs, running, recap?}`. `turns` are the turns that finished while away, each `{startedAt, finishedAt, failed, error?, status?, sentence?, tools, recap?}`. `waiting` holds one line per pending question or approval. `recap` is missing for a tab that gets none, null while its `/recap` is on its way, and the text once it's in. `timing` holds the two thresholds in force, which `debug_set` (`recapAwayMs`, `recapTurnMs`) can shorten.

`idleCompact` is the tab's idle-compaction check: `fireAt` (epoch ms) while one is armed, else null; `lastRequestAt`, the start of the session's last API request; `cacheTtl` (`1h`, `5m` or null), the prompt cache that request wrote to; `rateStatus`, the last `rate_limit_event` status; and `lastModel`, the model the last turn ran on.

`context` is the tab's Settings → Context strategy, for native Claude and Codex tabs (null for the others):
- `effective` holds `window` (the model's context window in tokens, null when unknown), `compactPct` and, for Claude only, `idleCompaction`, `idleMinTokens` and `idleTimerMin`. Each is `{value, source}`, and `source` is `profile` (an Advanced override for this account and model), `global`, `cli` (the CLI's own settings) or `default`. `compactTokens` is the compact point in tokens.
- `flags` is what the CLI was last started with: `{claude: {...}}`, the keys added to Claude's `--settings` (`autoCompactWindow`, `idleCompaction`, `env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`), or `{codex: {...}}`, the keys put in codex-acp's `CODEX_CONFIG` (`model_auto_compact_token_limit`). The value is null when nothing was passed. A Codex session keeps the config it started with, so `flags.codex` only changes when a new session starts.

`review` is the tab's review agent (Settings, Review agent): `{active, busy, passes, prompt, verdict}`. `passes` counts the review passes started on the tab since the page loaded. `prompt` is the last pass's opening prompt, which holds the task, the branch and HEAD, and the diff. `verdict` is `{blocking, summary}` once the pass has ended with one, else null. The automatic pass runs after a dispatched turn only when HEAD moved since the folder's last review, or the turn opened a PR with `gh pr create`. The review agent's own stream isn't in `stream_tail`, which holds the tab's coding agent only.

`manualTesting` lists every manual-testing pass ("Merge ready PRs for testing" in a project's tab menu), one per testing worktree: `{worktree, repoRoot, project, base, branch, builtAt, notices, seed, prs}`. `branch` is `<base>-testing`. `notices` are the lines the QA window shows above its tabs (drafts left out, PRs that didn't merge cleanly, a failed seed). `seed` is the last "Seed test data" run, `{command, code, output}`, or null when the project has none. Each PR is `{number, title, url, head, sha, points, checked, verdict, notes, testedAt, merge?}`: `sha` is the head commit merged into the testing branch, `points` are its checkboxes and `checked` their state, `testedAt` is when the last box was ticked (null while it isn't manually tested), and `merge` is `{state, error?, at}` once "Allow automatic merge after manual testing" tried to merge it on GitHub (`merging`, `merged` or `failed`). `auto` is set once Auto-QA (Settings, Review agent, "Auto-QA") ran on that head: one entry per point, `{state, command?, code?, output?, why?}`. `proved` means OctoShell ran `command` in the testing worktree and it exited 0, so the point's box is ticked; `failed` means it ran and didn't; `eyes` means no check was given, with `why`, and the box shows "Needs your eyes". Auto-QA never sets `testedAt` or `verdict`. The pass's `autoQa` is `{state, note, at}` for its last run: `running`, `done`, or `stopped` (the Done gate failed, or the agent gave no checks), and `note` is the last line of the QA window's notices.

`vacuum` is the last automatic VACUUM since the page loaded, or null: `{at, freeBytes, before, after}`, sizes in bytes. It runs 10 s after a closed project's history is deleted (and once, a minute after launch) when at least 256 KB of the database is free pages and that's a quarter of the file or 8 MB. It then checkpoints the WAL with TRUNCATE, so `octoshell.db` shrinks on disk and `octoshell.db-wal` goes to 0 bytes.

`tabs`, `activeTab` and `closed` are the chat in front's. `foreground` is that chat's id and `sessions` every chat, as `sessions` answers them.

`closed` is the sidebar's Closed list, newest first: one row per closed project, `{id, name, cwd, closedAt, worktrees, missing?}`. `id` is the closed tab's id (a repo's, when it took its worktrees with it), `worktrees` how many closed with it, and `missing` is true when the folder was gone at the last reopen.

`orchestrator` is the orchestrator panel, or null when it isn't open. `thinking` is true while a turn runs. `queue` lists messages typed during that turn that it hasn't read yet, oldest first. `messages` holds the chat's last 5 messages by default (`blocks` sets how many), and `messageCount` all of them.

`page.visibility` is `hidden` when the window is minimized or fully covered. WebKit then slows the page's timers and stops its animation frames, so record it next to a step that times out. `page.focused` is false whenever another app is in front.

`shell` is the tab controller's own record of the running command. `running` names the command. `freezing` is true between the command's end marker and the moment its output lands in the block, and `readyPending` is a prompt that arrived in that gap. A block stuck at `running` with `freezing` false never received its end marker. Check `pty_tail` to see whether the shell sent one.

### wait_for `{text | stream | state, tab?, since_seq?, timeout_ms?, interval_ms?}`

Polls until one condition holds. The default timeout is 30000 ms, and the poll interval is 300 ms.

- `text`: the string appears on screen. It's matched the way `find {text}` matches, against the whole text of every visible element and every text field's value, but case-sensitive. A name that lives only in an `aria-label` or `title` counts too, through the snapshot. With `gone: true` it waits for the string to disappear instead.
- `stream`: a stdout line of the tab's agent contains the string. Only lines printed after the call count, so an earlier turn's line can't match. A fast reply can finish before the wait starts. To be safe, read `stream_tail` before the action that triggers the line and pass its last `seq` as `since_seq` (0 when there are no lines yet).
- `state`: a JavaScript expression over `state` (the whole `state` answer) and `tab` (the named or active tab) is true. `mcp.mjs` evaluates it in Node.

```json
{ "state": "tab.agent.status === \"idle\" && tab.agent.sessionId !== null", "tab": "t2-agent", "timeout_ms": 120000 }
{ "stream": "\"type\":\"result\"", "tab": "t2-agent", "since_seq": 0, "timeout_ms": 180000 }
```

A timeout is a tool error that names the condition. A `state` expression that throws (say `tab` isn't there yet) counts as false, and the timeout message quotes its last error.

### stream_tail `{tab?, lines?, since_seq?}`

Returns the last stdout lines of the tab's agent CLI, 20 by default and at most 2000: `{lines: [{seq, line}]}`. For Claude these are the raw stream-json lines, including the `"isReplay": true` echoes of our own messages, which the app itself doesn't forward to the UI. For Codex they're the ACP session updates as JSON, plus a line for each request OctoShell sends about the running turn: `{"sent":"_session/steering","outcome":"injected"}` for a message typed mid-turn (the outcome is the adapter's answer, or `error: …`), and `{"sent":"session/cancel"}` for Stop. The bridge keeps each tab's last 2000 lines and cuts any line at 20000 characters. Use the last `seq` as `since_seq` to see only what comes next.

`tab: "orchestrator"` reads the `claude` CLI of the orchestrator's turns instead, and `wait_for {stream}` takes it too. Strategy Mode and macros run through the same path, so their lines land there as well.

### pty_tail `{tab?, lines?, since_seq?}`

Returns the last events of the tab's shell as the backend saw them, 20 by default: `{lines: [{seq, line}]}`.

- `in "echo hi\r"` is what the app wrote to the PTY, recorded only once the write succeeded. The Enter that a `key` or `type` call submits shows up here.
- `write failed "echo hi\r": <error>` is a write that didn't reach the PTY, for example to a tab whose shell is gone.
- `out "hi\r\n"` is the output of a running command. Output between commands isn't kept.
- `end 0` is a command's end marker, with its exit code.
- `ready` is a new prompt, and `cwd /path` is the shell reporting its folder.
- `closed: no more output reaches the window` means the backend stopped forwarding this shell's output.

Use it when a command block stays `running`. If `end` is there but the block never finished, the window got the marker and stalled on it. If `end` isn't there, the shell never sent one.

### logs `{lines?, since_seq?}`

Returns the errors and warnings the page logged since the bridge started, newest last, 50 by default and at most 200: `{entries: [{seq, at, level, text}]}`. `level` is `error`, `warn`, `uncaught` or `unhandled rejection`, and `text` includes the stack. A build launched from Finder has no visible console, so this is where an exception inside a handler shows up.

### open_tab `{cwd, name?, kind?, provider?, model?, effort?, profile?, config_dir?, approval?}`

Opens a folder as a project tab and focuses it inside the app. A folder that's already open returns its existing tab. `kind` is `shell` (default) or `agent`. `provider` is `claude`, `codex` (`acp-codex`), `gemini`, or any provider id. `profile` is an account profile id or name from settings. `config_dir` is an account folder (CLAUDE_CONFIG_DIR or CODEX_HOME) to use without a profile.

```json
{ "cwd": "/tmp", "name": "t2-agent", "kind": "agent", "provider": "claude", "model": "claude-haiku-5-5", "config_dir": "/Users/me/.claude-a" }
{ "cwd": "/tmp/codex-test", "name": "codex", "kind": "agent", "provider": "codex", "model": "gpt-6-luna", "config_dir": "/Users/me/.codex-a" }
```

### select_tab `{tab}`

Brings a tab to the front inside the app. The app itself isn't activated. A tab that isn't built yet starts first, with its history, and the answer waits for that: `{tab}` is its built state. An error when it won't start (it moves to `closed`).

### sessions `{}`

Every chat as the Chats list has it, newest first, and which one is in front: `{foreground, sessions}`. Each chat is `{id, title, updatedAt, status, counts: {agentsRunning, agentsWaiting, tabs}, projects: [{id, name, cwd, parentId?}], tabIds, closed, activeTabId, live, messageCount}`. `tabIds` and `projects` are its open projects in the sidebar's order, `closed` its Closed list, `activeTabId` the tab it shows (or showed last, for a chat behind), `live` whether its orchestrator has started (it came to the front, or something was sent to it) and `messageCount` how many messages it holds.

### switch_session `{session}`

Brings a chat to the front, as a click on its row in the Chats list does. `session` is its id, or its title when only one chat has that title. Answers once the chat is usable: `{foreground, activeTab, interactiveMs, frames}`. Usable means the sidebar shows the chat's tabs and the tab it shows is built with its prompt box on screen (only that tab starts; the others stay `built: false`), or, for a chat with no projects, that the empty workspace is up and `activeTab` is null. `interactiveMs` is timed in the page, from the switch to the first animation frame where that holds. `frames` is false when the page showed no animation frame on the way (a hidden window), so the number came from a 100 ms timer instead. An error after 15 s.

### new_session `{}`

Starts a fresh chat in front, as New chat does, with no projects. Answers `{session}`, its id, once the sidebar shows it.

### close_project `{tab, session?}`

Closes a tab as the sidebar's × does: it stops its processes and goes to the Closed list with its history and agent session, and a repo takes its open worktrees with it. Answers once the tab is off the bar: `{closed: {id, name, cwd, closedAt, worktrees}}`, the new Closed row. A chat's last project closes too. `session` (an id or a title) closes a tab of a chat behind, loading its tabs first; without it, the tab is the chat in front's.

### reopen_project `{id | cwd, session?}`

Reopens a closed project under its old id: `id` is a Closed row's id (a repo comes back with its worktrees), `cwd` any closed tab's folder. Answers `{tab}` once it's on the bar and in front, with `blockCount` holding the history it came back with. With `session`, it's that chat's Closed list, and a chat behind keeps the tab as the one it shows next instead of bringing it to the front. An error when nothing came back: it isn't closed, its folder is gone (its row then has `missing: true`), or it wouldn't start, in which case it stays in `closed`.

### remove_project `{tab | id, delete_from_disk?, session?}`

Does what Remove from OctoShell does once confirmed, without the dialog. `session` names another chat than the one in front, as for `close_project`. `tab` is an open tab (id or name), `id` an open tab's id or a Closed row's. Its history, agent session and per-tab keys are deleted, and the folder stays on disk unless `delete_from_disk` is true on an open worktree, which runs `git worktree remove --force` and deletes the folder. `delete_from_disk` is refused, with an error, for any tab outside `~/Library/Caches/octoshell-run/sandbox/`. Removing a Closed row forgets the worktrees closed with it too; their folders stay. Answers `{removed: [ids]}` once none of them is listed. The deleted history's space comes back with the next automatic VACUUM, about 10 s later (see `state.vacuum`).

### storage_keys `{match}`

The localStorage keys whose name contains `match`, sorted: `{keys: [...]}`. With a tab id, these are the keys that tab keeps (mode, agent session, model, account, approval, edits). A removed tab has none.

### settings_get `{path?}`

Returns the test build's settings, or one value by dotted path such as `agent.model` or `mobile.port`. Secrets come back as `"(set)"` or `""`.

### settings_set `{section, value}`

Changes settings through the app's own store, the same code path the Settings page uses.

- Sections that take a partial object: `agent`, `orchestrator`, `dispatchTiers`, `workspace`, `appearance`, `notifications`, `system`, `reviewAgent`, `ollama`, `memory`, `mobile`.
- Sections that take the whole new value: `globalRules`, `spendLimitUsd`, `questionTimeoutMin`, `sttEngine`, `autoUpdateCheck`, `orchestratorReadonly`, `envVars`, `contextStrategy` (`default`, `save` or `keep`), `progressSteps` (`always`, `bigger` or `off`).
- `profiles` takes `{name, configDir, provider?}`, adds that profile, and answers its id as `result`.

```json
{ "section": "agent", "value": { "model": "claude-haiku-5-5" } }
{ "section": "profiles", "value": { "name": "test", "configDir": "/Users/me/.claude-a" } }
```

### notify_log `{since_seq?}`

Every `notifyEvent` call since the page loaded, oldest first, at most 200: `{entries: [{seq, at, id, tab, fired, wantSound, wantBanner, sound, banner, reason?, error?, dot, push, title, body}]}`. An entry is written when the call is over, so read it a moment after the event.

- `id` is the event (`agentQuestion`, `agentApproval`, `agentWaiting`, `agentFailed`, `agentDone`, `orchestratorDone`, ...). `tab` is the tab id it's about, or null for the orchestrator.
- `fired` is true when the settings let the event through. When they don't, `reason` is `muted`, `scope` (the "Notify me about" setting), `off` (the event's row says Nothing), `in view` (the window is focused and the tab is the one showing) or `dot only` (an orchestrator turn that only paints the taskbar dot).
- `wantSound` and `wantBanner` are what the event's row asked for. `sound` and `banner` are what went out: `sound` once the sound started, `banner` once macOS took the banner (on other platforms, once the plugin was called). A wanted one that failed leaves its flag false and says why in `error`, for example `banner: notification permission not granted`.
- `dot` is the taskbar dot the call painted (`done`, `error`) or null. Only the orchestrator's turns paint it.
- `push` is true when the call sent the phone push (`push_notify`). Only an agent tab's turn end asks for one. The mute and the scope stop it, the event's row and `in view` don't. It's sent whether or not a phone is subscribed, so a true here doesn't mean a phone got it.

A tab announces each event at most once per turn, so a repeat in the same turn isn't called at all and isn't logged. Only a test-bridge build records these. The banner itself still goes to macOS as usual. `state` carries the last 20 entries as `notifyLog`, so `wait_for {state: "state.notifyLog.some(e => e.seq > 6 && e.dot === 'done')"}` can wait for one.

### click_notification `{seq}`

Does what a click on that notification's banner does: opens the tab it's about, through the same function the click from macOS reaches. Answers `{activeTab}` once the selection has landed, waiting up to 2 s for the render. It fails for a notification that showed no banner or isn't about a tab. The macOS half (the banner noticing the click and raising the window) needs a real click, so only the P8 pass covers it.

### simulate_focus `{focused}`

Runs what the window's own `blur` (`focused: false`) and `focus` (`focused: true`) events run for the "While you were away" card. The real window keeps its focus, and the rest of the app (notifications, `state.page.focused`) still sees the real one. Answers `{away}`, the same object as `state.away`.

Only the first `false` starts the away clock. `true` shows the card if the window was away for at least `timing.awayMs` (shorten it with `debug_set`), Recaps is on (Settings, Notifications, Advanced), and some project tab finished a turn, has a question or approval pending, or is still working. A tab that finished a turn with a tool call, on a Claude session, also gets one `/recap`. Its stream shows a line with `"local_command_run":{"command":"recap"`. A real focus change in between counts the same as a simulated one.

### debug_set `{value}`

Shortens what a person would wait for, so a test doesn't take an hour. The values live in the page, so a reload (`load_storage`, a relaunch) drops them. `value` takes these keys, each a positive number, or null to drop it:

- `idleCompactFraction`: when an idle tab is checked for compaction, as a share of the 1 h prompt cache since the session's last request. The real value is 0.9 (54 min). 0.03 makes it 108 s.
- `idleCompactMinTokens`: the least context worth compacting. It replaces `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` (200k by default, never under 100k), and may go below the floor.
- `recapAwayMs`: how long the window must be out of focus before the "While you were away" card shows. The real value is 900000 (15 min).
- `recapTurnMs`: how long a turn must run before it gets a recap under its footer. The real value is 300000 (5 min).
- `autoCleanMs`: how often auto-clean (Settings, Workspace, "After PR merge/close") asks `gh` which worktrees' PRs have finished. The real value is 300000 (5 min), and the poll runs only while the window has focus. With this set it runs whether or not the window has focus. The poll is a chain of single timeouts that only exists while a worktree tab is open with this mode on, so a new value applies from the next check, the next focus, or the next worktree opening or closing.

Answers every override now in force: `{value: {idleCompactFraction: 0.03}}`.

Every idle check leaves one line in the tab's `stream_tail`: `{"type":"octo_idle_compact","outcome","contextTokens","lateMs","minTokens"}`. `minTokens` is what the settings say, before any override. `outcome` is `started` when it sent `/compact`, else why it didn't, checked in this order: `compaction_off` (`autoCompactEnabled` false, or `DISABLE_COMPACT` / `DISABLE_AUTO_COMPACT` set), `idle_compaction_off` (`idleCompaction` false), `model_changed` (the tab's model differs from the last turn's), `lapsed` (the timer fired over 60 s late, as after sleep), `small`, `rate_unknown` (no `rate_limit_event` has come yet, as with an API key login), `near_limit` (the rate-limit status isn't `allowed`), `busy`, `present` (the prompt box changed in the last 60 s), or `settings_unreadable`. `lateMs` is measured after the settings are read, just before deciding. A turn that starts while they're being read cancels the check, with no line. The settings come from the profile's `.claude.json` and `settings.json`, then the project's `.claude/settings.json` and `.claude/settings.local.json`, later files winning. Either way the check doesn't come back until another turn ends.

### load_storage `{key, value}`

Writes one localStorage key (a string as is, anything else as JSON) and reloads the page, so the app reads it the way it does on launch. Until the page is back, every tool answers `not ready` and `mcp.mjs` retries. Use it to load a copy of real settings, for example `octoshell.settings.notifications`. The app never reloads its page on its own. In the T9 run, after each reload the restored shell tab showed "The shell keeps exiting right after it starts" and every tab read "error" in the sidebar; the cause hasn't been looked into. So read settings after a `load_storage`, and run anything that needs a working tab before it.

## Stub CLIs

The test build puts `~/Library/Caches/OctoShell-com.octoshell.test/bin` at the front of its PATH at startup. A script the app runs itself (`sh -c`, such as the auto-clean poll's `gh pr list`) finds an executable there before the real one, so a test can stand in for `gh` on a throwaway repo with no GitHub remote. The folder may be missing or empty. Shell tabs run your login files, which set PATH again, so a command typed in a tab still gets the real tool. Agent CLIs the app starts inherit the PATH, so a stub there reaches their tool calls too: remove it when the test ends.

## Stub orchestrator

`claude-stub.mjs` stands in for the orchestrator's `claude`, so a test can script its replies without spending tokens. `installStub(rules)` in `scripts/inapp/lib.mjs` copies it into `<cache>/stub` and writes an executable `<cache>/bin/claude` that runs that copy (`<cache>` is `~/Library/Caches/OctoShell-com.octoshell.test`). The copy matters: the test build may have no privacy grant for `~/Documents`. A fresh `launch()` wipes the cache, so install it after the launch. `removeStub()` deletes both, and the in-app scripts call it when every scenario ends.

- It acts only when its working folder is `<cache>/workdir`, the neutral folder the orchestrator runs in (`platform.rs` `neutral_dir`). Anywhere else (an agent tab, the review agent) it runs the next `claude` on PATH after `<cache>/bin` with the same arguments, stdio and exit code, so agent tabs keep the real CLI. An agent started with no folder also runs in `<cache>/workdir`, and would get the stub.
- Rules live in `<cache>/stub/script.json`: `[{ match, reply?, delayMs?, error? }]`. For each stream-json user line it reads, it echoes `{"type":"user","isReplay":true,"uuid":…}` and appends `{at, text}` to `<cache>/stub/prompts.jsonl` (`stubPrompts()`). The first rule whose `match` is part of that text answers it after `delayMs`: an `assistant` line and a `result` line with `reply` (session id `stub-<n>`), or with `error`, a result with `is_error: true`. With no rule it answers `stub: no rule matched`. It exits when stdin closes.
- The text it matches is the whole first message of a turn, which on a fresh conversation carries the workspace context. Match on a token only your prompt contains.
- Don't type into the orchestrator during a stub turn: a steer keeps stdin open, and the stub answers each message once without the CLI's mid-turn behaviour.

`scripts/inapp/orchestrator.mjs` (O1 to O12) and `scripts/inapp/tabs.mjs` (T1 to T6) use it. Run them from a clean env, as everything here:

```
env -i HOME=$HOME USER=$USER PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin node scripts/inapp/orchestrator.mjs [--expect today|fixed] [--only O4]
env -i HOME=$HOME USER=$USER PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin node scripts/inapp/tabs.mjs [--expect today|closeKeeps] [--only T4]
```

`--expect` takes a comma list (`fixed,closeKeeps`) and defaults to `today`. Before each scenario they wait for `IDLE_S` seconds of HID idle (default 300) and for machine pressure to leave RED, then launch the test build fresh. Input during a scenario kills the app, and the scenario runs again after the next idle stretch. Waits that add up past `IDLE_CAP_MIN` minutes (default 60) end the run with exit code 3. Evidence goes to `~/Documents/Code/octoshell-run/evidence/inapp/<HEAD>/<script>/`, one JSON per scenario plus `summary.json`. Any FAIL exits 1. Test folders live in `~/Library/Caches/octoshell-run/sandbox/inapp`.

## MCP stubs

`mcp-stub.mjs` gives a test the MCP servers the MCP chip reacts to, with no dependencies. `node mcp-stub.mjs stdio <flag file>` is a stdio server that fails to start until the flag file holds `ok`. `node mcp-stub.mjs http <port>` listens on `127.0.0.1`: `/mcp` needs an OAuth login it never grants, and `/echo` fails with an error that repeats the request's credentials. The file's header has the details. Copy it out of `~/Documents` before the test build runs it.

The chip's own requests show up in `stream_tail` as `{"type":"octo_mcp", "request", "shown"}` lines, holding what OctoShell showed, never the CLI's raw answer (which carries the servers' config).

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
