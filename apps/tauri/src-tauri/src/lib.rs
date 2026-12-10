mod awake;
mod host;
mod presence;
mod sidecar;
mod tray;
mod updater;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
fn set_window_controls_visible(_app: tauri::AppHandle, _visible: bool) {}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::default().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .manage(sidecar::SidecarState::default())
        .manage(awake::AwakeState::default())
        .manage(presence::PresenceState::default())
        .manage(tray::TrayState::default())
        .invoke_handler(tauri::generate_handler![
            host::get_host_config,
            host::set_host_config,
            host::switch_to_local,
            host::switch_to_remote,
            host::relaunch_app,
            awake::toggle_keep_awake,
            presence::get_presence_state,
            updater::check_for_updates,
            updater::install_update,
            set_window_controls_visible,
            quit_app,
        ])
        .setup(|app| {
            let mut builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("index.html".into()),
            )
            .title("Cairn")
            .inner_size(1280.0, 820.0)
            .min_inner_size(800.0, 600.0)
            .initialization_script(include_str!("bridge.js"));

            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            builder.build()?;

            tray::setup_tray(app)?;
            presence::start_listener(app.handle().clone());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let config = host::load_config(&handle);
                if let Err(err) = sidecar::boot_host(&handle, &config).await {
                    eprintln!("[cairn-tauri] boot_host error: {err}");
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Cairn Tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                sidecar::shutdown_all(app_handle);
                awake::stop_awake(app_handle);
            }
        });
}
