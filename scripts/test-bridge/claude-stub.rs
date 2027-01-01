//! A stand-in for the `claude` CLI, so a scenario can run agent turns without an
//! account, a network or a bill. `installStub()` in client.mjs compiles it into
//! the test build's own bin folder, which only a test build puts on its PATH.
//!
//! It answers "stub: <last line of the prompt>". Two marks in that line change
//! how: `[wait 1500]` answers after 1500 ms, `[fail]` ends the turn with an error.
//! `[context 260000]` reports that many tokens of a 1M window, `[limits 40 12]`
//! the 5-hour and weekly percent used, and `[rules?]` answers whether the global
//! rules came with the prompt. `[5m]` keeps the conversation for 5 minutes, not an hour. `[tool]` uses a tool before all else. A prompt that is exactly `/compact` compacts,
//! and `/context`, `/usage` and `/recap` report, as in the real CLI, whose events
//! (2.1.357) these copy. `[signed out]` fails as an expired login does, and
//! `[mcp]` has MCP servers that are down or signed out, less those it is told to deny.
//! `[as?]` answers its model, effort and account, and whether it takes over from another.
//! `[folders?]` answers which extra folders it was given.
//! `[server]` asks OctoShell for a dev server, and answers what it was told.
//! `[film]` records a window with OBS and answers all it was told;
//! `[film and forget]` never stops it. `[obs {..}]` asks for these settings of OBS, `[frames {..}]` for these frames, and
//! `[do br_open {..}]` for anything by its name.
//! `[taped {..}]` does this in its browser while it records it.
//! `[thinks]` thinks for a while between two clicks in a recording. `[signs]` asks the user to sign in there, also while it records.
//! `[steps?]` answers when it was told to plan its steps, and `[plan]` makes a plan of one.
//! `[commit a.txt]` writes that file and commits it, after a wait. As the review agent it keeps its prompt in
//! `reviews/` and passes the work, or blocks it when the task has `[block]`.
//! `[edit a.txt]` writes that file with a tool. Without a prompt, as when OctoShell asks for a commit
//! message, it reads its input and answers one line.
//! Asked by the workspace assistant, it keeps the whole prompt in `asked/` next to itself.
//! `[markdown]` writes one of everything a reply can have, a few letters at a time.
//! `[page 4600]` replies with an HTML page that tries to reach that port in every way.
//! `[pictures]` returns a picture from a tool, then replies with pictures and diagrams.
//! Asked for its hooks, as the Hooks tab does, it has one of a plugin.
//! `claude auth login` and `claude mcp login` name the account they are for and wait for Enter,
//! as `claude --resume` does with the session. A report also says whether it was kept out of the session.
use std::{env, io::{BufRead, BufReader, Write}, net::TcpStream, process::exit, thread::sleep, time::{Duration, SystemTime, UNIX_EPOCH}};

const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PICTURES: &str = r#"![from the project](docs/my%20chart.svg)

![not there](docs/none.png)

