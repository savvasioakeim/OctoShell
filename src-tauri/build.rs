fn main() {
    test_bridge_cfg();
    tauri_build::build()
}

/// Sets `cfg(test_bridge)`, which (with `debug_assertions`) compiles in the run's
/// test bridge (src/testbridge.rs). It's on for a build made for another bundle
/// id, which is what the test build is: `tauri build --debug --config
/// '{"identifier":"com.octoshell.test",...}'`, where the Tauri CLI hands the
/// override to cargo as `TAURI_CONFIG`. `--features test-bridge` forces it on,
/// for `cargo test` of the module. A plain build of the real app never has it.
fn test_bridge_cfg() {
    println!("cargo:rustc-check-cfg=cfg(test_bridge)");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let other_id = std::env::var("TAURI_CONFIG")
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|c| c["identifier"].as_str().map(|id| id != "com.octoshell.app"))
        .unwrap_or(false);
    if other_id || std::env::var_os("CARGO_FEATURE_TEST_BRIDGE").is_some() {
        println!("cargo:rustc-cfg=test_bridge");
    }
}
