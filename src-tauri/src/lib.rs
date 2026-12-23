mod acp;
mod agent;
mod agent_mcp;
mod ai;
mod approval;
mod badge;
mod banner;
mod capture;
mod completion;
mod docker;
mod embed;
mod idle_compact;
mod images;
mod jobctl;
#[cfg(target_os = "macos")]
mod macos;
mod memory;
mod memory_files;
mod mobile;
mod mods;
mod ollama;
mod platform;
mod profile_settings;
mod previews;
mod push;
mod pty;
mod quit;
mod service;
mod shells;
mod sound;
mod status_row;
mod skills;
mod sysstats;
#[cfg(all(debug_assertions, test_bridge))]
mod testbridge;
mod timezone;
mod tunnel;
mod usage;
mod mic;
mod whisper;

use acp::AcpManager;
use agent::AgentManager;
use ai::AiManager;
use approval::ApprovalBridge;
use docker::{SandboxConfig, SandboxManager};
use pty::{CompletionEngine, PtyManager};
use service::ServiceManager;
use tauri::Manager;
use tauri_plugin_sql::{Migration, MigrationKind};

/// SQLite schema for local block history (one JSON blob per session) — async +
/// no localStorage size cap. Prefs stay in localStorage (small).
fn db_migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "create blocks table",
            sql: "CREATE TABLE IF NOT EXISTS blocks (\
                session_id TEXT PRIMARY KEY, \
                data TEXT NOT NULL, \
                updated_at INTEGER NOT NULL);",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "create chats table",
            sql: "CREATE TABLE IF NOT EXISTS chats (\
                id TEXT PRIMARY KEY, \
                data TEXT NOT NULL, \
                updated_at INTEGER NOT NULL);",
            kind: MigrationKind::Up,
        },
        // Workspace memory: what happened, across sessions. Deliberately separate
        // from `blocks` — that table is the live conversation and is DELETED when a
        // project closes (see deleteBlocksDb), which is exactly the history we need
        // to keep. `memory` holds the durable facts; `memory_chunk` holds the
        // embedded slices we actually match against (small-to-big retrieval).
        Migration {
            version: 2,
            description: "create workspace memory tables",
            sql: "CREATE TABLE IF NOT EXISTS memory (\
                    id TEXT PRIMARY KEY, \
                    kind TEXT NOT NULL, \
                    project TEXT NOT NULL, \
                    branch TEXT, \
                    cwd TEXT, \
                    text TEXT NOT NULL, \
                    meta TEXT, \
                    created_at INTEGER NOT NULL); \
                  CREATE INDEX IF NOT EXISTS memory_created ON memory(created_at DESC); \
                  CREATE INDEX IF NOT EXISTS memory_project ON memory(project); \
                  CREATE TABLE IF NOT EXISTS memory_chunk (\
                    id TEXT PRIMARY KEY, \
                    memory_id TEXT NOT NULL, \
                    ord INTEGER NOT NULL, \
                    text TEXT NOT NULL, \
                    embedding BLOB, \
                    model TEXT, \
                    dim INTEGER); \
                  CREATE INDEX IF NOT EXISTS chunk_memory ON memory_chunk(memory_id); \
                  CREATE INDEX IF NOT EXISTS chunk_pending ON memory_chunk(embedding) \
                    WHERE embedding IS NULL; \
                  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts \
                    USING fts5(text, chunk_id UNINDEXED);",
            kind: MigrationKind::Up,
        },
    ]
}

/// Write a UTF-8 text file at `path`, creating parent dirs as needed. Used by
/// Strategy Mode's "Save Plan → .md export" (the frontend picks the path via the
/// save dialog). Returns the path back on success.
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<String, String> {
    use std::path::Path;
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Where dropped and pasted files land (see [`save_dropped_file`]). Scoped to
/// this build like the other scratch folders (`platform::scoped`).
fn drops_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(platform::scoped("octoshell-drops"))
}

/// Where this build keeps its own files, and its phone port. Each bundle id gets
/// its own (see `platform::scoped`), so the "OctoShell Test" build runs beside
/// the installed app without touching its files. The frontend reads
/// `phonePortDefault` from here; the rest is for the debug-build report below.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePaths {
    identifier: String,
    pid: u32,
    cache_dir: String,
    scratch_dir: String,
    drops_dir: String,
    opencode_dir: String,
    sandbox_label: String,
    phone_port_default: u16,
    /// The port the settings hold, once the frontend has reported it (see
    /// [`set_phone_port`]); `None` before that.
    phone_port: Option<u16>,
}

/// The phone port in effect, as the frontend last reported it. 0 until then.
static PHONE_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

