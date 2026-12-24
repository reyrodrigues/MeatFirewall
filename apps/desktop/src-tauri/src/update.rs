//! Updates from signed releases. A check downloads and verifies a newer version and keeps it in
//! memory; only `update_install`, which the person clicks, puts it in place and restarts.
//!
//! The updater is on when `plugins.updater` is in the Tauri config. `tools/release.ts` adds it, so
//! development builds and builds people make themselves never ask for updates.
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use mf_supervisor::AppError;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::Core;

/// The version, and its files.
type Downloaded = (Update, Vec<u8>);

#[derive(Default)]
pub struct Updates {
    supported: bool,
    /// Held during a check, so a second one waits and then finds what the first downloaded.
    ready: Arc<tauri::async_runtime::Mutex<Option<Downloaded>>>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    supported: bool,
    current: String,
    /// The version that a restart would install.
    ready: Option<String>,
}

pub fn init(app: &tauri::App) -> tauri::Result<()> {
    let supported = app.config().plugins.0.contains_key("updater");
    if supported {
        app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
    }
    app.manage(Updates {
        supported,
        ..Default::default()
    });
    Ok(())
}

/// macOS runs an app opened from a disk image, or straight from Downloads, from a place it cannot be replaced in.
fn cannot_replace(program: &Path) -> bool {
    program.starts_with("/Volumes") || program.components().any(|c| c.as_os_str() == "AppTranslocation")
}

/// What the person reads. The cause goes to the log.
fn failed(app: &AppHandle, code: &str, message: &str, cause: impl std::fmt::Display) -> AppError {
    if let Some(core) = app.try_state::<Core>() {
        core.log.write(&format!("update: {cause}"));
    }
    AppError::new(code, message)
}

fn status(app: &AppHandle, supported: bool, ready: Option<&(Update, Vec<u8>)>) -> UpdateStatus {
    UpdateStatus {
        supported,
        current: app.package_info().version.to_string(),
        ready: ready.map(|(update, _)| update.version.clone()),
    }
}

/// Never waits for a check that is running.
#[tauri::command]
pub fn update_status(app: AppHandle, updates: State<'_, Updates>) -> UpdateStatus {
    let ready = updates.ready.try_lock().ok();
    status(&app, updates.supported, ready.as_ref().and_then(|r| r.as_ref()))
}

#[tauri::command]
pub async fn update_check(app: AppHandle, updates: State<'_, Updates>) -> Result<UpdateStatus, AppError> {
    if !updates.supported {
        return Ok(status(&app, false, None));
    }
    if std::env::current_exe().is_ok_and(|p| cannot_replace(&p)) {
        return Err(AppError::new(
            "internal",
            "Move MeatFirewall to the Applications folder and open it from there. It cannot update itself from here.",
        ));
    }
    let mut ready = updates.ready.lock().await;
    let cannot_check = |e| failed(&app, "network", "Could not check for updates. Try again later.", e);
    let closing = app.clone();
    let found = app
        .updater_builder()
        // Windows' installer ends this app itself, and cannot replace programs that still run.
        .on_before_exit(move || {
            crate::stop_helpers(&closing);
            closing.cleanup_before_exit();
        })
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(cannot_check)?
        .check()
        .await
        .map_err(cannot_check)?;
    if let Some(mut update) = found {
        if ready.as_ref().is_none_or(|(have, _)| have.version != update.version) {
            // The check's own limit is too short for the download on a slow line.
            update.timeout = Some(Duration::from_secs(30 * 60));
            let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| {
                failed(
                    &app,
                    "network",
                    "The update could not be downloaded or its signature is wrong. Nothing was changed.",
                    e,
                )
            })?;
            *ready = Some((update, bytes));
        }
    }
    Ok(status(&app, true, ready.as_ref()))
}

/// Replaces the app and starts the new one. On an error the running version stays.
#[tauri::command]
pub async fn update_install(app: AppHandle, updates: State<'_, Updates>) -> Result<(), AppError> {
    let held = updates.ready.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let ready = held.blocking_lock();
        let (update, bytes) = ready.as_ref().ok_or("no update has been downloaded")?;
        update.install(bytes).map_err(|e| e.to_string())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    result.map_err(|e| {
        failed(
            &app,
            "internal",
            "The update could not be installed. Download the new version instead.",
            e,
        )
    })?;
    // Through the normal exit, which closes the microphone and lets the core finish.
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_app_that_macos_moved_cannot_be_replaced() {
        for (path, stuck) in [
            ("/Applications/MeatFirewall.app/Contents/MacOS/meatfirewall", false),
            (
                "/Users/a/Applications/MeatFirewall.app/Contents/MacOS/meatfirewall",
                false,
            ),
            (
                "/Volumes/MeatFirewall/MeatFirewall.app/Contents/MacOS/meatfirewall",
                true,
            ),
            (
                "/private/var/folders/x/T/AppTranslocation/1-2/d/MeatFirewall.app/Contents/MacOS/meatfirewall",
                true,
            ),
        ] {
            assert_eq!(cannot_replace(Path::new(path)), stuck, "{path}");
        }
    }

    #[test]
    fn the_status_has_the_names_the_window_reads() {
        let status = UpdateStatus {
            supported: true,
            current: "0.1.0".into(),
            ready: Some("0.2.0".into()),
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({ "supported": true, "current": "0.1.0", "ready": "0.2.0" })
        );
    }
}