![elsewhere](https://example.com/a.png)

```mermaid
flowchart LR
  A[Start] --> B[End]
```

```mermaid
flowchart LR
  A[ --> nonsense
```

The end."#;

const PAGE: &str = r#"Here is the page.

```html
<!DOCTYPE html>
<html><head><title>Shop</title>
<link rel="stylesheet" href="http://127.0.0.1:PORT/link.css">
<meta http-equiv="refresh" content="1;url=http://127.0.0.1:PORT/refresh">
<style>@import "http://127.0.0.1:PORT/import.css"; h1 { color: rgb(0, 128, 0) } a { position: fixed; inset: 60px 0 0 0; background: #def }</style>
</head><body><h1>The shop</h1>
<img src="http://127.0.0.1:PORT/img.png" onerror="fetch('http://127.0.0.1:PORT/onerror')">
<iframe src="http://127.0.0.1:PORT/frame"></iframe>
<script src="http://127.0.0.1:PORT/script.js"></script>
<script>fetch("http://127.0.0.1:PORT/fetch"); document.body.textContent = "SCRIPTS RUN"</script>
<a href="http://127.0.0.1:PORT/click">a link over all of it</a>
</body></html>
```

The end."#;

const MARKDOWN: &str = r#"## What changed

The **`slash` menu** is done, see [the docs](https://example.com/?a=1&b=2) or [the code](src/App.tsx:12).
It takes ~5 ms, about ~7 on C:\.claude\_x.

- first
  - inside it
- second

3. third
4. fourth

- [x] built
- [ ] shipped

| File | Lines |
|---|---:|
| `slash.ts` | 120 |
| a \| b | 7 |

> quoted **words**
> on \\srv\.share\(x) \*here\*

```ts
const answer = 42;
```

<b>raw</b> ![a picture](https://example.com/p.png)

<div>
  block
</div>

The end."#;

fn mark<'a>(s: &'a str, name: &str) -> Option<&'a str> {
    s.split(&format!("[{name} ")).nth(1)?.split(']').next()
}

fn quoted(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' | '\\' => { out.push('\\'); out.push(c) }
            c if (c as u32) < 32 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out + "\""
}

/// Ask OctoShell as the octo_services tools do, with what it gave us.
fn octo(args: &[String], op: &str, ask: &str) -> String {
    let config = args.windows(2).find(|w| w[0] == "--mcp-config").map_or("", |w| w[1].as_str());
    let given = |key: &str| config.split(&format!(r#""{key}":""#)).nth(1).and_then(|r| r.split('"').next()).unwrap().to_string();
    let mut to = TcpStream::connect(format!("127.0.0.1:{}", given("OCTO_PORT"))).unwrap();
    writeln!(to, r#"{{"token":"{}","session":"{}","op":"{op}","args":{ask}}}"#, given("OCTO_TOKEN"), given("OCTO_SESSION")).unwrap();
    let mut told = String::new();
    BufReader::new(to).read_line(&mut told).unwrap();
    told.trim().to_string()
}

fn main() {
    let args: Vec<String> = env::args().collect();
    // Logged in, for the first steps, while a file here says so.
    let signed_in = env::current_exe().unwrap().with_file_name("signed-in");
    if args[1..].starts_with(&["auth".into(), "status".into()]) {
        println!(r#"{{"loggedIn": {}}}"#, signed_in.exists());
        return;
    }
    let login = match args[1..].iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["auth", "login"] => Some("login"),
        ["mcp", "login", name] => Some(name),
        ["--resume", session] => Some(session),
        _ => None,
    };
    if let Some(what) = login {
        print!("stub: {what} for [{}], press Enter > ", env::var("CLAUDE_CONFIG_DIR").unwrap_or_default());
        std::io::stdout().flush().unwrap();
        std::io::stdin().read_line(&mut String::new()).unwrap();
        println!("Login successful.");
        return;
    }
    if args.iter().any(|a| a == "-p") && args.iter().any(|a| a == "stream-json") {
        // The Hooks tab, which reads the account's own hooks from its file.
        let _ = std::io::stdin().read_line(&mut String::new());
        println!(r#"{{"type":"control_response","response":{{"subtype":"success","response":{{"hooks":[{{"event":"Stop","matcher":"","source":"userSettings","sourceLabel":"x","commandText":"from settings"}},{{"event":"Stop","matcher":"","source":"pluginHook","sourceLabel":"Plugin","pluginName":"chime","commandText":"play chime"}}],"eventCatalog":[{{"name":"PreToolUse","summary":"Before tool execution","supportsMatcher":true}},{{"name":"Stop","summary":"Right before Claude concludes its response","supportsMatcher":false}}]}}}}}}"#);
        return;
    }
    let Some(at) = args.iter().position(|a| a == "--print") else {
        println!("0.0.0 (stub)");
        return;
    };
    let prompt = args.get(at + 1).map(String::as_str).unwrap_or("");
    if prompt.is_empty() || prompt.starts_with("--") {
        let asked = std::io::read_to_string(std::io::stdin()).unwrap_or_default();
        // The checks of a QA: keep how it was asked, and answer with checks.txt.
        if asked.contains("```octo-checks") {
            let dir = env::current_exe().unwrap().parent().unwrap().to_path_buf();
            let url = asked.split("Its dev server runs at ").nth(1).and_then(|t| t.split(".\n").next()).unwrap_or("nowhere");
            std::fs::write(dir.join("checks-asked.txt"), format!("{}\n{asked}", args.join(" "))).unwrap();
            let reply = quoted(&std::fs::read_to_string(dir.join("checks.txt")).unwrap().replace("@URL@", url));
            println!(r#"{{"type":"result","is_error":false,"result":{reply},"session_id":"c"}}"#);
            return;
        }
        // The workspace assistant: keep what it was sent, and answer with a reply as
        // long as `[reply N]` asks for. A file named `lost` in there loses the
        // conversations, as when the CLI has cleaned them up.
        if asked.contains("\n# Open projects\n") || asked.contains("\n# Workspace update\n") || asked.starts_with('/') {
            let dir = env::current_exe().unwrap().with_file_name("asked");
            std::fs::create_dir_all(&dir).unwrap();
            let resumed = args.windows(2).find(|w| w[0] == "--resume").map(|w| w[1].clone());
            if let (Some(id), true) = (&resumed, dir.join("lost").exists()) {
                eprintln!("No conversation found with session ID: {id}");
                exit(1);
            }
            let n = std::fs::read_dir(&dir).unwrap().filter(|f| f.as_ref().unwrap().path().extension().is_some()).count();
            let how = if resumed.is_some() { "on" } else { "new" };
            let id = resumed.unwrap_or(format!("s{n}"));
            std::fs::write(dir.join(format!("{n:03}.{how}.{id}.txt")), &asked).unwrap();
            let last = asked.lines().last().unwrap_or("");
            if let Some(ms) = mark(last, "wait").and_then(|n| n.parse().ok()) {
                sleep(Duration::from_millis(ms));
            }
            if last.contains("[signed out]") {
                println!(r#"{{"type":"result","is_error":true,"api_error":"no_credential","result":"Not logged in · Please run /login"}}"#);
                exit(1);
            }
            if last.contains("[fail]") {
                println!(r#"{{"type":"result","is_error":true,"result":"stub: told to fail"}}"#);
                exit(1);
            }
            let size = mark(last, "reply").and_then(|n| n.parse().ok()).unwrap_or(0);
            println!(r#"{{"type":"system","subtype":"init","slash_commands":["compact","context","color","team:docs"],"terminal_slash_commands":["color"]}}"#);
            if asked.starts_with("/compact") {
                println!(r#"{{"type":"system","subtype":"compact_boundary"}}"#);
            }
            if asked == "/context" {
                println!(r#"{{"type":"assistant","message":{{"model":"<synthetic>","content":[]}},"local_command_run":{{"command":"context"}},"context_usage":{{"total_tokens":61698,"raw_max_tokens":400000,"categories":[]}}}}"#);
            }
            let kept_out = if args.iter().any(|a| a == "--no-session-persistence") { "kept out " } else { "" };
            let reply = quoted(&format!("stub: {n} {kept_out}{}", "The next step is ready. ".chars().cycle().take(size).collect::<String>()));
            if let Some((five, week)) = mark(last, "limits").and_then(|l| l.split_once(' ')) {
                println!(r#"{{"type":"rate_limit_event","rate_limit_info":{{"unifiedWindows":{{"five_hour":{{"utilization":0.{five}}},"seven_day":{{"utilization":0.{week}}}}}}}}}"#);
            }
            // `[task red 3000]`: an answer that sends the project red a task of 3 seconds.
            let reply = match mark(last, "task").and_then(|t| t.split_once(' ')) {
                Some((project, ms)) => quoted(&format!("stub: {n}\n```octo-actions\n[{{\"action\":\"dispatch\",\"project\":\"{project}\",\"prompt\":\"sent [wait {ms}]\"}}]\n```")),
                None => reply,
            };
            // `[send red: fix it (commit a.txt)]`: the same with that text, its marks in round brackets.
            let reply = match mark(last, "send").and_then(|t| t.split_once(": ")) {
                Some((to, text)) => {
                    // `[send red as opus low: …]` proposes that model and effort.
                    let (project, choice) = match to.split_once(" as ").and_then(|(p, c)| Some((p, c.split_once(' ')?))) {
                        Some((p, (model, effort))) => (p, format!(r#","model":"{model}","effort":"{effort}","why":"small change""#)),
                        None => (to, String::new()),
                    };
                    let text = text.replace('(', "[").replace(')', "]");
                    quoted(&format!("stub: {n}\n```octo-actions\n[{{\"action\":\"dispatch\",\"project\":\"{project}\",\"prompt\":\"{text}\"{choice}}}]\n```"))
                }
                None => reply,
            };
            // `[together red: 1 feat/x]`: one that tests those pull requests together.
            let reply = match mark(last, "together").and_then(|t| t.split_once(": ")) {
                Some((project, prs)) => {
                    let prs = prs.split(' ').map(quoted).collect::<Vec<_>>().join(",");
                    quoted(&format!("stub: {n}\n```octo-actions\n[{{\"action\":\"test\",\"project\":\"{project}\",\"prs\":[{prs}]}}]\n```"))
                }
                None => reply,
            };
            // `[qa]`: the features of qa.txt, to look at.
            let reply = if last.contains("[qa]") {
                let items = std::fs::read_to_string(env::current_exe().unwrap().with_file_name("qa.txt")).unwrap();
                quoted(&format!("stub: {n}\n```octo-qa\n{items}\n```"))
            } else { reply };
            let tokens = mark(last, "context").unwrap_or("10");
            println!(r#"{{"type":"result","is_error":false,"result":{reply},"session_id":"{id}","usage":{{"input_tokens":{tokens},"cache_creation":{{"ephemeral_1h_input_tokens":9}}}},"modelUsage":{{"stub":{{"contextWindow":200000}}}}}}"#);
            return;
        }
        println!("```\nfeat: it's \"{}\" ’; exit\n```", if asked.contains("+from the stub") { "read" } else { "blind" });
        return;
    }
    let last = prompt.lines().last().unwrap_or("");
    let denied = args.windows(2).find(|w| w[0] == "--settings").map(|w| w[1].as_str()).unwrap_or("");
    let more: &[_] = if last.contains("[mcp]") { &[("github", "connected", "user"), ("broken", "failed", "user"), ("my docs", "needs-auth", "project"), ("a&calc", "needs-auth", "project")] } else { &[] };
    let mcp = more.iter().chain(&[("claude.ai Gmail", "needs-auth", "claudeai")])
        .filter(|(name, ..)| !denied.contains(&format!(r#"{{"serverName":"{name}"}}"#)))
        .map(|(name, status, source)| format!(r#"{{"name":"{name}","status":"{status}","source":"{source}"}}"#))
        .collect::<Vec<_>>().join(",");
    println!(r#"{{"type":"system","subtype":"init","mcp_servers":[{mcp}],"apiKeySource":"none","session_id":"stub","slash_commands":["ping","compact","context","color","team:docs"],"terminal_slash_commands":["color"]}}"#);
    // Tries a QA in the browser: does each line of tester.txt, and keeps what it was told.
    if prompt.starts_with("You are a TESTER") {
        let dir = env::current_exe().unwrap().parent().unwrap().to_path_buf();
        let mut told = format!("{}\n", args.join(" "));
        // `real <path>`: a look at how the real CLI does it.
        if let Some(real) = std::fs::read_to_string(dir.join("tester.txt")).unwrap().strip_prefix("real ") {
            exit(std::process::Command::new(real.trim()).args(&args[1..]).status().unwrap().code().unwrap_or(1));
        }
        for line in std::fs::read_to_string(dir.join("tester.txt")).unwrap().lines() {
            let (op, ask) = line.split_once(' ').unwrap();
            if op == "wait" { sleep(Duration::from_millis(ask.parse().unwrap())); continue }
            told += &format!("{op}: {}\n", octo(&args, op, ask));
            std::fs::write(dir.join("tester-told.txt"), &told).unwrap();
        }
        println!(r#"{{"type":"result","subtype":"success","is_error":false}}"#);
        return;
    }
    if prompt.starts_with("You are a REVIEW AGENT") {
        let dir = env::current_exe().unwrap().with_file_name("reviews");
        std::fs::create_dir_all(&dir).unwrap();
        let n = std::fs::read_dir(&dir).unwrap().count();
        std::fs::write(dir.join(format!("{n:03}.txt")), prompt).unwrap();
        sleep(Duration::from_millis(1500));
        let verdict = quoted(&format!("```octo-review-verdict\n{{\"blocking\": {}, \"summary\": \"review {n}\"}}\n```", prompt.contains("[block]")));
        println!(r#"{{"type":"stream_event","event":{{"type":"content_block_delta","delta":{{"type":"text_delta","text":{verdict}}}}}}}"#);
        println!(r#"{{"type":"result","subtype":"success","is_error":false}}"#);
        return;
    }
    if prompt == "/compact" {
        println!(r#"{{"type":"system","subtype":"compact_boundary","compact_metadata":{{"trigger":"manual","pre_tokens":260000,"post_tokens":8000}}}}"#);
        println!(r#"{{"type":"result","subtype":"success","is_error":false}}"#);
        return;
    }
    let report = |name: &str, extra: &str| {
        let text = quoted(&format!("stub: {name}, kept out: {}", args.iter().any(|a| a == "--no-session-persistence")));
        println!(r#"{{"type":"assistant","message":{{"model":"<synthetic>","content":[{{"type":"text","text":{text}}}]}},{extra}"local_command_run":{{"command":"{name}","args":""}}}}"#);
        println!(r#"{{"type":"result","subtype":"success","is_error":false,"local_command":"{name}","usage":{{"input_tokens":0,"output_tokens":0}},"modelUsage":{{}}}}"#);
    };
    match prompt {
        "/context" => return report("context", r#""context_usage":{"total_tokens":61698,"raw_max_tokens":400000,"categories":[{"name":"System prompt","tokens":3612,"kind":"used"},{"name":"Messages","tokens":58086,"kind":"used"},{"name":"MCP tools (deferred)","tokens":779009,"kind":"deferred"},{"name":"Autocompact buffer","tokens":33000,"kind":"buffer"},{"name":"Free space","tokens":305302,"kind":"free"}]},"#),
        "/usage" => return report("usage", r#""usage_report":{"rate_limits":{"limits":[{"kind":"session","percent":3,"resets_at":"2099-12-24T01:20:00+00:00"},{"kind":"weekly_all","percent":45,"resets_at":"2099-12-27T08:00:00+00:00"}]}},"#),
        "/recap" => return report("recap", ""),
        _ => {}
    }
    if last.contains("[tool]") {
        println!(r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"t1","name":"Bash","input":{{"command":"ls"}}}}]}}}}"#);
        println!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"t1","content":"a.txt"}}]}}}}"#);
    }
    if last.contains("[pictures]") {
        println!(r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"s1","name":"Screenshot","input":{{}}}}]}}}}"#);
        println!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"s1","content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PIXEL}"}}}}]}}]}}}}"#);
    }
    if last.contains("[plan]") {
        println!(r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"p1","name":"TaskCreate","input":{{"subject":"Write the tests"}}}}]}}}}"#);
    }
    if let Some(file) = mark(last, "edit") {
        let path = env::current_dir().unwrap().join(file);
        std::fs::write(&path, "from the stub\n").unwrap();
        println!(r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"e1","name":"Write","input":{{"file_path":{}}}}}]}}}}"#, quoted(&path.to_string_lossy()));
        println!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"e1","content":"ok"}}]}}}}"#);
    }
    if let Some(ms) = mark(last, "wait").and_then(|n| n.parse().ok()) {
        sleep(Duration::from_millis(ms));
    }
    if let Some(file) = mark(last, "commit") {
        std::fs::write(file, prompt).unwrap();
        for args in [&["add", "-A"][..], &["commit", "-qm", file]] {
            let done = std::process::Command::new("git").args(args).output().unwrap();
            assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
        }
    }
    // An account is at its limit while the file `full` in its folder holds a time to come.
    let account = env::var("CLAUDE_CONFIG_DIR").unwrap_or_default();
    let full = std::fs::read_to_string(std::path::Path::new(&account).join("full")).ok().and_then(|t| t.trim().parse::<u64>().ok());
    if let Some(until) = full.filter(|t| !account.is_empty() && *t > SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()) {
        println!(r#"{{"type":"rate_limit_event","rate_limit_info":{{"status":"rejected","rateLimitType":"five_hour","resetsAt":{until},"unifiedWindows":{{"five_hour":{{"utilization":1,"resetsAt":{until}}}}}}}}}"#);
        println!(r#"{{"type":"assistant","message":{{"model":"<synthetic>","content":[{{"type":"text","text":"You've hit your session limit"}}]}},"error":"rate_limit"}}"#);
        exit(1);
    }
    if last.contains("[signed out]") {
        println!(r#"{{"type":"assistant","message":{{"model":"<synthetic>","content":[{{"type":"text","text":"Failed to authenticate"}}]}},"error":"authentication_failed"}}"#);
        exit(1);
    }
    if last.contains("[fail]") {
        eprintln!("stub: told to fail");
        exit(1);
    }
    let context = mark(last, "context");
    if let Some(n) = context {
        println!(r#"{{"type":"stream_event","event":{{"type":"message_start","message":{{"usage":{{"input_tokens":{n}}}}}}}}}"#);
    }
    if let Some((five, week)) = mark(last, "limits").and_then(|l| l.split_once(' ')) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        let window = |pct: &str, resets: u64| format!(r#"{{"utilization":{},"resetsAt":{resets},"status":"allowed"}}"#, pct.parse::<f64>().unwrap() / 100.0);
        println!(
            r#"{{"type":"rate_limit_event","rate_limit_info":{{"status":"allowed","unifiedWindows":{{"five_hour":{},"seven_day":{}}}}}}}"#,
            window(five, now + 7200),
            window(week, now + 300_000)
        );
    }
    let text = quoted(&if last.contains("[rules?]") {
        format!("stub: rules {}", if prompt.contains("<<GLOBAL RULES") { "given" } else { "not given" })
    } else if last.contains("[steps?]") {
        format!("stub: steps {}", if prompt.contains("EVERY task") { "always" } else if prompt.contains("TASK STEPS") { "bigger" } else { "off" })
    } else if last.contains("[as?]") {
        let given = |flag: &str| args.windows(2).find(|w| w[0] == flag).map_or("none", |w| w[1].as_str());
        let account = account.rsplit(['/', '\\']).next().unwrap();
        let taking_over = if prompt.contains("You take over from an agent") { ", takes over" } else if prompt.contains("Codex, another agent, has worked") { ", hears of Codex" } else { "" };
        format!("stub: {last} model {}, effort {}, account {account}{taking_over}", given("--model"), given("--effort"))
    } else if last.contains("[server]") {
        format!("stub: told {}", octo(&args, "start", "{}"))
    } else if last.contains("[film") {
        let has = args.iter().any(|a| a.contains("services-recording"));
        let windows = octo(&args, "rec_windows", "{}");
        let started = octo(&args, "rec_start", r#"{"title":"The new menu","window":"My game:Class:game.exe"}"#);
        sleep(Duration::from_millis(3000));
        let ended = if last.contains("[film and forget]") { String::new() } else { octo(&args, "rec_stop", "{}") };
        format!("stub: tools {has}, windows {windows}, started {started}, ended {ended}")
    } else if last.contains("[thinks]") {
        let step = r#"{"steps":[{"do":"click","text":"Save"}]}"#;
        octo(&args, "rec_start", r#"{"title":"Thinking","browser":true}"#);
        octo(&args, "br_act", step);
        sleep(Duration::from_millis(7000));
        octo(&args, "br_act", step);
        sleep(Duration::from_millis(3000));
        octo(&args, "rec_stop", "{}");
        format!("stub: thinks {}", octo(&args, "rec_frames", "{}"))
    } else if last.contains("[signs]") {
        octo(&args, "rec_start", r#"{"title":"With a sign-in","browser":true}"#);
        let signed = octo(&args, "br_sign_in", r#"{"why":"To test the orders"}"#);
        octo(&args, "rec_stop", "{}");
        format!("stub: signs {signed}")
    } else if let Some(at) = last.find("[taped ").or(last.find("[promo ")) {
        let promo = last.contains("[promo ");
        let started = octo(&args, "rec_start", &format!(r#"{{"title":"The browser","browser":true,"promo":{promo}}}"#));
        octo(&args, "br_act", &last[at + 7..last.rfind(']').unwrap()]);
        sleep(Duration::from_millis(500));
        octo(&args, "rec_stop", "{}");
        let frames = octo(&args, "rec_frames", "{}");
        format!("stub: taped {} {started}", &frames[..frames.find("\"size\"").unwrap_or(frames.len())])
    } else if let Some((op, ask)) = last.find("[do ").and_then(|at| last[at + 4..last.rfind(']')?].split_once(' ')) {
        format!("stub: did {}", octo(&args, op, ask))
    } else if let Some((op, ask)) = [("rec_settings", "[obs "), ("rec_frames", "[frames "), ("rec_effects", "[effects ")].iter().find_map(|(op, t)| Some((op, &last[last.find(t)? + t.len()..last.rfind(']')?]))) {
        format!("stub: obs {}", octo(&args, op, ask))
    } else if last.contains("[folders?]") {
        let names = args.windows(2).filter(|w| w[0] == "--add-dir").map(|w| w[1].rsplit(['/', '\\']).next().unwrap());
        format!("stub: folders {}", names.collect::<Vec<_>>().join(" "))
    } else {
        format!("stub: {last}")
    });
    let delta = |text: &str| println!(r#"{{"type":"stream_event","event":{{"type":"content_block_delta","delta":{{"type":"text_delta","text":{text}}}}}}}"#);
    let page = mark(last, "page").map(|port| PAGE.replace("PORT", port));
    if last.contains("[markdown]") || last.contains("[pictures]") || page.is_some() {
        let all = page.as_deref().unwrap_or(if last.contains("[pictures]") { PICTURES } else { MARKDOWN });
        for piece in all.chars().collect::<Vec<_>>().chunks(4) {
            delta(&quoted(&piece.iter().collect::<String>()));
            sleep(Duration::from_millis(4));
        }
    } else {
        delta(&text);
    }
    let window = if context.is_some() { r#","usage":{"input_tokens":1,"output_tokens":1,"cache_creation":{"ephemeral_1h_input_tokens":HOUR}},"modelUsage":{"stub":{"contextWindow":1000000}}"# } else { "" };
    let window = window.replace("HOUR", if last.contains("[5m]") { "0" } else { "9" });
    println!(r#"{{"type":"result","subtype":"success","is_error":false{window}}}"#);
}
