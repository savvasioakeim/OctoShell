# Driving a test build

A test build is OctoShell under its own bundle id, `com.octoshell.test`. It runs
beside the installed app with its own database, settings, cache, scratch folder,
phone port and Docker label, and a script can drive it. Windows and macOS.

```
npm run test:build    # build it (a debug build, a few minutes)
npm run test:app      # walk through the app and check it works
```

`test:app` wipes the test profile first. A window opens while it runs.

## How it works

The test build listens on a random localhost port and writes the port and a
random token to `test-bridge.json` in its cache folder. `client.mjs` reads that
file, sends one JSON line per request and gets one back. Clicks and keys are
dispatched inside the page: the cursor does not move. A synthetic click is
refused when something covers the element or it is disabled, as it would be for
a person. Pass `"force": true` to do it anyway.

The Rust half (`src-tauri/src/testbridge.rs`) compiles only into a debug build
made for another bundle id. The page half (`src/testbridge/`) is dropped from a
release bundle.

## By hand

With a test build running:

```
node scripts/test-bridge/cli.mjs snapshot
node scripts/test-bridge/cli.mjs click '{"role":"button","name":"Settings"}'
node scripts/test-bridge/cli.mjs screenshot settings
```

In PowerShell 5.1, escape the inner quotes: `'{\"name\":\"Settings\"}'`.

## Requests

An element is named by `id` (from `snapshot` or `find`) or by any of `role`,
`name` and `text`, with `nth` when several match and `exact` for the whole text.

| Request | Arguments | What it does |
|---|---|---|
| `state` | `tab`, `blocks` | Tabs with their last blocks and agent status, the orchestrator's last messages |
| `snapshot` | `id`, `max_chars` | The visible page as indented text |
| `find` | an element | Up to 50 matches, with flags such as `disabled` and `covered` |
| `click` | an element, `button: "right"` | |
| `type` | `text`, a field or `tab`, `submit`, `replace: false` | Without a field: the tab's prompt box. Also chooses in a dropdown |
| `key` | `key` like `Ctrl+Enter`, a field or `tab` | |
| `paste` | `image: true` and/or `text`, a field or `tab` | A small PNG as if copied from the screen. `handled` is false when the page left it to the text box |
| `scroll` | an element, `to: "top"` or `"bottom"` | Into view, or its container to an end |
| `wheel` | an element, `by`, and `x`, `y` from 0 to 1 | The wheel over that part of it. A minus `by` is away from you |
| `drag` | an element, `dx`, `dy` | A drag from its middle |
| `open_tab` | `cwd` | Opens the folder as a project, without the folder dialog |
| `select_tab`, `close_tab` | `tab` (id or name) | `close_tab` refuses a worktree, whose dialog can delete its folder |
| `settings_get` | `path` like `agent.model` | Secrets come back blanked |
| `settings_set` | `section`, `value` | |
| `next_folder` | `cwd` | What the next folder window answers, once and without showing it. No `cwd` is Cancel |
| `storage_set` | `key`, `value` | Writes one `octoshell.` key, for seeding a profile before a relaunch |
| `come_back` | `minutes` | As if the window got the focus back after that long |
| `logs` | `since_seq` | Warnings, errors and uncaught exceptions from the page |
| `quit` | | The normal way out |

A request that serves one feature belongs in the change that adds the feature.

## Measuring

`npm run test:perf` fills the test profile with ten made-up projects and reports
how long they take to come back, and the memory and CPU the app uses while idle.
It takes about a minute. Keep a run and compare against it:

```
npm run test:perf -- --label before
npm run test:perf -- --label after --compare <path the first run printed>
```

Compare only runs from the same machine. Launch time and memory repeat within a
few percent. Idle CPU does not (2.9 and 5 % of one core in two runs of the same
build), so read it as an order of magnitude.

## Writing a scenario

Import from `client.mjs`: `launch`, `call`, `until`, `sandbox`, `screenshot`,
`quit`, `kill`. `scripts/inapp/smoke.mjs` is the example. Work only in folders
from `sandbox()`, and wrap it in `scenario()` from `scripts/inapp/lib.mjs`, which
always ends the app.

An agent turn costs money and needs an account, so a scenario uses a stand-in.
`installStub()` compiles `claude-stub.rs` into the test build's own cache folder,
which is first on that build's PATH and on nobody else's. Check its first answer
before going on, and pass `removeStub` to `scenario()`. The top of that file lists
the marks a prompt can carry to make it wait, fail, or report a context size or
plan limits. Its events are copied from the real CLI: when you add one, run the
real thing first and copy what it sends.

What needs no app at all goes in `scripts/tests` and runs with `npm run test:unit`
(Node 22.18+).

Screenshots, the app's log and the sandbox live in `octoshell-test-run` under
`%LOCALAPPDATA%` or `~/Library/Caches`. Set `OCTO_RUN_DIR` to move them.
