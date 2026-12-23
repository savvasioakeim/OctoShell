# Hand-over: the workflow branch

This branch carries about 265 commits of work on top of `main` 0.4.1, which is fully merged in. The work is unfinished. Some of it is tested, some only partly, and a few parts not at all. This file is for whoever picks it up: what exists, what state it's in, what was planned next, and how to build and test it.

Nothing here has to stay. If a feature doesn't fit OctoShell, drop it. Most features are in their own commits or merges, which makes them easier to revert one at a time.

## Goal

All of this aims at one thing: OctoShell good enough to replace an editor-plus-terminal setup (VS Code with agent CLIs in its terminal) for daily agent work. That sets the bar:

- **Better than the setup it replaces.** Running many agents, projects and worktrees has to be easier here than in editor terminals.
- **Nothing missing.** What the CLIs give natively keeps working: hooks, MCP servers, plugins, skills, full configurability, and picking up where you left off after a restart.
- **Easy to tune.** Settings are few and clear, and each one earns its place.
- **Self-improving.** Agents can change OctoShell's settings with the user's approval, and OctoShell recommends better settings from its own usage log. It only recommends, never changes things silently. The quality of those recommendations matters most.

Judge what to keep, polish or drop against this bar.

## Branches

- `handover/workflow`: everything that's done or nearly done, merged into one line.
- `handover/T15-orchestrator-readability`, `handover/T16-named-tabs`, `handover/T25-worktree-ports`, `handover/T30-settings-registry`, `handover/T35-pr-watch`: unfinished attempts from one unattended run, each a single commit on an October base. They're described below.

## Test status key

- **Tested**: the gates passed, an independent review agreed, and there's a scripted run in the test build.
- **Partly**: the gates passed and it was used by hand, but some path was never verified.
- **Untested**: no verification on record.

## What shipped

### Agent tabs and input

- **Tested.** Paste screenshots into the input. Queue messages while a turn runs. A footer after each turn. Up and Down walk prompt history (`InputBar.tsx`, `agentQueue.ts`).
- **Tested.** A status row under each tab with model, effort, context, plan limits, branch and machine load (`StatusRow.tsx`, `status_row.rs`). Context warnings appear at 250k, 400k and 600k tokens.
- **Tested.** Slash commands go to the CLI as typed. `/context`, `/usage`, `/model` and `/recap` render as cards.
- **Tested.** Recaps (`recaps.ts`). An idle `/compact` before the prompt cache expires (`idle_compact.rs`). A context strategy setting (`contextStrategy.ts`). Markdown through react-markdown.
- **Tested.** An MCP failure and login chip (`McpChip.tsx`, `agent_mcp.rs`). Open in terminal. A setting for progress steps. Codex steering mid-turn. Smart PR and Smart Commit (`smartCommit.ts`).
- **Partly.** MCP servers per tab (`mcpPick.ts`). Extra folders per project, passed as `--add-dir` (`addDirs`).
- **Partly.** Local Whisper dictation (`whisper.rs`, `WhisperPanel.tsx`). PR #37 was closed unmerged. The plan was to remove this if web dictation proves good enough. Web dictation and the denied-microphone path are unverified.

### Orchestrator

- **Partly.** Smart dispatch picks the provider, account, model and effort (`dispatchChoice.ts`). Account ranking knows when each limit resets (`accountRank.ts`), and a turn moves to another account at a limit (`ShellController.ts`). Every limit path was tested against the real controller, which found and fixed four bugs. Off by default.
- **Tested.** A token diet for the orchestrator: smaller digests, pings only on change, a pause at limits, a hand-off at 250k. The savings were never measured, and a first measurement found none that could be credited to OctoShell. Treat it as unproven.
- **Tested.** A live queue with Send now. A waiting flag. Review runs only on a new commit. A done gate and Auto-QA (`autoQa.ts`).
- **Tested.** Sessions per chat (`OrchestratorSession.ts`, `sessionRegistry.ts`, `liveWatch.ts`), split out of `AiSidebar` with tests.
- **Untested.** The orchestrator's own status row with model, effort, account and limit (`OrchestratorRunRow.tsx`).

### Projects

- **Tested.** Every chat has its own projects and tabs. Closing a project keeps its history, and reopening it resumes (`closedProjects.ts`). There's a list of closed projects and a Remove from OctoShell action.
- **Tested.** Tabs build lazily. History saves on quit and at the end of each turn (`quit.rs`). Worktrees are deleted only when they're clean and pushed (`worktreeRemoval.ts`).
- Evidence: node tests passed, and the in-app scenarios for tabs, close-keeps and sessions all passed. Launch took 1.6 s and idle memory was 171 to 178 MB on the test machine.
- Gaps: tab switch time is unmeasured, and the PowerShell path of safe delete was only read, never run.

