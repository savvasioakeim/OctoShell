# Changelog

What changed in each release. The app reads this file and shows it in
Settings, under System, next to the update button.

Format: one `## version (date)` heading per release, then one line per change,
each starting with `- `. Write what a person would notice, not what the commit
did. An `Unreleased` heading holds the changes that are in the code but not yet
in a release; it becomes the next version's heading when that release is cut.

## 0.8.0 (2027-01-02)

- Agents can film a promo: ask one for a video to show to others. The page fills the picture without
  the browser around it, each step takes about two seconds, and the picture moves closer to
  where it clicks, and back when what came of it is elsewhere.
- What is laid over a promo can be changed after it is filmed: how close the picture goes at each
  step, a highlight, and a few words, with the picture standing still while they are read. The agent
  proposes them, you change them in the Media workspace, and what you set stays. What was filmed
  is kept next to the finished video.
- You choose how the texts and highlights of promos look: font, size, colours, resolution, and where
  the text is, also by dragging it in the picture. Settings, Media is for new promos,
  and each promo has its own under its pencil. Agents change it only when you ask.
- A right click on a video in the Media workspace shows its file in your file manager, copies
  it to paste in a chat, renames it or edits it. Edit cuts the beginning and the end of any video,
  and keeps its sound and what was filmed.
  The videos are grouped by day.
- "Try it in a browser" in the QA window has an agent click through the steps that no command could
  check. It is another agent than the one that wrote the code, and it can't change anything. Next to
  each step you see whether it passed, failed or is for you to judge. A pass counts only when
  OctoShell finds the proof on the page itself. With OBS open there is a video, and each step leads
  to its moment in it. Decline, and the agent gets what failed and where to see it. You still
  approve yourself.
- Pictures and files you paste or drop into a chat, and the ones agents take, no longer pile up in
  the temporary folder. Copies older than 30 days are deleted when the app starts.
- The Media workspace is open. It records a window, a web page or the scene you have in OBS
  Studio, shows what is recorded while it goes on, and keeps the videos in a list. Click one and it
  plays in large. OBS has to be installed, with its WebSocket server switched on: the page says how.
- The workspace that was announced as Media is now called Local AI. It is still to come.
- Agents can record what they make, if you switch it on in that workspace. Ask one to film the
  result, and the video is in the list with its project. They record a window or a page, never
  the whole screen, and never with sound. Switched off, which it is at first, they don't have
  the tools.
- Recordings are sharp: a video has the real size of the window or page. OBS gets a profile of its
  own for OctoShell, so your settings, scenes and streaming there stay as they are. Agents can
  change how that profile records, such as the quality, the encoder or the mouse pointer.
- Agents can look at a recording frame by frame. They are told when the picture changed, down to
  a flicker of one frame, and get pictures of those moments with their times. That is for tests
  and bugs where a screenshot is not enough.
- A tab next to the logo leads to the videos from any workspace. While something is recorded it
  is red, says for how long and can stop it. OBS gets back the scene and the sound it had. A live stream or a virtual camera
  in use keeps its scene: only that scene can be recorded meanwhile.
- Agents can test what they make in a browser of their own, a window of Edge or Chrome without your
  accounts and tabs, one for each project. They move the mouse, click, type and drag as you would, and see what
  changed on the page, its errors and its failed requests. You see the window and can use it too.
  Pages of this computer open freely, and for any other site you are asked first. It is off until you
  turn it on in the Media workspace.
- For an app that asks who you are, keep sign-ins for tests in the Media workspace, such as Admin
  and Customer. You sign in once in the agents' browser, with a password or a code from your email,
  and they find it signed in. When it runs out, the agent asks you and waits, and nothing is
  recorded while you sign in.
- When an agent records its browser, what it did is kept with the video. Click a step to go to
  that moment. The time in which the agent only thinks is left out.
