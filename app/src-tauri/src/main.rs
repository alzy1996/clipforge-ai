//! ClipForge desktop shell (docs/02 §3, §14): one window, the engine process, file pickers, updates.
//!
//! The Rust side stays small on purpose: it starts the engine from the bundle's launch.json, relays
//! its JSON lines to the UI and back, and keeps it alive (engine.rs). Everything else is the engine
//! (Python) or the UI (React). Media reaches the UI through the asset protocol, limited to
//! <data>\cache\** (tauri.conf.json); "Show in folder" and the pickers come from the two plugins.
//!
//! Updates (docs/04 "Updates"): tauri-plugin-updater reads plugins.updater in tauri.conf.json and
//! only installs an installer whose signature matches its pubkey and whose signed version matches
//! the announced one (requireSignedVersion). The UI drives it (app/src/updater/updater.ts): check,
//! download, stop the engine, install. On Windows the plugin then starts the NSIS installer in
//! passive mode and ends this process with std::process::exit(0), so RunEvent::Exit never runs for
//! an update: the UI stops the engine first, and the engine's Job Object is the backstop. The
//! installer starts the new version itself (restart_after_install), so no relaunch plugin is needed.
//! The data folder (%LOCALAPPDATA%\<identifier>, with the AI models) is not touched by an update.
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
        .plugin(tauri_plugin_updater::Builder::new().build())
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
            // tauri.conf.json "version" (CI sets 0.1.<run number>): the version the updater compares.
            let version = &app.package_info().version;
            log.line("app", &format!("ClipForge {version} starting; data {}", data_dir.display()));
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

#[cfg(test)]
mod tests {
    use base64::Engine as _;

    fn updater_config() -> tauri_plugin_updater::Config {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        serde_json::from_value(conf["plugins"]["updater"].clone()).expect("plugins.updater")
    }

    /// The updater plugin deserializes plugins.updater when the app starts; if that failed, the app
    /// would not start at all. Same type, same check, here.
    #[test]
    fn updater_config_loads_like_the_plugin_loads_it() {
        let cfg = updater_config();
        let urls: Vec<String> = cfg.endpoints.iter().map(|u| u.to_string()).collect();
        assert_eq!(urls, ["https://github.com/alzy1996/clipforge-ai/releases/latest/download/latest.json"]);
        assert!(cfg.require_signed_version, "the signed version must match the announced one");
        assert!(!cfg.allow_downgrades);
        assert!(!cfg.dangerous_insecure_transport_protocol);
        assert!(!cfg.dangerous_accept_invalid_certs);
        assert!(!cfg.dangerous_accept_invalid_hostnames);
        let windows = cfg.windows.expect("plugins.updater.windows");
        assert_eq!(windows.install_mode.to_string(), "passive");
        assert!(windows.installer_args.is_empty());
    }

    /// The committed pubkey decodes the way the plugin decodes it (base64, then a minisign public
    /// key), and it is the placeholder: CI writes the real key into its own copy before building.
    #[test]
    fn committed_updater_pubkey_is_the_placeholder_minisign_key() {
        let raw = base64::engine::general_purpose::STANDARD.decode(updater_config().pubkey.trim()).expect("base64");
        let text = String::from_utf8(raw).expect("utf-8");
        minisign_verify::PublicKey::decode(&text).expect("minisign public key");
        assert!(text.starts_with("untrusted comment: ClipForge PLACEHOLDER updater key"), "{text}");
    }
}
