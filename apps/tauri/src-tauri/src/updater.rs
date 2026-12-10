use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DesktopUpdateState {
    Unsupported { blocker: &'static str },
    Current { version: String },
    Available { version: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInstallResult {
    pub ok: bool,
    pub reason: Option<String>,
}

pub fn updater_configured() -> bool {
    option_env!("CAIRN_TAURI_UPDATER_PUBKEY").is_some_and(|s| !s.trim().is_empty())
}

#[tauri::command]
pub fn get_update_state(app: AppHandle) -> DesktopUpdateState {
    if !updater_configured() {
        return DesktopUpdateState::Unsupported {
            blocker: "development",
        };
    }
    DesktopUpdateState::Current {
        version: app.package_info().version.to_string(),
    }
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<DesktopUpdateState, String> {
    if !updater_configured() {
        return Ok(DesktopUpdateState::Unsupported {
            blocker: "development",
        });
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await.map_err(|e| e.to_string())? {
        Some(update) => Ok(DesktopUpdateState::Available {
            version: update.version.clone(),
        }),
        None => Ok(DesktopUpdateState::Current {
            version: app.package_info().version.to_string(),
        }),
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<DesktopUpdateInstallResult, String> {
    if !updater_configured() {
        return Ok(DesktopUpdateInstallResult {
            ok: false,
            reason: Some("no update is pending to install".to_string()),
        });
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(DesktopUpdateInstallResult {
            ok: false,
            reason: Some("no update is pending to install".to_string()),
        });
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    crate::sidecar::shutdown_all(&app);
    crate::awake::stop_awake(&app);
    app.restart();
}