- The bar with the logo goes across the whole window in the coding workspace too, and stays in its
  place when you change workspace.
- The window opens in the size and place you left it, and so do the columns. It always opened small
  before, which made them narrower.

## 0.7.0 (2026-12-28)

- OctoShell has a main hub, with a card for each workspace. What there was until now is the
  coding workspace. The logo over the middle column goes to the hub, and the agents go on
  working meanwhile. OctoShell opens where you closed it.
- In the hub an octopus holds the cards of the workspaces: Coding, and three that are coming.
  A card says how many agents work, are done or failed. The octopus tightens its hold while an
  agent works or the mouse is on the card, and the suckers change colour: blue for working,
  amber when an agent waits for you, red after an error. It stays still if Windows is set to
  show no animations. What is done or failed counts until you open its project.
- The same numbers are on a small tab next to the logo, over the middle column, with a line
  that joins it to the logo while an agent works, waits for you or failed.
- Settings has fewer entries down the side and categories across the top: what is for the
  whole app first, then what is for the coding workspace.
- A project whose agent waits for your answer is amber in the list of projects and in the
  orchestrator's agents. It was blue, as if the agent worked.
- The list of projects says done after an answer in words, and error when the agent stopped
  early. It said idle for both. A turn that you stopped is no longer an error.

## 0.6.0 (2026-12-28)

- Fewer buttons above the agent's input. The agent and its account share a menu, and so do
  the model and its effort. New session, Open in terminal and the tokens are under the three dots.
- The icons are one set of line drawings, in the colours of your theme. They were emoji,
  which look different on Windows and on a Mac.
- Titles, the big buttons and the buttons beside the input follow the theme you chose.
  They stayed violet in all of them. The default theme looks as it did.
- Menus, settings and replies are set in Inter, which is easier to read. Terminals and code
  stay in JetBrains Mono. Settings, Appearance has a font for menus, one for messages and one
  for terminals and code.
- In a narrow column the buttons of the agent and of the orchestrator stay in order,
  with icons where the words do not fit.
- The bar above the conversation is gone while there are no steps to show, and statuses that
  no agent has are no longer listed.
- The project list has a search. It also finds projects that are closed or in another chat.
- New worktree moved into the projects window, and to the right-click menu of a project.
- The colour of a group can be changed in the projects window: click its dot.
- An agent's commit no longer fails now and then because OctoShell was reading the state of the
  same folder at that moment.
- A new installation goes on after the check of the tools with three small steps: whether
  Claude Code and Codex are logged in, a folder, and a first task from a few examples.
  Settings, System shows them again.
- When the orchestrator's agent is not logged in, its answer says how to log in.

## 0.5.0 (2026-12-27)

- The main changes come first, then the full list.
- The orchestrator uses much less of your Claude plan. It goes on with the
  same conversation, where it used to send the whole chat again with each message.
- A message to an agent that is at work now waits for its turn to end.
  Ctrl+Enter interrupts, as Enter used to. Settings can swap the two.
- Closing a project keeps its history, and after a restart OctoShell opens
  where you left it.
- Each orchestrator chat has its own projects, and you can write in one chat
  while another still answers.
- The orchestrator can choose the model of each task, go on with another
  account when one is at its limit, run the tests when a task ends, and try several
  pull requests together. You turn the first three on in Settings.
- Codex has accounts of its own, takes messages while it works, and can do a
  single task in a project of Claude.
- Slash commands work for Claude, and replies show tables, pictures,
  diagrams and HTML pages.
- The shell suggests the rest of a command as you type.
- The full list:
- Codex can have several accounts. Settings, Profiles & AI, lists them, with a
  button to sign in to each. A project that runs Codex offers only those, and the
  row above the input shows how much of the Codex plan is left. When an account is
  at its limit, tasks from the orchestrator can go on with another one, as they do
  for Claude.
