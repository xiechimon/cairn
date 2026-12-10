use crate::host::{validate_remote_url, HostConfig, HostMode};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager};
use url::Url;

#[cfg(unix)]
use std::os::unix::process::CommandExt;

pub struct ChildHandle {
    pub pid: u32,
    pub child: Child,
    pub _stdin: Option<ChildStdin>,
}

impl ChildHandle {
    fn terminate(mut self) {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.pid as libc::pid_t), libc::SIGTERM);
        }
        drop(self._stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct RunningSidecars {
    pub server: Option<ChildHandle>,
    pub runner: Option<ChildHandle>,
    pub origin: Option<String>,
}

#[derive(Default)]
pub struct SidecarState(pub Mutex<RunningSidecars>);

pub fn allocate_loopback_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Failed to bind 127.0.0.1:0: {e}"))?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("Failed to read bound port: {e}"))
}

fn resources_root(app: &AppHandle) -> Result<PathBuf, String> {
    let res_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Failed to resolve resource_dir: {e}"))?;
    Ok(res_dir.join("resources"))
}

fn spawn_node_process(
    node_bin: &Path,
    entry: &Path,
    args: &[&str],
    envs: &[(&str, &str)],
    cwd: &Path,
) -> Result<ChildHandle, String> {
    let mut cmd = Command::new(node_bin);
    cmd.arg(entry)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {e}", entry.display()))?;
    let pid = child.id();
    let stdin = child.stdin.take();
    Ok(ChildHandle {
        pid,
        child,
        _stdin: stdin,
    })
}

async fn wait_for_server_health(origin: &str) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| format!("Failed to build health check client: {e}"))?;
    let health_url = format!("{origin}/api/server/version");
    for _ in 0..80 {
        if let Ok(resp) = client.get(&health_url).send().await {
            if resp.status().is_success() {
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Err(format!("Local Cairn server did not become healthy at {health_url}"))
}

fn navigate_main_window(app: &AppHandle, target_url: &str) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window not found.".to_string())?;
    let parsed = Url::parse(target_url).map_err(|e| format!("Invalid URL '{target_url}': {e}"))?;
    window
        .navigate(parsed)
        .map_err(|e| format!("Failed to navigate main window: {e}"))
}

fn grant_remote_capability(app: &AppHandle, origin: &Url) -> Result<(), String> {
    let scheme = origin.scheme();
    let host = origin.host_str().unwrap_or_default();
    let pattern = match origin.port() {
        Some(port) => format!("{scheme}://{host}:{port}/*"),
        None => format!("{scheme}://{host}/*"),
    };
    let cap = CapabilityBuilder::new("remote-host")
        .window("main")
        .remote(pattern)
        .permission("core:default")
        .permission("store:default")
        .permission("window-state:default")
        .permission("notification:default")
        .permission("updater:default")
        .permission("process:default")
        .permission("opener:default");
    app.add_capability(cap)
        .map_err(|e| format!("Failed to register remote capability: {e}"))
}

pub async fn boot_host(app: &AppHandle, config: &HostConfig) -> Result<String, String> {
    let res = resources_root(app)?;
    let node_bin = res.join("node");
    let runner_entry = res.join("runner").join("dist").join("cli.mjs");
    let parent_pid = std::process::id().to_string();

    match config.mode {
        HostMode::Local => {
            let port = allocate_loopback_port()?;
            let origin = format!("http://127.0.0.1:{port}");
            let server_dir = res.join("server");
            let server_entry = server_dir.join("dist").join("index.mjs");
            let web_dir = server_dir.join("web");
            let port_str = port.to_string();
            let web_str = web_dir.to_string_lossy().to_string();

            let server = spawn_node_process(
                &node_bin,
                &server_entry,
                &[],
                &[
                    ("HOST", "127.0.0.1"),
                    ("PORT", &port_str),
                    ("CAIRN_WEB_DIR", &web_str),
                    ("CAIRN_DESKTOP_BUNDLED", "1"),
                    ("CAIRN_PARENT_PID", &parent_pid),
                ],
                &server_dir,
            )?;

            {
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.server = Some(server);
                guard.origin = Some(origin.clone());
            }

            wait_for_server_health(&origin).await?;

            if runner_entry.exists() {
                let runner = spawn_node_process(
                    &node_bin,
                    &runner_entry,
                    &["start", "--foreground"],
                    &[
                        ("CAIRN_SERVER", &origin),
                        ("CAIRN_DESKTOP_BUNDLED", "1"),
                        ("CAIRN_PARENT_PID", &parent_pid),
                    ],
                    &res.join("runner"),
                )?;
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.runner = Some(runner);
            }

            navigate_main_window(app, &origin)?;
            crate::tray::sync_host_mode(app, &HostMode::Local);
            Ok(origin)
        }
        HostMode::Remote => {
            let raw_url = config
                .host_url
                .as_deref()
                .ok_or_else(|| "Remote mode selected without hostUrl.".to_string())?;
            let parsed = validate_remote_url(raw_url)?;
            let origin = parsed.to_string().trim_end_matches('/').to_string();

            grant_remote_capability(app, &parsed)?;

            if runner_entry.exists() {
                let mut envs = vec![
                    ("CAIRN_SERVER", origin.as_str()),
                    ("CAIRN_DESKTOP_BUNDLED", "1"),
                    ("CAIRN_PARENT_PID", parent_pid.as_str()),
                ];
                let token_owned = config.bearer_token.clone().unwrap_or_default();
                if !token_owned.is_empty() {
                    envs.push(("CAIRN_TOKEN", token_owned.as_str()));
                }
                let runner = spawn_node_process(
                    &node_bin,
                    &runner_entry,
                    &["start", "--foreground"],
                    &envs,
                    &res.join("runner"),
                )?;
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.runner = Some(runner);
                guard.origin = Some(origin.clone());
            }

            navigate_main_window(app, &origin)?;
            crate::tray::sync_host_mode(app, &HostMode::Remote);
            Ok(origin)
        }
    }
}

pub fn shutdown_all(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    let mut guard = state.0.lock().expect("sidecar mutex poisoned");
    if let Some(runner) = guard.runner.take() {
        runner.terminate();
    }
    if let Some(server) = guard.server.take() {
        server.terminate();
    }
    guard.origin = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allocates_distinct_loopback_port() {
        let port = allocate_loopback_port().expect("ephemeral port allocation");
        assert!(port > 0);
    }
}
