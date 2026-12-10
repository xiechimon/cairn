use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;
use url::Url;

const STORE_FILE: &str = "cairn-host.json";
const HOSTS_KEY: &str = "hosts";
const LOCAL_ID: &str = "local";
const REMOTE_URL_ENV: &str = "CAIRN_DESKTOP_REMOTE_URL";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHost {
    pub id: String,
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedHosts {
    pub active_id: String,
    pub remotes: Vec<RemoteHost>,
}

impl Default for PersistedHosts {
    fn default() -> Self {
        Self {
            active_id: LOCAL_ID.to_string(),
            remotes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostConnection {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostStatus {
    pub active_id: String,
    pub connections: Vec<DesktopHostConnection>,
    pub resident_supported: bool,
    pub resident_installed: bool,
    pub attached_to_resident: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootTarget {
    Local,
    Remote { id: String, url: String },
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

pub fn normalize_origin(raw: &str) -> Result<String, String> {
    let parsed = validate_remote_url(raw)?;
    Ok(parsed.to_string().trim_end_matches('/').to_string())
}

fn slug_for_remote(url: &str, existing: &[RemoteHost]) -> String {
    let parsed = Url::parse(url).ok();
    let base = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("remote")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let prefix = if base.is_empty() {
        "remote".to_string()
    } else {
        format!("remote-{base}")
    };
    let mut candidate = prefix.clone();
    let mut n = 2usize;
    while candidate == LOCAL_ID || existing.iter().any(|r| r.id == candidate) {
        candidate = format!("{prefix}-{n}");
        n += 1;
    }
    candidate
}

pub fn load_persisted(app: &AppHandle) -> PersistedHosts {
    let Ok(store) = app.store(STORE_FILE) else {
        return PersistedHosts::default();
    };
    let mut persisted = store
        .get(HOSTS_KEY)
        .and_then(|val| serde_json::from_value::<PersistedHosts>(val).ok())
        .unwrap_or_default();
    if persisted.active_id != LOCAL_ID
        && !persisted.remotes.iter().any(|r| r.id == persisted.active_id)
    {
        persisted.active_id = LOCAL_ID.to_string();
    }
    persisted
}

pub fn save_persisted(app: &AppHandle, hosts: &PersistedHosts) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    let value = serde_json::to_value(hosts).map_err(|e| e.to_string())?;
    store.set(HOSTS_KEY, value);
    store.save().map_err(|e| e.to_string())
}

pub fn status_from_persisted(hosts: &PersistedHosts) -> DesktopHostStatus {
    let mut connections = vec![DesktopHostConnection {
        id: LOCAL_ID.to_string(),
        kind: "local".to_string(),
        name: "Local".to_string(),
        url: None,
    }];
    for remote in &hosts.remotes {
        connections.push(DesktopHostConnection {
            id: remote.id.clone(),
            kind: "remote".to_string(),
            name: remote.name.clone(),
            url: Some(remote.url.clone()),
        });
    }
    DesktopHostStatus {
        active_id: hosts.active_id.clone(),
        connections,
        resident_supported: false,
        resident_installed: false,
        attached_to_resident: false,
    }
}

pub fn status_for_runtime(hosts: &PersistedHosts, env_remote: Option<&str>) -> DesktopHostStatus {
    let mut status = status_from_persisted(hosts);
    if let Some(raw) = env_remote {
        if let Ok(origin) = normalize_origin(raw) {
            if let Some(existing) = hosts.remotes.iter().find(|r| r.url == origin) {
                status.active_id = existing.id.clone();
            } else {
                let host_name = Url::parse(&origin)
                    .ok()
                    .and_then(|u| u.host_str().map(|s| s.to_string()))
                    .unwrap_or_else(|| "Remote".to_string());
                status.connections.push(DesktopHostConnection {
                    id: "env-remote".to_string(),
                    kind: "remote".to_string(),
                    name: host_name,
                    url: Some(origin),
                });
                status.active_id = "env-remote".to_string();
            }
        }
    }
    status
}

pub fn resolve_target(hosts: &PersistedHosts, env_remote: Option<&str>) -> BootTarget {
    if let Some(raw) = env_remote {
        if let Ok(origin) = normalize_origin(raw) {
            return BootTarget::Remote {
                id: "env-remote".to_string(),
                url: origin,
            };
        }
    }
    if hosts.active_id != LOCAL_ID {
        if let Some(remote) = hosts.remotes.iter().find(|r| r.id == hosts.active_id) {
            return BootTarget::Remote {
                id: remote.id.clone(),
                url: remote.url.clone(),
            };
        }
    }
    BootTarget::Local
}

pub fn resolve_startup_target(app: &AppHandle) -> BootTarget {
    let hosts = load_persisted(app);
    let env_remote = std::env::var(REMOTE_URL_ENV).ok();
    resolve_target(&hosts, env_remote.as_deref())
}

#[tauri::command]
pub fn host_status(app: AppHandle) -> DesktopHostStatus {
    let hosts = load_persisted(&app);
    let env_remote = std::env::var(REMOTE_URL_ENV).ok();
    status_for_runtime(&hosts, env_remote.as_deref())
}

#[tauri::command]
pub fn host_add_remote(
    app: AppHandle,
    name: String,
    url: String,
) -> Result<DesktopHostStatus, String> {
    let origin = normalize_origin(&url)?;
    let mut hosts = load_persisted(&app);
    let display_name = if name.trim().is_empty() {
        Url::parse(&origin)
            .ok()
            .and_then(|u| u.host_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "Remote".to_string())
    } else {
        name.trim().to_string()
    };

    if let Some(existing) = hosts.remotes.iter_mut().find(|r| r.url == origin) {
        existing.name = display_name;
    } else {
        let id = slug_for_remote(&origin, &hosts.remotes);
        hosts.remotes.push(RemoteHost {
            id,
            name: display_name,
            url: origin,
        });
    }
    save_persisted(&app, &hosts)?;
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub async fn host_remove_remote(
    app: AppHandle,
    id: String,
) -> Result<DesktopHostStatus, String> {
    if id == LOCAL_ID {
        return Err("Cannot remove the local host.".into());
    }
    let mut hosts = load_persisted(&app);
    let was_active = hosts.active_id == id;
    hosts.remotes.retain(|r| r.id != id);
    if was_active {
        hosts.active_id = LOCAL_ID.to_string();
    }
    save_persisted(&app, &hosts)?;
    if was_active {
        crate::sidecar::shutdown_all(&app);
        crate::sidecar::boot_host(&app, &BootTarget::Local).await?;
    }
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub async fn host_switch(app: AppHandle, id: String) -> Result<DesktopHostStatus, String> {
    let mut hosts = load_persisted(&app);
    let target = if id == LOCAL_ID {
        hosts.active_id = LOCAL_ID.to_string();
        BootTarget::Local
    } else {
        let remote = hosts
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| format!("Unknown host id '{id}'."))?;
        hosts.active_id = remote.id.clone();
        BootTarget::Remote {
            id: remote.id,
            url: remote.url,
        }
    };
    save_persisted(&app, &hosts)?;
    crate::sidecar::shutdown_all(&app);
    crate::sidecar::boot_host(&app, &target).await?;
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub fn host_set_resident(app: AppHandle, _enabled: bool) -> DesktopHostStatus {
    let hosts = load_persisted(&app);
    status_from_persisted(&hosts)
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
        assert!(validate_remote_url("http://100.106.216.59:5173/").is_ok());
        assert!(validate_remote_url("ftp://example.com").is_err());
        assert!(validate_remote_url("   ").is_err());
        assert!(validate_remote_url("not a url").is_err());
    }

    #[test]
    fn default_status_is_local_only() {
        let persisted = PersistedHosts::default();
        let status = status_from_persisted(&persisted);
        assert_eq!(status.active_id, "local");
        assert_eq!(status.connections.len(), 1);
        assert_eq!(status.connections[0].kind, "local");
        assert!(!status.resident_supported);
    }

    #[test]
    fn resolves_env_override_over_persisted_local() {
        let persisted = PersistedHosts::default();
        let target = resolve_target(&persisted, Some("http://100.106.216.59:5173/"));
        assert_eq!(
            target,
            BootTarget::Remote {
                id: "env-remote".to_string(),
                url: "http://100.106.216.59:5173".to_string(),
            }
        );
    }

    #[test]
    fn slug_avoids_collisions() {
        let existing = vec![RemoteHost {
            id: "remote-100-106-216-59".to_string(),
            name: "gcloud".to_string(),
            url: "http://100.106.216.59:5173".to_string(),
        }];
        assert_eq!(
            slug_for_remote("http://100.106.216.59:8788", &existing),
            "remote-100-106-216-59-2"
        );
    }

    #[test]
    fn runtime_status_reflects_env_remote_override() {
        let mut persisted = PersistedHosts::default();
        let status = status_for_runtime(&persisted, Some("http://100.106.216.59:5173/"));
        assert_eq!(status.active_id, "env-remote");
        assert_eq!(status.connections.len(), 2);
        assert_eq!(status.connections[1].id, "env-remote");
        assert_eq!(status.connections[1].kind, "remote");
        assert_eq!(status.connections[1].name, "100.106.216.59");
        assert_eq!(
            status.connections[1].url.as_deref(),
            Some("http://100.106.216.59:5173")
        );

        persisted.remotes.push(RemoteHost {
            id: "remote-gcloud".to_string(),
            name: "gcloud".to_string(),
            url: "http://100.106.216.59:5173".to_string(),
        });
        let matched = status_for_runtime(&persisted, Some("http://100.106.216.59:5173/"));
        assert_eq!(matched.active_id, "remote-gcloud");
        assert_eq!(matched.connections.len(), 2);
    }
}