- The orchestrator can give a single task to Codex in a project whose agent is
  Claude, and you can pick a Codex model on the card. The project then goes back to
  Claude and the conversation it had. It is off by default.
- The Codex model list has the newer models.
- A Codex agent that reaches its limit keeps its conversation, and goes on with it
  when the limit resets. Changing its account takes effect at once.
- The steps of a QA have checkboxes, and they are kept in the QA history.
- "Check what you can" in the QA window has Claude write a command for each step
  that one can prove. You read the commands, and OctoShell runs them, ticks the
  steps that passed and shows what each one printed. Approving stays with you.
  Settings can have each new QA checked by itself, which is off by default.
- The orchestrator's panel starts half as wide again. If you had dragged it to a
  width of your own, it stays as it was. The box you write to it in is half as tall
  again, and grows further before it scrolls.
- A command that fails in PowerShell now shows as failed, with its exit code. It
  used to come up green whatever happened, so a broken build looked like a clean
  one to you and to the orchestrator.
- A message you send while an agent is working now waits for its turn to end,
  instead of cutting it short. You can queue several, and edit, drop or send any
  of them now. Ctrl+Enter interrupts as Enter used to, and Settings, Workspace
  and Git, swaps the two. If the turn fails or you stop it, the queue waits.
- Up and Down in the input remember what you sent after a restart, for each
  project, and Down gives back the text you had not sent yet. Inside a message of
  several lines they move the caret. A message that looks like it holds a
  password or a key is not written to disk.
- Paste a screenshot straight into the input, for an agent or the orchestrator.
- A task the orchestrator sends to a project no longer erases what you were
  typing there.
- With a Claude subscription, the row above the input shows how much of your plan
  is left, for whichever of the 5-hour and weekly limits is closer. Click it for
  both and when they reset. It used to show only the time to the next reset.
- The context reading warns at 250k, 400k and 600k tokens, because every step
  reads the whole conversation again. Settings, Workspace and Git, turns that
  off. Click the reading for the details and a Compact now button.
- Settings, Workspace & Git, can compact a long Claude conversation that you left,
  just before Claude would have to read all of it again. It is off by default,
  because the agent goes on from a summary and loses details.
- `/compact` works for a Claude agent. It reached the agent as plain text before,
  which answered that it could not run it. After a compaction, the next message
  brings your global rules along again.
- Escape, or a click elsewhere, closes the menus above the input.
- A line under each agent turn says when it finished, stopped or failed, how long
  it took and how many tools it used.
- Slash commands work for a Claude agent, your own commands and skills included.
  `/context`, `/usage` and `/recap` answer in a card and add nothing to the
  conversation. `/model opus` sets the model menu, and `/clear` starts a new
  session.
- A command typed while a terminal was still starting looked finished while it
  ran, so it had no Kill button. The box of a running command is
  also as tall as its output now, and a program in it no longer loses the
  keyboard you gave it.
- "Open in terminal", in the row above the input, carries on a Claude agent's
  conversation in Claude's own screen, for what needs it, such as its menus. Quit
  it there and the agent goes on from the same point. Messages you send the agent
  meanwhile wait.
- Smart Commit, Smart PR and Run tests are back, when you right-click a project.
  Smart Commit now takes only the files that project's agent wrote, leaves yours
  out, and never pushes. The command waits in the input for you to read.
- Smart PR says what went wrong when a push or `gh` fails, and does not push to
  the main branch.
- Right-clicking a project offers to open its branch's pull request again. It had
  stopped finding any.
- Rows that mods add as macros show up again, in the same menu.
- A project can give its Claude agents more folders than its own, such as the API
  next door or a folder of shared skills. Right-click it, Project scripts. Its
  worktrees get them too.
- Settings, Workspace and Git, says when an agent plans its steps: for every
  message as now, only for bigger tasks, or never. Without a plan a quick question
  answers sooner and uses less of your plan.
