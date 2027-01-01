mod accounts;
mod acp;
mod agent;
mod ai;
mod approval;
mod browser;
mod badge;
mod capture;
mod checks;
mod completion;
mod docker;
mod embed;
mod folders;
mod hooks;
mod jobctl;
#[cfg(target_os = "macos")]
mod macos;
mod memory;
mod mobile;
mod mods;
mod obs;
mod ollama;
mod pictures;
mod platform;
mod push;
mod pty;
mod service;
mod shells;
mod skills;
mod sysstats;
#[cfg(all(debug_assertions, test_bridge))]
mod testbridge;
mod timezone;
mod together;
mod tunnel;
mod worktrees;

use acp::AcpManager;
use agent::AgentManager;
use ai::AiManager;
use approval::ApprovalBridge;
use docker::{SandboxConfig, SandboxManager};
use pty::{CompletionEngine, PtyManager};
use service::ServiceManager;
use tauri::Manager;
use tauri_plugin_sql::{Migration, MigrationKind};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

/// What the window opens with again.
const WINDOW_KEPT: StateFlags = StateFlags::SIZE.union(StateFlags::POSITION).union(StateFlags::MAXIMIZED);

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

    let dir = platform::drops_dir();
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
        // The window opens as it was left. The columns are as wide as the window lets them.
        .plugin(tauri_plugin_window_state::Builder::new().with_state_flags(WINDOW_KEPT).build())
        .on_window_event(|window, event| {
            // The plugin writes it at a normal exit only, and an update is none.
            if let tauri::WindowEvent::Focused(false) = event {
                let _ = window.app_handle().save_window_state(WINDOW_KEPT);
            }
        })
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
        .setup(|app| {
            // Which build this is, before anything asks for a folder, a port or a
            // Docker label: a test build must not share the installed app's.
            platform::set_app_id(&app.config().identifier);
            // Pictures for agents would pile up unseen: a month is enough for a chat.
            std::thread::spawn(|| {
                platform::sweep(&platform::drops_dir(), std::time::Duration::from_secs(30 * 86_400));
            });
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
                platform::on_terminate(move || handle.exit(0));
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
            #[cfg(all(debug_assertions, test_bridge))]
            testbridge::prefer_stubs();
            // Pre-warm the Tab-completion engine so the first Tab is instant.
            let engine = app.state::<CompletionEngine>().inner().clone();
            std::thread::spawn(move || engine.warm());
            // Start the per-tool approval bridge (sidecar + localhost listener).
            app.state::<ApprovalBridge>().start(app.handle().clone());
            // Sweep any orphaned sandbox containers left by a previous run that
            // crashed or hot-reloaded before `sandbox_stop` could run. Best-effort
            // and off-thread — a missing Docker daemon is a no-op.
            tauri::async_runtime::spawn(docker::cleanup_orphans());
            #[cfg(all(debug_assertions, test_bridge))]
            testbridge::start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            badge::badge_set,
            pictures::keep_picture,
            pictures::open_page,
            pictures::read_picture,
            pty::open_new_tab,
            pty::write_to_terminal,
            pty::resize_terminal,
            pty::close_tab,
            pty::kill_foreground,
            pty::run_capture,
            checks::run_check,
            checks::stop_check,
            pty::dir_exists,
            platform::adopt_env_vars,
            pty::shell_complete,
            pty::open_editor,
            pty::open_in_file_manager,
            pty::open_url,
            pty::open_editor,
            pty::health_check,
            accounts::agent_accounts,
            pty::platform_info,
            ai::ai_chat,
            ai::ai_cancel,
            ai::list_mcp_servers,
            skills::list_skills,
            sysstats::system_stats,
            folders::resolve_folders,
            folders::main_checkout,
            worktrees::list_worktrees,
            worktrees::worktree_loss,
            worktrees::remove_worktree,
            worktrees::worktree_is_spent,
            together::merge_together,
            hooks::hook_file_read,
            hooks::hook_file_write,
            hooks::claude_hooks,
            agent::agent_send,
            agent::agent_cancel,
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
            memory::memory_chunk,
            memory::memory_embed,
            memory::memory_index_put,
            memory::memory_index_remove,
            memory::memory_index_clear,
            memory::memory_stats,
            memory::memory_search,
            mobile::mobile_start,
            mobile::mobile_stop,
            mobile::mobile_status,
            mobile::mobile_respond,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_status,
            push::push_public_key,
            push::push_subscribe,
            push::push_unsubscribe,
            push::push_count,
            push::push_notify,
            mods::mods_list,
            mods::mods_dir_path,
            capture::capture_pointer,
            obs::obs_setup,
            obs::obs_open,
            obs::clip_sizes,
            obs::clip_bytes,
            obs::film_begin,
            obs::film_write,
            obs::film_end,
            obs::clip_delete,
            obs::clip_show,
            obs::clip_copy,
            obs::record_folder,
            approval::agents_may_record,
            approval::agents_may_browse,
            browser::browser_start,
            browser::browser_forget,
            write_text_file,
            save_dropped_file,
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