### Rich replies and conveniences

- **Partly.** Images from tools and markdown are stored by content hash (`images.rs`). Mermaid loads on first use. HTML fences render sandboxed (`HtmlFence.tsx`), with Open in browser.
- **Partly.** Drafts everywhere (`drafts.ts`). A secret filter for history and drafts. Reopen where you left off (`place.ts`, `feedSpot.ts`). Restart dev servers on launch (`RestartServers.tsx`). On-launch settings.
- These passed the gates and review, then got a combined manual test. No scripted in-app run exists for them.

### QA, servers and worktrees

- **Tested.** Manual testing merges ready PRs into a `<base>-testing` worktree (`manualTesting.ts`). Auto-clean defaults. Strict MCP config per project.
- **Tested.** OctoShell refuses a port a sibling worktree already uses, never kills a server it didn't start, and asks before the Ports pane kills a process.
- **Untested.** A cap on parallel agents and a memory-pressure guard (`machineGuard.ts`).

### Settings and UI

- **Tested.** A Hooks and settings tab (`HooksSettingsTab.tsx`, `profileConfig.ts`, `profile_settings.rs`) lists a profile's Claude or Codex hooks, edits them and the settings file, shows a diff, and keeps a timestamped backup. Turning off a guard hook (any PreToolUse or PermissionRequest) asks for a typed word.
- **Partly.** Sixteen rounds of UI changes:
  - a title bar with back and forward, and an input status line
  - Escape and focus handling everywhere
  - WCAG AA contrast in all themes, a Lucide icon set (`icons.tsx`), and rails for narrow windows
  - Settings regrouped with search, plus Shortcuts and Memory pages (`MemorySection.tsx`)
  - panel layout phase 1 (`panelLayout.ts`, `Rails.tsx`)
- Each UI round was checked in the app. Panel layout still needs real use.
- **Tested.** Notifications merged, with a "While you were away" card.

### Tooling

- **Tested.** A test bridge for driving a test build from scripts (`testbridge.rs`, `testBridge.ts`, `scripts/test-bridge/README.md`).
- **Tested.** Data paths per bundle id, so a test build never touches the real app's data.
- **Tested.** A perf harness (`scripts/perf`).
- **Tested.** `npm run install:local` builds, signs, installs and prunes the target.

## Known bugs and loose ends

- Settings search crashes under the headless mock. The cause is unknown.
- The secret filter's timing tests flake under load, and one pty cargo test is flaky.
- Two idle timers still run: a 60 s git probe and a 20 s worktree scan (`App.tsx`). They break the lightness rule below.
- Skills are listed twice when the project folder is the home folder.
- "Not logged in" doesn't show as an error.
- Codex MCP behaviour and ACP usage updates are unchecked.
- Nothing has run on Windows.
- Generality gaps:
  - New worktree is offered in folders that aren't git repos.
  - The remote name `origin` is hardcoded.
  - The review prompt carries a risk list written for OctoShell itself.
  - Some prompts assume a `dev` branch.
  - Onboarding copy says "ready for deployment" whatever the project is.
- Machine pressure: the status row and the test scripts can read an external pressure script. They do so only when `OCTOSHELL_PRESSURE_SCRIPT` names one, and the script must answer `--json`. Without it the UI uses its own System numbers. It may be simpler to drop the script and keep only the built-in numbers.

## Unfinished branches

| Branch | What it attempts | Where it stopped |
|---|---|---|
| `handover/T15-orchestrator-readability` | Orchestrator replies in four fixed sections with the actions card last, colours for project and branch names, PR numbers and task ids, folded runs of no-action pings, and pinned "waiting on you" questions | Overflows the narrow pane. Rebuild it on today's column. `chatShape.ts` is reusable. |
| `handover/T16-named-tabs` | Named tabs and a past-sessions list (`sessions.rs`, `pastSessions.ts`) | Three review findings open. The Chats and Closed lists now cover part of it. |
| `handover/T25-worktree-ports` | Each sibling worktree gets its own dev-server ports | Edge cases with pinned ports and the `script-shell` override. Needs a design call. The main branch only refuses a busy port. |
| `handover/T30-settings-registry` | A declared registry of every setting with a risk level (`registry.ts`) | Five review findings open. Search and grouping already landed another way. The declared list is still missing, and the MCP config tools (T31) depend on it. |
| `handover/T35-pr-watch` | Watch PRs and react to status changes (`prWatch.ts`) | Misses status reruns, and polls go stale. Its polling cost has to be named before it can land. |

## What was planned next, in order

