use std::process::Child;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct AwakeState(pub Mutex<Option<Child>>);

#[cfg(target_os = "macos")]
fn spawn_caffeinate() -> Result<Child, String> {
    let pid = std::process::id().to_string();
    std::process::Command::new("/usr/bin/caffeinate")
        .args(["-i", "-w", &pid])
        .spawn()
        .map_err(|e| format!("Failed to start caffeinate: {e}"))
}

#[cfg(not(target_os = "macos"))]
fn spawn_caffeinate() -> Result<Child, String> {
    Err("Keep Awake via caffeinate is only supported on macOS.".into())
}

pub fn is_awake(app: &AppHandle) -> bool {
    let state = app.state::<AwakeState>();
    let guard = state.0.lock().expect("awake mutex poisoned");
    guard.is_some()
}

pub fn set_awake(app: &AppHandle, enabled: bool) -> Result<bool, String> {
    let state = app.state::<AwakeState>();
    let mut guard = state.0.lock().expect("awake mutex poisoned");
    if enabled {
        if guard.is_none() {
            *guard = Some(spawn_caffeinate()?);
        }
        Ok(true)
    } else {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        Ok(false)
    }
}

pub fn stop_awake(app: &AppHandle) {
    let _ = set_awake(app, false);
}

#[tauri::command]
pub fn toggle_keep_awake(app: AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    let next = enabled.unwrap_or_else(|| !is_awake(&app));
    let active = set_awake(&app, next)?;
    crate::tray::sync_awake_indicator(&app, active);
    Ok(active)
}
