use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;
use url::Url;

const STORE_FILE: &str = "cairn-host.json";
const CONFIG_KEY: &str = "host_config";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum HostMode {
    #[default]
    Local,
    Remote,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    pub mode: HostMode,
    pub host_url: Option<String>,
    pub bearer_token: Option<String>,
}

pub fn validate_remote_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Remote host URL cannot be empty.".into());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => return Err(format!("Unsupported URL scheme '{scheme}'; expected http or https.")),
    }
    if parsed.host_str().is_none() {
        return Err("Remote host URL must include a hostname.".into());
    }
    Ok(parsed)
}

pub fn load_config(app: &AppHandle) -> HostConfig {
    let Ok(store) = app.store(STORE_FILE) else {
        return HostConfig::default();
    };
    store
        .get(CONFIG_KEY)
        .and_then(|val| serde_json::from_value::<HostConfig>(val).ok())
        .unwrap_or_default()
}

pub fn save_config(app: &AppHandle, config: &HostConfig) -> Result<(), String> {
    if config.mode == HostMode::Remote {
        let raw = config.host_url.as_deref().unwrap_or("");
        validate_remote_url(raw)?;
    }
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    let value = serde_json::to_value(config).map_err(|e| e.to_string())?;
    store.set(CONFIG_KEY, value);
    store.save().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_host_config(app: AppHandle) -> HostConfig {
    load_config(&app)
}

#[tauri::command]
pub fn set_host_config(app: AppHandle, config: HostConfig) -> Result<HostConfig, String> {
    save_config(&app, &config)?;
    Ok(config)
}

#[tauri::command]
pub async fn switch_to_local(app: AppHandle) -> Result<HostConfig, String> {
    let next = HostConfig {
        mode: HostMode::Local,
        host_url: None,
        bearer_token: None,
    };
    save_config(&app, &next)?;
    crate::sidecar::shutdown_all(&app);
    crate::sidecar::boot_host(&app, &next).await?;
    Ok(next)
}

#[tauri::command]
pub async fn switch_to_remote(
    app: AppHandle,
    host_url: String,
    bearer_token: Option<String>,
) -> Result<HostConfig, String> {
    let parsed = validate_remote_url(&host_url)?;
    let next = HostConfig {
        mode: HostMode::Remote,
        host_url: Some(parsed.to_string().trim_end_matches('/').to_string()),
        bearer_token: bearer_token.filter(|t| !t.trim().is_empty()),
    };
    save_config(&app, &next)?;
    crate::sidecar::shutdown_all(&app);
    crate::sidecar::boot_host(&app, &next).await?;
    Ok(next)
}

#[tauri::command]
pub fn relaunch_app(app: AppHandle) {
    crate::sidecar::shutdown_all(&app);
    crate::awake::stop_awake(&app);
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_http_and_https_urls() {
        assert!(validate_remote_url("https://cairn.example.com:8443").is_ok());
        assert!(validate_remote_url("http://192.168.1.50:3000").is_ok());
        assert!(validate_remote_url("ftp://example.com").is_err());
        assert!(validate_remote_url("   ").is_err());
        assert!(validate_remote_url("not a url").is_err());
    }

    #[test]
    fn default_host_config_is_local() {
        let cfg = HostConfig::default();
        assert_eq!(cfg.mode, HostMode::Local);
        assert!(cfg.host_url.is_none());
        assert!(cfg.bearer_token.is_none());
    }
}