1. **Make it work in any folder.** Features appear by detection: git brings worktrees, GitHub brings PRs, a dev command brings servers. Also a second round of limit handling, and review instructions editable globally and per project with the verdict block locked. This keeps it useful for most people and keeps project specifics out of defaults.
2. **Token A/B tests** on a fixed task set. Nothing has been measured yet. Every token-saving change should show it saves tokens without hurting results.
3. **The settings list** (a smaller T30), the MCP config tools (T31), and a proposal for which settings to remove. This feeds onboarding, help and configuration done by agents.
4. **Ports for worktrees** (T25), plus a mode where QA shares one testing server. They touch the same code.
5. **Panel layout phases 2 and 3**, and a design round for onboarding.
6. **An orchestrator wave**, designed once because these share dispatch and the prompt:
   - roles on dispatch
   - the orchestrator running Strategy, with limits on rounds, tokens and each account's share
   - review rounds
   - a priority list
   - editable guidelines
   - a board and a log
   - T15
7. **Second slot:** PR watch (T35), named tabs (T16), and a fresh session that starts from a hand-off (T17).
8. **Last:** pop-out windows, messages between agents (T18 and T19), the idle-timer clean-up, and using OctoShell to build OctoShell for a while (T33).

Open design questions:

- What context each agent should see.
- A worktree policy.
- Levels for hooks: block, approve or warn.
- An MCP page with an add flow.
- Recommendations from the app's own history ("self-improving", recommend only).
- Locking down Tauri commands.
- Whether Whisper stays.

## Rules the work followed

- **Light first.** OctoShell runs next to heavy agent work, so CPU, memory and disk come first:
  - no timers or polling at idle
  - no writes while typing
  - heavy libraries load on first use
  - off-screen content unmounts
  - stored files are compressed losslessly and deleted with whatever owns them
  - every proposal names its cost
- **Settings before code.** Check whether something is already configurable before changing code.
- **Only settings that make sense.** Keep a setting only if it's the best choice for a real use case. Where it helps, show its token cost against results, labelled as an estimate.
- **New behaviour** comes as a setting with a sensible default and a "Don't ask again". Risky automation is off by default.
- **Works in any folder.** Ask what a change does in a folder with no git, no GitHub, no dev server or no code. Company and project specifics belong in per-project settings, never in defaults or prompts.
- **Extend, don't rewrite.** Keep the existing layout, themes, palette and component shapes. Note the reason when something has to be replaced.
- **UI:**
  - one place per fact, and a readout can be its own control
  - quiet motion of 120 to 200 ms
  - every state designed
  - keyboard and Escape everywhere
  - WCAG AA in every theme
  - a layout that doesn't jump
- **Safety.** Delete a worktree only when it's clean and pushed. Never stop a server OctoShell didn't start.
- **Process.** Every fix gets a repro that fails before the fix and passes after it, then an independent review. Tests run headless and never take focus from the person at the machine.

## Build, test and run

Gates:

```
npx tsc --noEmit -p tsconfig.json
node --test scripts/tests/*.test.mjs
(cd src-tauri && cargo test)
npm run build
```

When the hand-over was prepared, tsc and the build were clean, the node tests passed 776 of 776, and cargo test passed 210 (5 ignored).

- **Install.** Quit OctoShell, then run `npm run install:local`. It builds a debug bundle and signs it with the identity named in `src-tauri/.signing-identity` (gitignored), or with a keychain Apple Development identity. A stable signature lets macOS permissions survive rebuilds. It then copies the app to /Applications and prunes the Rust target.
- **Don't launch OctoShell from a shell inside a Claude Code session.** The agents inherit `CLAUDECODE` and `CLAUDE_CODE_*` and stall. Use the Dock, or a clean `env -i` launch.
- **Test build.** Build one with `npm run tauri build -- --debug --bundles app --config '{"identifier":"com.octoshell.test","productName":"OctoShell Test"}'` and drive it with `scripts/test-bridge/mcp.mjs`. `scripts/test-bridge/README.md` covers the details.
- **Test paths.** The test scripts expect the test app and write evidence under `~/Library/Caches/octoshell-run` (override with `OCTO_RUN_DIR`). They use `~/.claude` and `~/.codex` unless `OCTO_TEST_CLAUDE_DIR` or `OCTO_TEST_CODEX_DIR` say otherwise.
- **In-app scenarios.** `scripts/inapp/{orchestrator,tabs,sessions,close-keeps}.mjs` run against a scripted `claude` stub. They wait for the machine to be idle first, so they never steal input.
- **Perf.** `scripts/perf/{synth,measure,abCheck,budgets}.mjs`. The budgets are a 6 s launch, 350 MB idle memory, 2 % idle CPU and a 300 ms tab switch.
- **Disk.** The Rust target grows by 5 to 13 GB per build. `CARGO_INCREMENTAL=0` keeps it smaller.