- Choose which MCP servers a project's Claude agents load, in Settings, Project
  Scripts, or turn one off from the MCP reading above the input. Every message
  waits for them to start, so fewer means a sooner answer.
- After a restart OctoShell opens the project you were in, on Shell or Agent as you
  left it, with the text you had not sent. Messages that waited in the queue come
  back too, and wait until you send them. Text that looks like it holds a password
  or a key is not written to disk.
- Replies show tables, lists, checklists and links as such, where you used to see
  their raw signs. A link opens in your browser, and a block of code has a Copy
  button.
- Settings has a Hooks page: see the commands Claude Code runs by itself for each
  account, turn one off without losing it, and add, edit or remove them. It keeps
  a copy of the file before each change.
- Come back to OctoShell after 15 minutes or more in other windows and a card says
  what each agent finished, what failed and what waits for you. It uses none of
  your plan. Settings, Notifications, turns it off.
- When a Claude agent works without one of its MCP servers, because it is down or
  signed out, the row above the input says so. Click it to see which, and to
  sign in.
- Type `/` to a Claude agent for the list of commands, and go on typing to narrow
  it down. Your own commands and skills are in it after the first message.
- `/login` signs in to the account the agent uses. `claude auth login` in the
  terminal could sign in to another one, and the agent went on saying that its
  login had expired.
- Pictures show in replies: a picture file a reply points at, and what a tool of a
  Claude agent returned, such as a screenshot. Click one to enlarge it. A picture on
  the web stays a link, so nothing is fetched without you. Tool pictures are kept
  for two weeks.
- A Mermaid block in a reply is drawn as a diagram, in the colours of your theme.
- An enlarged picture or diagram zooms with the wheel, the buttons or + and -, and
  moves with a drag or the arrow keys. 0 fits it to the window again.
- Closing a project keeps its history. It used to delete it without asking. A
  closed project waits under Closed, below the list of projects. Open it from there,
  or by its folder, and it goes on where it was. To delete its history, right-click
  it and choose Remove from OctoShell, which asks first.
- OctoShell opens faster with many projects. They all appear at once, with their
  history, and their terminals start behind them, the one in front first. With 20
  projects on our test machine the wait went from 13 seconds to 4.
- On Windows, the first commands after opening a project no longer show rows of
  empty lines in the middle of their output, as `git status` did.
- Before a worktree is deleted, OctoShell shows what would be lost: files that are
  not committed, and commits on no branch. With such work in it the folder stays
  unless you tick the box. Its branch always stays. If a program still has the
  folder open, nothing is deleted and it says so.
- Auto-clean leaves a worktree alone while it has work that is not committed, or
  commits that are neither pushed nor in its pull request. It used to delete those
  too.
- OctoShell does less in the background when many projects are open.
- With a Claude account, the orchestrator goes on with the same conversation instead
  of sending the whole chat and every project again with each message. It sends
  what is new, so a long chat uses much less of your plan. After about an hour
  without a message it starts over, with your chat so far.
- Slash commands work in the orchestrator too, with a Claude account: type / for the
  list. /context, /usage and /recap answer in a card and stay out of the chat,
  /compact shortens the conversation, /clear opens a new chat, and /model and
  /login are for the account and model the orchestrator uses.
- Above the orchestrator's input you see its model, its account, how full the
  conversation is and how much of your plan is left. Click the model or the account
  to change it without opening Settings.
- If you open another orchestrator chat while an answer is on its way, the answer
  goes to the chat that asked. It used to replace the messages of the open one.
- Each orchestrator chat has its own projects. The project list shows those of
  the open chat, and the orchestrator knows only about them. The chats you
  already have keep every project that is open now. For a new one you pick them in
  a window: whole groups with one click, or one by one with a search. Closed
  projects are there too and open when you pick them. The same window, from the
  button above the project list or from New project, changes them later, adds new
  folders and arranges your groups.
