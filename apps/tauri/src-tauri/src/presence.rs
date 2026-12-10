use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct PresenceState {
    pub locked: AtomicBool,
    pub sleeping: AtomicBool,
    pub seq: AtomicU64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceSnapshot {
    pub locked: bool,
    pub sleeping: bool,
    pub seq: u64,
}

impl PresenceState {
    pub fn snapshot(&self) -> PresenceSnapshot {
        PresenceSnapshot {
            locked: self.locked.load(Ordering::Relaxed),
            sleeping: self.sleeping.load(Ordering::Relaxed),
            seq: self.seq.load(Ordering::Relaxed),
        }
    }

    pub fn update(&self, locked: Option<bool>, sleeping: Option<bool>) -> PresenceSnapshot {
        if let Some(v) = locked {
            self.locked.store(v, Ordering::Relaxed);
        }
        if let Some(v) = sleeping {
            self.sleeping.store(v, Ordering::Relaxed);
        }
        self.seq.fetch_add(1, Ordering::Relaxed);
        self.snapshot()
    }
}

fn emit_presence(app: &AppHandle, locked: Option<bool>, sleeping: Option<bool>) {
    let state = app.state::<PresenceState>();
    let snap = state.update(locked, sleeping);
    let _ = app.emit("cairn:presence", snap);
}

#[cfg(target_os = "macos")]
pub fn start_listener(app: AppHandle) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{
        NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSString,
    };
    use std::ptr::NonNull;

    let workspace = NSWorkspace::sharedWorkspace();
    let ws_center: &NSNotificationCenter = &workspace.notificationCenter();
    let dist_center = NSDistributedNotificationCenter::defaultCenter();

    let observe_ws = |name: &str, locked: Option<bool>, sleeping: Option<bool>| {
        let app_clone = app.clone();
        let block = RcBlock::new(move |_notif: NonNull<NSNotification>| {
            emit_presence(&app_clone, locked, sleeping);
        });
        let ns_name = NSString::from_str(name);
        unsafe {
            let token = ws_center.addObserverForName_object_queue_usingBlock(
                Some(&ns_name),
                None::<&AnyObject>,
                None,
                &block,
            );
            std::mem::forget(token);
        }
    };

    observe_ws("NSWorkspaceWillSleepNotification", None, Some(true));
    observe_ws("NSWorkspaceDidWakeNotification", None, Some(false));

    let observe_dist = |name: &str, locked: Option<bool>, sleeping: Option<bool>| {
        let app_clone = app.clone();
        let block = RcBlock::new(move |_notif: NonNull<NSNotification>| {
            emit_presence(&app_clone, locked, sleeping);
        });
        let ns_name = NSString::from_str(name);
        unsafe {
            let token = dist_center.addObserverForName_object_queue_usingBlock(
                Some(&ns_name),
                None::<&AnyObject>,
                None,
                &block,
            );
            std::mem::forget(token);
        }
    };

    observe_dist("com.apple.screenIsLocked", Some(true), None);
    observe_dist("com.apple.screenIsUnlocked", Some(false), None);
}

#[cfg(not(target_os = "macos"))]
pub fn start_listener(_app: AppHandle) {}

#[tauri::command]
pub fn get_presence_state(app: AppHandle) -> PresenceSnapshot {
    app.state::<PresenceState>().snapshot()
}
