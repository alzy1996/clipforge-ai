//! ClipForge desktop shell (docs/02 §3, §14): one window, the engine process, file pickers.
//!
//! The Rust side stays small on purpose: it starts the engine from the bundle's launch.json, relays
//! its JSON lines to the UI and back, and keeps it alive (engine.rs). Everything else is the engine
//! (Python) or the UI (React). Media reaches the UI through the asset protocol, limited to
//! <data>\cache\** (tauri.conf.json); "Show in folder" and the pickers come from the two plugins.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod applog;
mod engine;
#[cfg(windows)]
mod winjob;

use std::path::PathBuf;
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // %LOCALAPPDATA%\<identifier>: the engine's --data-dir and the folder the uninstaller's
            // "delete app data" box removes. The program lives in %LOCALAPPDATA%\ClipForge.
            let data_dir = app.path().app_local_data_dir()?;
            // <install dir>\engine (bundle.resources). CLIPFORGE_ENGINE_BUNDLE points a dev build
            // at a bundle made by tools/win/build_bundle.py.
            let bundle = match std::env::var_os("CLIPFORGE_ENGINE_BUNDLE") {
                Some(p) => PathBuf::from(p),
                None => app.path().resource_dir()?.join("engine"),
            };
            let log = applog::AppLog::open(&data_dir.join("logs"))?;
            log.line("app", &format!("ClipForge {} starting; data {}", env!("CARGO_PKG_VERSION"), data_dir.display()));
            let engine = engine::Engine::start(app.handle().clone(), bundle, data_dir, log);
            app.manage(engine);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![engine::engine_send, engine::engine_restart])
        .build(tauri::generate_context!())
        .expect("ClipForge failed to start")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(engine) = app.try_state::<engine::Engine>() {
                    engine.shutdown();
                }
            }
        });
}