- Changing chat closes nothing: terminals and agents go on, and a project can be
  in several chats. The list of chats says which have agents at work. What an
  agent finishes while another chat is open, its own chat takes up when you go
  back to it.
- You can write in one chat while the orchestrator still answers in another.
- With Auto on, opening an old chat no longer runs what it had proposed back then.
- Closing a project and opening it again no longer starts its terminal twice, which
  could lose a command typed right away.
- OctoShell can run a project's tests when a task from the orchestrator ends, and
  the task counts as done only when they pass. If they fail, the orchestrator gets
  the end of what they printed. It is off until you turn it on in Settings, under
  Checks when a task ends.
- The review agent runs only when a task made a new commit, reads what it has not
  read yet, and does not start when the tests failed. The orchestrator goes on once
  the tests and the review have both ended, with one message where it used two.
- Run tests in a project's menu uses the test command you set for that project.
- The orchestrator can choose the model and effort of each task: a cheaper model for
  simple work, a stronger one for hard work. The card shows the choice and why, and
  you can change it before you confirm. It counts for that task only. It is off
  until you turn it on in Settings, under Model and account for each task.
- With that on, a task whose Claude account reaches its limit goes on with another
  of your profiles, if you have allowed one there. When all are at their limit, the
  tasks wait and go by themselves when one has room again.
- A task from the orchestrator for an agent that is at work waits, and goes by
  itself when the agent has finished and its tests and review have ended. It used
  to fail. If you stop that work or it fails, the task waits for you.
- Settings, Profiles & AI, can limit how many agents work at once. Tasks from the
  orchestrator above the limit wait for their turn. What you send yourself does not.
- Starting a dev server no longer stops whatever else is on its port, such as a
  server of yours in another window or of another worktree. OctoShell says what it
  is, and stops it only if you say so. An older copy from the same folder is still
  replaced. The Ports panel also asks before it stops something OctoShell did not
  start, and both now see servers that listen on IPv6 only.
- When OctoShell opens, it offers to start the dev servers that were running when
  it closed. Settings, System & Database, can start them without asking or leave
  them stopped.
- Settings has a search, Ctrl+F or Cmd+F. It shows the settings that match from
  every tab, and you can change them right there.
- Settings closes with Escape, and Workspace & Git lists the keyboard shortcuts.
- Small secondary text is easier to read, in every theme.
- The shell input suggests the rest of a command as you type: one you ran before in
  the project, or a folder or file. Tab or the right arrow takes it, and Shift+Tab
  shows all the choices. The up arrow goes through the commands that start with what
  you typed. Looking for the choices no longer holds up the window.
- A project whose shell was ended from outside opens a new one. On Windows it kept
  saying that a command was running, in a shell that was gone.
- Send now reaches Codex while it works, without stopping it. And Stop no longer makes
  it, or another agent over ACP, forget the conversation.
- When an agent replies with HTML, you can see it as a page, right in the reply or in
  your browser. It runs no scripts and loads nothing from the web.
- The orchestrator gets an agent's last report whole. It got only the first 1,000
  characters, so it often said that a report had not arrived complete.
- Try several pull requests together before you merge any: right-click a project and
  choose Test PRs together. OctoShell merges the ones you pick into a worktree of
  their own, leaves out and names those that conflict, runs the project's tests on
  the rest and opens QA with what each one asks to be checked. Nothing changes on
  GitHub or in your branches. The orchestrator can propose it too, for pull requests
  that belong together, and with Auto on it does so by itself. When some conflict, or
  fail only together, a button has the orchestrator send the fix to the right agent.
- A new worktree for a branch that is only on GitHub starts from that branch. It used
  to start a new one with the same name.
- Updated the packages with open security advisories. The zip package, which only
  the updater brought in, is gone: our updates are never zip archives.

## 0.4.1 (2026-11-03)

- Dictation in QA notes, and a point-and-capture button beside it: drag a box
  over what is wrong and it lands in the note with the shot attached, instead of
  describing a corner of the screen in words.
