//! A stand-in for the `claude` CLI, so a scenario can run agent turns without an
//! account, a network or a bill. `installStub()` in client.mjs compiles it into
//! the test build's own bin folder, which only a test build puts on its PATH.
//!
//! It answers "stub: <last line of the prompt>". Two marks in that line change
//! how: `[wait 1500]` answers after 1500 ms, `[fail]` ends the turn with an error.
use std::{env, process::exit, thread::sleep, time::Duration};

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

fn main() {
    let args: Vec<String> = env::args().collect();
    let Some(at) = args.iter().position(|a| a == "--print") else {
        println!("0.0.0 (stub)");
        return;
    };
    let prompt = args.get(at + 1).map(String::as_str).unwrap_or("");
    let last = prompt.lines().last().unwrap_or("");
    println!(r#"{{"type":"system","subtype":"init","apiKeySource":"none","session_id":"stub"}}"#);
    if let Some(ms) = last.split("[wait ").nth(1).and_then(|r| r.split(']').next()).and_then(|n| n.parse().ok()) {
        sleep(Duration::from_millis(ms));
    }
    if last.contains("[fail]") {
        eprintln!("stub: told to fail");
        exit(1);
    }
    let text = quoted(&format!("stub: {last}"));
    println!(r#"{{"type":"stream_event","event":{{"type":"content_block_delta","delta":{{"type":"text_delta","text":{text}}}}}}}"#);
    println!(r#"{{"type":"result","subtype":"success","is_error":false}}"#);
}
