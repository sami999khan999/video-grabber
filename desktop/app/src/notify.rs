//! System notifications: a download done (with "Open folder" / "Open file") or failed, and the
//! clipboard's offer. Buttons in notifications work where the desktop supports them (Linux); on
//! Windows a toast just tells, and the tray's "Grab the copied link" does the rest.

use std::path::PathBuf;
use std::sync::Arc;

use engine::jobs::Event;
use serde_json::Value;
use tauri::AppHandle;
use tokio::sync::broadcast::error::RecvError;

const APP_NAME: &str = "Video Grabber";

pub fn spawn(app: AppHandle, running: Arc<engine::Engine>) {
    let mut events = running.manager.events.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match events.recv().await {
                Ok(Event::Done(job)) => {
                    let path = job_id(&job).and_then(|id| running.manager.get(&id)).and_then(|j| j.filepath);
                    done(&app, &job, path);
                }
                Ok(Event::Failed(job)) => failed(&job),
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            }
        }
    });
}

fn job_id(job: &Value) -> Option<String> {
    job.get("id").and_then(Value::as_str).map(str::to_string)
}

fn title_of(job: &Value) -> String {
    let title = job.get("title").and_then(Value::as_str).unwrap_or("");
    if title.is_empty() {
        job.get("url").and_then(Value::as_str).unwrap_or("").to_string()
    } else {
        title.to_string()
    }
}

fn base() -> notify_rust::Notification {
    let mut n = notify_rust::Notification::new();
    n.appname(APP_NAME);
    #[cfg(windows)]
    n.app_id("com.videograbber.app");
    #[cfg(all(unix, not(target_os = "macos")))]
    n.icon("video-grabber");
    n
}

fn done(app: &AppHandle, job: &Value, path: Option<PathBuf>) {
    let mut body = title_of(job);
    if let Some(notice) = job.get("notice").and_then(Value::as_str).filter(|n| !n.is_empty()) {
        body = format!("{body}\n{notice}");
    }
    let mut n = base();
    n.summary("Downloaded").body(&body);
    show(n, path.map(|p| (p, app.clone())), |action, (path, _app)| match action {
        "folder" => {
            let _ = opener::reveal(path);
        }
        "file" | "default" => {
            let _ = engine::util::open(path);
        }
        _ => {}
    }, &[("default", "Open"), ("folder", "Open folder"), ("file", "Open file")]);
}

fn failed(job: &Value) {
    let error = job.get("error").and_then(Value::as_str).unwrap_or("");
    let mut n = base();
    n.summary("Download failed").body(&format!("{}\n{error}", title_of(job)));
    let _ = n.show();
}

/// Just updated itself (the restart follows)
pub fn updated(version: &str) {
    let mut n = base();
    n.summary("Video Grabber updated").body(&format!("Now on {version}. Restarting; downloads pick up where they were."));
    let _ = n.show();
}

/// The clipboard's offer: a click opens the window at the link
pub fn offer(app: &AppHandle, link: &str) {
    let mut n = base();
    n.summary("Download this link?").body(link);
    show(n, Some((link.to_string(), app.clone())), |action, (link, app)| {
        if action == "default" || action == "grab" {
            crate::show(app, Some(link));
        }
    }, &[("default", "Download"), ("grab", "Download")]);
}

/// Show a notification; with buttons, wait for the click on a thread of its own
fn show<T: Send + 'static>(
    n: notify_rust::Notification,
    context: Option<T>,
    on_action: fn(&str, &T),
    actions: &[(&str, &str)],
) {
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(context) = context {
        let mut n = n;
        for (id, label) in actions {
            n.action(id, label);
        }
        std::thread::spawn(move || match n.show() {
            Ok(handle) => handle.wait_for_action(|action| on_action(action, &context)),
            Err(e) => tracing::warn!("Couldn't show a notification: {e}"),
        });
        return;
    }
    let _ = (context, on_action, actions);
    if let Err(e) = n.show() {
        tracing::warn!("Couldn't show a notification: {e}");
    }
}
