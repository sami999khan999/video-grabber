//! Self-update (tauri-plugin-updater): the feed on the website first, GitHub's copy as the
//! fallback (endpoints in tauri.conf.json; the website can pause updates). Checked a minute after start and
//! every 12 hours; an update is installed only while nothing downloads, then the app restarts
//! (the queue is saved first and picks up where it was).

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

const FIRST_CHECK: Duration = Duration::from_secs(60);
const EVERY: Duration = Duration::from_secs(12 * 3600);
const BUSY_RETRY: Duration = Duration::from_secs(30 * 60);

/// Can this copy update itself? Debug builds and .deb installs (the package manager's job) can't.
fn updatable() -> bool {
    if cfg!(debug_assertions) || std::env::var_os("VG_NO_UPDATE").is_some() {
        return false;
    }
    if cfg!(target_os = "linux") {
        return std::env::var_os("APPIMAGE").is_some();
    }
    true
}

fn busy(engine: &engine::Engine) -> bool {
    let (_, jobs) = engine.manager.snapshot();
    jobs.iter().any(|j| {
        matches!(
            j.get("status").and_then(Value::as_str),
            Some("starting" | "downloading" | "processing" | "merging")
        )
    })
}

pub fn spawn(app: AppHandle, engine: Arc<engine::Engine>) {
    if !updatable() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            let wait = match check(&app, &engine).await {
                Ok(true) => return, // restarting
                Ok(false) => EVERY,
                Err(Busy) => BUSY_RETRY,
            };
            tokio::time::sleep(wait).await;
        }
    });
}

struct Busy;

async fn check(app: &AppHandle, engine: &engine::Engine) -> Result<bool, Busy> {
    let update = match app.updater().map_err(|e| e.to_string()) {
        Ok(updater) => match updater.check().await {
            Ok(update) => update,
            Err(e) => {
                tracing::info!("Update check failed: {e}");
                return Ok(false);
            }
        },
        Err(e) => {
            tracing::warn!("No updater: {e}");
            return Ok(false);
        }
    };
    let Some(update) = update else { return Ok(false) };
    if busy(engine) {
        tracing::info!("Video Grabber {} is out; waiting for the downloads to finish", update.version);
        return Err(Busy);
    }
    tracing::info!("Updating to Video Grabber {}", update.version);
    if let Err(e) = update.download_and_install(|_, _| {}, || {}).await {
        tracing::warn!("Update failed: {e}");
        return Ok(false);
    }
    crate::notify::updated(&update.version);
    engine.manager.save_now();
    app.restart();
}
