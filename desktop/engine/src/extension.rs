//! The browser extension: whether it has been in touch, and the website's signed link to get it.
//!
//! Any request from an extension page (`chrome-extension://…`, `moz-extension://…`) counts as
//! "seen", as does its hello at browser start. The time is kept in `extension.json` so the app
//! stops offering the extension once it's in.
//!
//! The website hands the extension out only through a short-lived signed link; the engine asks for
//! one (`POST <site>/api/extension/link`) and the app opens it in the browser.

use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use crate::config;

/// The website (VG_SITE overrides it, e.g. `http://localhost:8787` while working on the site)
pub const SITE: &str = "https://video-grabber.prodigycorp.workers.dev";

/// Write the time down at most this often (seconds); requests come in all the time
const REFRESH: i64 = 3600;

/// When an extension was last in touch (unix seconds); -1 until the file is read
static SEEN: AtomicI64 = AtomicI64::new(-1);

fn file() -> std::path::PathBuf {
    config::get().data_dir.join("extension.json")
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn load() -> i64 {
    let seen = SEEN.load(Ordering::Relaxed);
    if seen >= 0 {
        return seen;
    }
    let read = std::fs::read(file())
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("seen_at").and_then(Value::as_i64))
        .unwrap_or(0);
    // Another thread may have noted it meanwhile: keep the newer
    SEEN.fetch_max(read, Ordering::Relaxed).max(read)
}

/// When an extension was last in touch, if ever
pub fn seen_at() -> Option<i64> {
    Some(load()).filter(|&t| t > 0)
}

/// An extension is in touch
pub fn note() {
    let last = load();
    let now = now();
    if now - last < REFRESH {
        return;
    }
    SEEN.store(now, Ordering::Relaxed);
    let path = file();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = std::fs::write(&path, json!({ "seen_at": now }).to_string()) {
        tracing::warn!("Couldn't note the extension: {e}");
    }
}

fn site() -> String {
    std::env::var("VG_SITE").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| SITE.into()).trim_end_matches('/').to_string()
}

/// A signed link to the extension's download page, from the website
pub async fn link(from: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("video-grabber-desktop/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let offline = "Couldn't reach the Video Grabber website. Check the internet connection and try again.";
    let res = client
        .post(format!("{}/api/extension/link", site()))
        .json(&json!({ "from": from, "version": env!("CARGO_PKG_VERSION") }))
        .send()
        .await
        .map_err(|e| {
            tracing::warn!("Extension link: {e}");
            offline.to_string()
        })?;
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    match body.get("url").and_then(Value::as_str) {
        // Only ever the website's own page: the app opens it in the browser
        Some(url) if status.is_success() && url.starts_with(&format!("{}/", site())) => Ok(url.to_string()),
        _ => Err(body.get("error").and_then(Value::as_str).map(String::from).unwrap_or_else(|| {
            tracing::warn!("Extension link: the website answered {status}");
            offline.to_string()
        })),
    }
}