#[tauri::command]
fn runtime_paths(app: tauri::AppHandle) -> RuntimePaths {
    let show = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
    let port = PHONE_PORT.load(std::sync::atomic::Ordering::Relaxed);
    RuntimePaths {
        identifier: app.config().identifier.clone(),
        pid: std::process::id(),
        cache_dir: show(platform::cache_dir()),
        scratch_dir: show(platform::scratch_dir()),
        drops_dir: show(drops_dir()),
        opencode_dir: show(ollama::config_dir()),
        sandbox_label: docker::sandbox_label(),
        phone_port_default: platform::phone_port_default(),
        phone_port: (port != 0).then_some(port),
    }
}

/// Debug builds write [`runtime_paths`] into their own cache dir, so the test run
/// can check from a shell which folders and port this build uses.
#[cfg(debug_assertions)]
fn write_runtime_paths(app: &tauri::AppHandle) {
    let dir = platform::cache_dir();
    if let Ok(json) = serde_json::to_string_pretty(&runtime_paths(app.clone())) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("runtime-paths.json"), json);
    }
}

/// The frontend reports the phone port once settings load and whenever it
/// changes, so the debug-build report shows the port in effect, not just the
/// default.
#[tauri::command]
fn set_phone_port(app: tauri::AppHandle, port: u16) {
    PHONE_PORT.store(port, std::sync::atomic::Ordering::Relaxed);
    #[cfg(debug_assertions)]
    write_runtime_paths(&app);
    #[cfg(not(debug_assertions))]
    let _ = app;
}

/// Persist a file dropped onto the window (pasted image, screenshot, …) into a
/// scratch dir and return its path.
///
/// The window runs with `dragDropEnabled: false` so the sidebar keeps working
/// HTML5 drag & drop for reordering; that also means a drop reaches us as bytes
/// through the browser File API, never as a filesystem path. Agents need a real
/// path to open, so we materialise one here. `data` is base64 (the only shape
/// that survives the IPC bridge without a per-byte JSON array).
#[tauri::command]
fn save_dropped_file(name: String, data: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::time::{SystemTime, UNIX_EPOCH};

    let bytes = STANDARD.decode(data.as_bytes()).map_err(|e| e.to_string())?;

    // Keep only the basename's safe characters: a dropped name is untrusted and
    // must never be able to escape the scratch dir.
    let base = name.rsplit(['/', '\\']).next().unwrap_or("drop");
    let safe: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let safe = if safe.trim_matches('_').is_empty() { "drop".to_string() } else { safe };

    let dir = drops_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("{stamp}-{safe}"));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Build and run the Tauri application.