- Dictation asks for the language you choose rather than the one Windows is set
  to. An English Windows used to mean English recognition whatever you spoke, so
  a Greek sentence came back as English spelling of Greek sounds. The setting
  sits under Settings, Speech-to-text.
- The progress bar keeps pulsing while an agent waits on its last step. It went
  still at exactly the moment the run looked finished, so a run that was waiting
  for you read as a run that had died.
- The review agent checks what the code does rather than reading the diff: it
  works from the task's acceptance criteria, opens whole functions and their
  callers in risky places, and has to show where a finding bites before it
  reports it.
- Projects no longer come up red after an update or a restart. Closing the app
  ends every shell at once, which the app used to record as a shell that could
  not start, and then showed you that record the next morning. It no longer
  writes the note on a normal quit, and a project you have not worked in since
  opening the app reads as idle rather than as whatever it last did.
- Inline code inside a message is readable on every theme. It used to sit on the
  lightest surface on a dark theme and the darkest on a light one, which left it
  as grey on grey in Paper, Daylight and Sand.

## 0.4.0 (2026-10-12)

- Themes. Six palettes, three dark and three light: OctoShell, Slate and Ember,
  then Paper, Daylight and Sand. Each one sets the window, the code blocks and
  the terminal together.
- Light themes, which the app could not do before: every colour in it was
  written for a dark background, down to a couple of hundred text classes.
- Interface size. One slider scales the whole window, not just the text.
- Column order. The three columns can be put in any order, so the orchestrator
  can sit on the left. Each panel remembers its own width wherever it is.
- The side panels can now be dragged much wider, which is the only way to make
  the agent feed in the middle narrow.
- The font setting now changes the whole interface. It used to reach only the
  terminal and the code blocks. The list also shows only the fonts your machine
  actually has, so choosing one can no longer do nothing.
- Notifications can be limited to agents only, to the orchestrator only, or
  turned off, instead of all or nothing.
- The taskbar icon shows what the orchestrator is doing, so a minimised window
  still tells you when it needs you.
- Opening the orchestrator returns to your last conversation instead of a blank
  one.

## 0.3.1 (2026-10-06)

- Agents ask before running a command. You see what is about to run and allow
  or refuse it.
- Deleting a worktree asks first.
- An agent profile can be applied to the projects that are already open, not
  only to new ones.
- Long agent output keeps its useful end rather than its beginning, so the
  result of a command is what survives the truncation.
- macOS builds are Apple Silicon only. Intel builds could not be produced:
  fastembed pulls in ONNX Runtime, which publishes no binary for Intel Macs.
- Cleared every open npm security advisory.

## 0.3.0 (2026-09-28)

- macOS support. The app builds and runs on Apple Silicon, and the builds are
  signed with the updater key so the in-app updater accepts them.
- Codex runs on the maintained ACP adapter and takes a model and a reasoning
  effort like the others.
- Agents can run dev servers and keep them managed, so a server started for a
  task is stopped with it.
- A QA window of its own, and a task journal agents write to.
- The app opens on an empty workspace instead of a terminal in your home
  folder, and the orchestrator runs in a folder of its own.
- A dev server taking over a busy port no longer freezes the window.
- Child processes are cleaned up on SIGTERM as well as on a normal quit.
- Terminal fixes: every terminal gets its first prompt back, `ls` keeps its
  columns apart, and zsh's trailing marker is gone from command blocks.

## 0.2.0 (2026-09-11)

- In-app updates. The app checks GitHub for a new release, verifies the
  download against a signing key built into it, and installs it.
- The orchestrator can be reached from a phone.
- An agent says which skills it has, and the window says what the machine is
  doing.
- A project's pull request opens from the right-click menu.
- Background work stopped flashing terminal windows across the screen, and the
  pull request state is only polled while you are looking at the app.