pub fn run() {
    // FIRST, before any thread or child exists: a GUI-launched app on macOS has
    // a bare PATH, so adopt the user's login-shell PATH or every CLI we drive
    // (claude, node, gh…) is "not found". No-op on Windows.
    platform::adopt_login_shell_env();

    let builder = tauri::Builder::default();
    // macOS needs an explicit menu (Edit for ⌘C/⌘V, and no ⌘W on the window).
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos::build_menu);

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:octoshell.db", db_migrations())
                .build(),
        )
        // Shared, thread-safe registries of all open PTY + agent sessions.
        .manage(mobile::MobileServer::default())
        .manage(push::PushState::default())
        .manage(tunnel::TunnelManager::default())
        .manage(PtyManager::default())
        .manage(AgentManager::default())
        .manage(AiManager::default())
        .manage(CompletionEngine::default())
        .manage(ApprovalBridge::default())
        .manage(ServiceManager::default())
        .manage(SandboxManager::default())
        .manage(SandboxConfig::default())
        .manage(AcpManager::default())
        .manage(memory::MemoryIndex::default())
        .manage(quit::QuitGate::default())
        .on_menu_event(|app, event| {
            if event.id() == "quit" {
                quit::quit_after_flush(app, 0);
            }
        })
        .setup(|app| {
            // Before anything asks for a folder: a build with its own bundle id
            // (the test build) keeps its own cache, scratch dirs and port.
            platform::set_app_id(&app.config().identifier);
            #[cfg(debug_assertions)]
            write_runtime_paths(app.handle());
            // Create the kill-on-close Job Object FIRST, before anything is
            // spawned, so every shell/agent we launch can be tied to our lifetime
            // and can't be orphaned on a crash or hot-reload.
            jobctl::init();
            // SIGTERM (logout, shutdown, `kill`) and SIGINT would otherwise end
            // the process on the spot and skip RunEvent::Exit below, leaving
            // every dev server and agent we started running. Turn them into a
            // normal exit instead.
            #[cfg(unix)]
            {
                let handle = app.handle().clone();
                platform::on_terminate(move || quit::quit_after_flush(&handle, 0));
            }
            // Tell every child what timezone we are in, BEFORE any of them
            // spawn. Without TZ, `gh` shells out to tzutil.exe, and tzutil
            // occasionally ends up allocating its own console -- which, with
            // Windows Terminal as the default terminal application, opens a real
            // terminal window over whatever the user is doing. See timezone.rs.
            let tz_dir = app.path().app_config_dir().ok();
            if let Some(tz) = timezone::apply_with_cache(tz_dir) {
                eprintln!("[octoshell] TZ={tz} (so children never shell out to tzutil)");
            }
            // Pre-warm the Tab-completion engine so the first Tab is instant.
            let engine = app.state::<CompletionEngine>().inner().clone();
            std::thread::spawn(move || engine.warm());
            // Start the per-tool approval bridge (sidecar + localhost listener).
            app.state::<ApprovalBridge>().start(app.handle().clone());
            // The run's test driver (debug builds with another bundle id only).
            #[cfg(all(debug_assertions, test_bridge))]
            testbridge::start(app.handle());
            // Sweep any orphaned sandbox containers left by a previous run that
            // crashed or hot-reloaded before `sandbox_stop` could run. Best-effort
            // and off-thread — a missing Docker daemon is a no-op.
            tauri::async_runtime::spawn(docker::cleanup_orphans());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            badge::badge_set,
            banner::notify_banner,
            pty::open_new_tab,
            pty::write_to_terminal,
            pty::resize_terminal,
            pty::close_tab,
            pty::kill_foreground,
            pty::run_capture,
            pty::cancel_capture,
            pty::dir_exists,
            platform::adopt_env_vars,
            pty::shell_complete,
            pty::open_editor,
            pty::open_in_file_manager,
            pty::open_url,
            pty::open_editor,
            pty::health_check,
            pty::platform_info,
            runtime_paths,
            set_phone_port,
            ai::ai_chat,
            ai::ai_cancel,
            ai::ai_steer,
            ai::ai_live_input,
            ai::ai_send_now,
            ai::list_mcp_servers,
            skills::list_skills,
            sysstats::system_stats,
            sysstats::machine_load,
            sound::system_sounds,
            sound::play_sound_file,
            usage::claude_usage,
            usage::codex_usage,
            usage::list_codex_homes,
            agent::agent_send,
            agent::agent_mcp_set,
            ai::agent_mcp_catalog,
            agent::agent_cancel,
            agent::agent_steer,
            agent::agent_send_now,
            agent::agent_close,
            agent_mcp::agent_mcp_status,
            agent_mcp::agent_mcp_reconnect,
            agent_mcp::agent_mcp_authenticate,
            status_row::agent_context_usage,
            status_row::agent_plan_usage,
            status_row::machine_pressure,
            idle_compact::claude_compact_settings,
            idle_compact::codex_compact_settings,
            profile_settings::profile_file_read,
            profile_settings::profile_file_write,
            profile_settings::claude_hooks_listing,
            profile_settings::codex_hooks_listing,
            idle_compact::idle_compact_note,
            approval::approval_respond,
            approval::services_respond,
            service::service_start,
            service::service_stop,
            service::list_ports,
            service::kill_port,
            docker::sandbox_exec,
            docker::sandbox_stop,
            docker::set_sandbox_enabled,
            acp::acp_send,
            acp::acp_cancel,
            acp::acp_steer,
            acp::acp_interrupt,
            acp::acp_oneshot,
            ollama::ollama_version,
            ollama::ollama_tags,
            ollama::ollama_pull,
            ollama::ollama_delete,
            ollama::ollama_library,
            ollama::opencode_config,
            whisper::whisper_models,
            whisper::whisper_download,
            whisper::whisper_delete,
            whisper::whisper_record_start,
            whisper::whisper_record_stop,
            whisper::whisper_record_cancel,
            whisper::whisper_recording,
            memory::memory_chunk,
            memory::memory_embed,
            memory::memory_index_put,
            memory::memory_index_remove,
            memory::memory_index_clear,
            memory::memory_stats,
            memory::memory_search,
            memory_files::memory_files_list,
            memory_files::memory_file_read,
            mobile::mobile_start,
            mobile::mobile_stop,
            mobile::mobile_status,
            mobile::mobile_respond,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_status,
            tunnel::tunnel_token_set,
            push::push_public_key,
            push::push_subscribe,
            push::push_unsubscribe,
            push::push_count,
            push::push_notify,
            mods::mods_list,
            mods::mods_dir_path,
            capture::capture_pointer,
            images::read_image,
            images::image_changed,
            images::delete_tab_images,
            previews::open_html_preview,
            write_text_file,
            save_dropped_file,
            quit::quit_flushed,
        ])
        .build(tauri::generate_context!())
        .expect("error while running OctoShell")
        .run(|app, event| {
            // On clean shutdown, promptly tear down any sandbox containers we're
            // still tracking (a crash won't run this — startup cleanup_orphans is
            // the real safety net — but this avoids leaving them for the next
            // launch's sweep).
            if let tauri::RunEvent::Exit = event {
                let mgr = app.state::<SandboxManager>().inner().clone();
                tauri::async_runtime::block_on(mgr.stop_all());
                // Unix: end every child process tree we started (the Windows
                // Job Object does this by itself when our handle closes).
                jobctl::shutdown();
            }
        });
}
