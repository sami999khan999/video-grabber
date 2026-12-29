//! The HTTP API: every route of backend/apps/downloader/urls.py with the same shapes, plus what
//! only the desktop app does. Bound to 127.0.0.1; other hosts, other websites and simple
//! cross-site form posts are turned away.

use std::convert::Infallible;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{FromRequest, Multipart, Path as UrlPath, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::jobs::{Manager, NewJob, FINISHED};
use crate::settings::Store;
use crate::{config, cookies, extension, files, info, organize, thumbs, tools, util, web, ytdlp};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const FEATURES: [&str; 5] = ["direct", "reveal", "schedule", "folders", "catch"];

/// What the shell around the engine (the Tauri app, or nothing) can do
pub trait Hooks: Send + Sync {
    /// Bring the app window up, at the wall with `url` filled in when given
    fn show_window(&self, url: Option<String>);
    /// Let the app window fill the screen, or give it its size back
    fn fullscreen(&self, _on: bool) {}
}

/// Without a window: open the wall in the browser
pub struct BrowserHooks {
    pub port: u16,
}

impl Hooks for BrowserHooks {
    fn show_window(&self, url: Option<String>) {
        let mut page = format!("http://127.0.0.1:{}/", self.port);
        if let Some(url) = url {
            page.push_str(&format!("?url={}", percent_encoding::utf8_percent_encode(&url, percent_encoding::NON_ALPHANUMERIC)));
        }
        let _ = util::open(page);
    }
}

#[derive(Clone)]
pub struct AppState {
    pub manager: Arc<Manager>,
    pub settings: Arc<Store>,
    pub hooks: Arc<dyn Hooks>,
}

// --- errors ---------------------------------------------------------------------

/// Views answer { "error": "..." }
fn err(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error": message.into()}))).into_response()
}

/// The DRF exception handler's shape: { ok, error: { status_code, code, details, fields }, context }
fn drf_err(status: StatusCode, code: &str, details: String, path: &str, method: &Method) -> Response {
    let body = json!({
        "ok": false,
        "error": {"status_code": status.as_u16(), "code": code, "details": details, "fields": null},
        "context": {"path": path, "timestamp": chrono::Local::now().to_rfc3339(), "method": method.as_str(), "handler": null},
    });
    (status, Json(body)).into_response()
}

fn not_found_job() -> Response {
    err(StatusCode::NOT_FOUND, "Job not found.")
}

// --- request bodies -------------------------------------------------------------

/// request.data: a JSON object or multipart fields; files come separately
struct Data {
    fields: Value,
    files: Vec<(String, Bytes)>,
}

impl Data {
    fn get(&self, key: &str) -> Option<&Value> {
        self.fields.get(key).filter(|v| !v.is_null())
    }
}

impl<S: Send + Sync> FromRequest<S> for Data {
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let (path, method) = (full_path(&req), req.method().clone());
        let content_type = req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
        if content_type.starts_with("multipart/form-data") {
            let mut multipart = Multipart::from_request(req, state)
                .await
                .map_err(|e| drf_err(StatusCode::BAD_REQUEST, "parse_error", format!("Multipart form parse error - {e}"), &path, &method))?;
            let mut fields = Map::new();
            let mut files = vec![];
            while let Ok(Some(field)) = multipart.next_field().await {
                let name = field.name().unwrap_or("").to_string();
                let is_file = field.file_name().is_some();
                let Ok(data) = field.bytes().await else { break };
                if is_file {
                    files.push((name, data));
                } else {
                    fields.insert(name, Value::String(String::from_utf8_lossy(&data).into_owned()));
                }
            }
            return Ok(Data { fields: Value::Object(fields), files });
        }
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(|e| drf_err(StatusCode::BAD_REQUEST, "parse_error", e.to_string(), &path, &method))?;
        if bytes.is_empty() {
            return Ok(Data { fields: json!({}), files: vec![] });
        }
        // Only JSON (or multipart): either one makes a browser ask first (CORS preflight), so
        // another website can't fire a plain form post at the app
        if !content_type.starts_with("application/json") {
            let shown = content_type.split(';').next().unwrap_or("").to_string();
            return Err(drf_err(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "unsupported_media_type",
                format!("Unsupported media type \"{shown}\" in request."),
                &path,
                &method,
            ));
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|e| drf_err(StatusCode::BAD_REQUEST, "parse_error", format!("JSON parse error - {e}"), &path, &method))?;
        Ok(Data { fields: if value.is_object() { value } else { json!({}) }, files: vec![] })
    }
}

fn str_field(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from)
}

/// A login sent with one request (cookies.txt text), checked; None when absent
fn request_cookies(data: &Value) -> Result<Option<String>, String> {
    match data.get("cookies") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) => cookies::parse_cookie_text(s.as_bytes()).map(|(t, _)| Some(t)),
        _ => Err("cookies must be the text of a cookies.txt file.".into()),
    }
}

// --- views ----------------------------------------------------------------------

async fn status(State(st): State<AppState>) -> Response {
    let cfg = config::get();
    Json(json!({
        "max_parallel": cfg.max_parallel,
        "polite": cfg.polite,
        "per_site_parallel": if cfg.polite { json!(cfg.per_site_parallel) } else { Value::Null },
        "cookies": cookies::source(),
        "cookies_detail": cookies::detail(),
        "speed_limit_kbps": st.settings.speed_limit(),
        "app": "desktop",
        "version": VERSION,
        "features": FEATURES,
        "saves_to_disk": true,
        "tools_ready": tools::ready(),
        // The page offers the extension until one has been in touch
        "extension_seen": extension::seen_at().is_some(),
    }))
    .into_response()
}

async fn settings_get(State(st): State<AppState>) -> Response {
    Json(st.settings.to_json()).into_response()
}

async fn settings_post(State(st): State<AppState>, data: Data) -> Response {
    match st.settings.update(&data.fields) {
        Ok(s) => Json(json!(s)).into_response(),
        Err(msg) => err(StatusCode::BAD_REQUEST, msg),
    }
}

async fn cookies_post(data: Data) -> Response {
    let content: Vec<u8> = match data.files.iter().find(|(name, _)| name == "file") {
        Some((_, bytes)) => bytes.to_vec(),
        None => data.get("content").and_then(Value::as_str).unwrap_or("").as_bytes().to_vec(),
    };
    if content.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Send a cookies.txt file.");
    }
    let origin = str_field(data.get("origin")).unwrap_or_else(|| "file".into());
    match cookies::save_uploaded(&content, &origin) {
        Ok(count) => (
            StatusCode::CREATED,
            Json(json!({"cookies": cookies::source(), "count": count, "cookies_detail": cookies::detail()})),
        )
            .into_response(),
        Err(msg) => err(StatusCode::BAD_REQUEST, msg),
    }
}

async fn cookies_delete() -> Response {
    cookies::delete_uploaded();
    Json(json!({"cookies": cookies::source()})).into_response()
}

async fn info_post(data: Data) -> Response {
    let Some(url) = str_field(data.get("url")) else {
        return err(StatusCode::BAD_REQUEST, "URL is required.");
    };
    let result = async {
        // The extension may pass the page's headers and (if the user allows it) their login
        let cookie_text = request_cookies(&data.fields)?;
        let start = match data.get("start") {
            Some(Value::Number(n)) => n.as_f64().map(|f| f.trunc() as i64),
            Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
            Some(Value::Bool(b)) => Some(*b as i64),
            _ => None,
        }
        .filter(|n| *n != 0)
        .unwrap_or(1)
        .max(1) as u64;
        let headers = ytdlp::clean_headers(data.get("headers"));
        info::extract_video_info(&url, &headers, cookie_text.as_deref(), start).await
    }
    .await;
    match result {
        Ok(info) => Json(info).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, ytdlp::clean_error(&e)),
    }
}

async fn jobs_get(State(st): State<AppState>) -> Response {
    let (_, jobs) = st.manager.snapshot();
    Json(json!({"jobs": jobs, "speed": st.manager.speed()})).into_response()
}

async fn jobs_post(State(st): State<AppState>, data: Data) -> Response {
    let Some(items) = data.get("items").and_then(Value::as_array).filter(|i| !i.is_empty()) else {
        return err(StatusCode::BAD_REQUEST, "items must be a non-empty list.");
    };
    let mut new = vec![];
    for item in items {
        let Some(url) = item.as_object().and_then(|_| str_field(item.get("url"))) else {
            return err(StatusCode::BAD_REQUEST, "Every item needs a url.");
        };
        let cookie_text = match request_cookies(item) {
            Ok(c) => c,
            Err(msg) => return err(StatusCode::BAD_REQUEST, msg),
        };
        let mode = str_field(item.get("mode"));
        if mode.as_deref() == Some("direct") && !(url.starts_with("http://") || url.starts_with("https://")) {
            return err(StatusCode::BAD_REQUEST, "A direct download needs an http(s) link.");
        }
        new.push(NewJob {
            url,
            format_id: str_field(item.get("format_id")),
            label: str_field(item.get("label")),
            title: str_field(item.get("title")),
            thumbnail: str_field(item.get("thumbnail")),
            group: str_field(item.get("group")),
            headers: ytdlp::clean_headers(item.get("headers")),
            cookie_text,
            mode,
            filename: str_field(item.get("filename")),
            size: item.get("size").and_then(Value::as_f64).filter(|s| *s > 0.0).map(|s| s as u64),
            start_at: item.get("start_at").and_then(Value::as_f64),
        });
    }
    let jobs = st.manager.create(new);
    (StatusCode::CREATED, Json(json!({"jobs": jobs}))).into_response()
}

async fn job_delete(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    if !st.manager.remove(&id) {
        return not_found_job();
    }
    StatusCode::NO_CONTENT.into_response()
}

fn job_or_404(job: Option<Value>) -> Response {
    match job {
        Some(j) => Json(j).into_response(),
        None => not_found_job(),
    }
}

async fn job_cancel(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    job_or_404(st.manager.cancel(&id))
}

async fn job_pause(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    job_or_404(st.manager.pause(&id))
}

async fn job_stop(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    job_or_404(st.manager.stop_recording(&id))
}

async fn job_resume(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    job_or_404(st.manager.resume(&id))
}

async fn job_priority(State(st): State<AppState>, UrlPath(id): UrlPath<String>, data: Data) -> Response {
    // Only a JSON false turns it off
    let on = data.fields.get("on") != Some(&Value::Bool(false));
    job_or_404(st.manager.prioritize(&id, on))
}

async fn job_retry(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    let Some(job) = st.manager.get(&id) else { return not_found_job() };
    if !FINISHED.contains(&job.status.as_str()) {
        return err(StatusCode::BAD_REQUEST, "Job is still running.");
    }
    match st.manager.retry(&id) {
        Some(j) => (StatusCode::CREATED, Json(j)).into_response(),
        None => not_found_job(),
    }
}

async fn jobs_clear(State(st): State<AppState>, data: Data) -> Response {
    let everything = data.fields.get("all") == Some(&Value::Bool(true));
    Json(json!({"removed": st.manager.clear(everything)})).into_response()
}

async fn jobs_pause_all(State(st): State<AppState>) -> Response {
    st.manager.pause_all();
    Json(json!({"ok": true})).into_response()
}

async fn jobs_resume_all(State(st): State<AppState>) -> Response {
    st.manager.resume_all();
    Json(json!({"ok": true})).into_response()
}

/// Django's content_disposition(): plain ASCII names quoted, others RFC 5987-encoded
pub fn content_disposition(filename: &str) -> String {
    if filename.is_ascii() {
        format!("attachment; filename=\"{}\"", filename.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        const SAFE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC.remove(b'_').remove(b'.').remove(b'-').remove(b'~').remove(b'/');
        format!("attachment; filename*=utf-8''{}", percent_encoding::utf8_percent_encode(filename, SAFE))
    }
}

async fn job_file(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    let job = st.manager.get(&id);
    let Some((path, name)) = job
        .filter(|j| j.status == "done")
        .and_then(|j| Some((j.filepath.clone()?, j.filename.clone().unwrap_or_default())))
        .filter(|(p, _)| p.is_file())
    else {
        return (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/html; charset=utf-8")], "<h1>Not Found</h1><p>File not available.</p>").into_response();
    };
    let Ok(file) = tokio::fs::File::open(&path).await else {
        return (StatusCode::NOT_FOUND, "File not available.").into_response();
    };
    let len = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let stream = tokio_util::io::ReaderStream::new(file);
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, len)
        .header(header::CONTENT_DISPOSITION, content_disposition(&name))
        .body(Body::from_stream(stream))
        .unwrap()
}

/// Server-Sent Events with the full job list whenever it changes (at most ~4 times a second),
/// plus a keep-alive ping every 15 s
async fn job_stream(State(st): State<AppState>) -> Response {
    let manager = st.manager.clone();
    let stream = async_stream::stream! {
        yield Ok::<_, Infallible>(Bytes::from_static(b"retry: 2000\n\n"));
        let mut rx = manager.subscribe();
        let mut seen: Option<u64> = None;
        loop {
            let (version, jobs) = manager.snapshot();
            if seen != Some(version) {
                seen = Some(version);
                rx.borrow_and_update();
                let data = json!({"jobs": jobs, "speed": manager.speed()});
                yield Ok(Bytes::from(format!("data: {data}\n\n")));
                tokio::time::sleep(Duration::from_millis(250)).await;
                continue;
            }
            match tokio::time::timeout(Duration::from_secs(15), rx.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => break,
                Err(_) => yield Ok(Bytes::from_static(b": ping\n\n")),
            }
        }
    };
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("X-Accel-Buffering", "no")
        .body(Body::from_stream(stream))
        .unwrap()
}

/// Open the system file manager with the finished file selected
async fn job_reveal(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    let Some(job) = st.manager.get(&id) else { return not_found_job() };
    let target = job.filepath.filter(|p| p.exists()).or_else(|| Some(job.workdir.clone()).filter(|p| p.exists()));
    let target = target.unwrap_or_else(|| std::path::PathBuf::from(st.settings.get().folders.get(&job.category)));
    let _ = std::fs::create_dir_all(if target.is_dir() { &target } else { target.parent().unwrap_or(&target) });
    let result = tokio::task::spawn_blocking(move || if target.is_file() { opener::reveal(&target).map_err(|e| e.to_string()) } else { util::open(&target) }).await;
    match result {
        Ok(Ok(())) => Json(json!({"ok": true})).into_response(),
        Ok(Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, format!("Couldn't open the folder: {e}")),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Open the page a download came from in the browser (the app's window can't open tabs)
async fn job_source(State(st): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    let Some(job) = st.manager.get(&id) else { return not_found_job() };
    let url = job.url.clone();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return err(StatusCode::BAD_REQUEST, "That download has no web page to open.");
    }
    match tokio::task::spawn_blocking(move || util::open(url)).await {
        Ok(Ok(())) => Json(json!({"ok": true})).into_response(),
        Ok(Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, format!("Couldn't open the page: {e}")),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Open the folder of a category (the "Open folder" in menus and notifications)
async fn open_folder(State(st): State<AppState>, data: Data) -> Response {
    let category = str_field(data.get("category")).unwrap_or_else(|| "video".into());
    let dir = std::path::PathBuf::from(st.settings.get().folders.get(&category));
    let _ = std::fs::create_dir_all(&dir);
    match tokio::task::spawn_blocking(move || util::open(dir)).await {
        Ok(Ok(())) => Json(json!({"ok": true})).into_response(),
        _ => err(StatusCode::INTERNAL_SERVER_ERROR, "Couldn't open the folder."),
    }
}

/// The files in the download folders, as they are on disk
async fn files_get(State(st): State<AppState>) -> Response {
    let folders = st.settings.get().folders;
    let list = tokio::task::spawn_blocking(move || {
        files::CATEGORIES.map(|c| {
            let dir = folders.get(c);
            json!({"category": c, "path": dir, "entries": files::listing(std::path::Path::new(dir), 5, &mut 2000)})
        })
    });
    match list.await {
        Ok(folders) => Json(json!({"folders": folders})).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(serde::Deserialize)]
struct Place {
    category: String,
    path: String,
}

/// What the Saved view can do with files. `name` in the answer is what it ended up being called
#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum FileChange {
    Folder { at: Place, name: String },
    Rename { item: Place, name: String },
    Move { items: Vec<Place>, to: Place },
    Copy { items: Vec<Place>, to: Place },
    Trash { items: Vec<Place> },
}

async fn files_change(State(st): State<AppState>, data: Data) -> Response {
    let Ok(change) = serde_json::from_value::<FileChange>(data.fields) else {
        return err(StatusCode::BAD_REQUEST, "Unknown change.");
    };
    let folders = st.settings.get().folders;
    let work = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
        let root = |p: &Place| std::path::PathBuf::from(folders.get(&p.category));
        let item = |p: &Place| organize::item(&root(p), &p.path);
        let folder = |p: &Place| organize::folder(&root(p), &p.path);
        match change {
            FileChange::Folder { at, name } => organize::new_folder(&folder(&at)?, &name).map(Some),
            FileChange::Rename { item: p, name } => organize::rename(&item(&p)?, &name).map(Some),
            FileChange::Move { items, to } => {
                let to = folder(&to)?;
                items.iter().try_for_each(|p| organize::transfer(&item(p)?, &to, false)).map(|_| None)
            }
            FileChange::Copy { items, to } => {
                let to = folder(&to)?;
                items.iter().try_for_each(|p| organize::transfer(&item(p)?, &to, true)).map(|_| None)
            }
            FileChange::Trash { items } => items.iter().try_for_each(|p| organize::to_trash(&item(p)?)).map(|_| None),
        }
    });
    match work.await {
        Ok(Ok(name)) => Json(json!({"ok": true, "name": name})).into_response(),
        Ok(Err(msg)) => err(StatusCode::BAD_REQUEST, msg),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(serde::Deserialize)]
struct FileQuery {
    category: String,
    path: String,
}

/// A picture of a downloaded file
async fn files_thumb(State(st): State<AppState>, Query(q): Query<FileQuery>) -> Response {
    let root = std::path::PathBuf::from(st.settings.get().folders.get(&q.category));
    let file = files::inside(&root, &q.path).filter(|p| p.is_file() && files::is_media(p));
    let picture = match file {
        Some(file) => thumbs::get(&file).await,
        None => None,
    };
    match picture.and_then(|p| std::fs::read(p).ok()) {
        // The address changes with the file, so it can be kept
        Some(data) => ([(header::CONTENT_TYPE, "image/jpeg"), (header::CACHE_CONTROL, "private, max-age=604800")], data).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// A downloaded file for the page's own player, in the parts it asks for
async fn files_media(State(st): State<AppState>, Query(q): Query<FileQuery>, req: Request) -> Response {
    let root = std::path::PathBuf::from(st.settings.get().folders.get(&q.category));
    let Some(file) = files::inside(&root, &q.path).filter(|p| p.is_file() && files::is_media(p)) else {
        return err(StatusCode::NOT_FOUND, "That file isn't there any more.");
    };
    match tower_http::services::ServeFile::new(file).try_call(req).await {
        Ok(res) => res.map(Body::new).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Play a downloaded file or open a subfolder; `reveal` selects it in the file manager instead
async fn files_open(State(st): State<AppState>, data: Data) -> Response {
    let category = str_field(data.get("category")).unwrap_or_else(|| "video".into());
    let path = str_field(data.get("path")).unwrap_or_default();
    let root = std::path::PathBuf::from(st.settings.get().folders.get(&category));
    let Some(target) = files::inside(&root, &path) else {
        return err(StatusCode::NOT_FOUND, "That file isn't there any more.");
    };
    // Only folders and media are opened: anything else could be a program
    let reveal = data.get("reveal") == Some(&Value::Bool(true)) || !(target.is_dir() || files::is_media(&target));
    match tokio::task::spawn_blocking(move || if reveal { opener::reveal(target).map_err(|e| e.to_string()) } else { util::open(target) }).await {
        Ok(Ok(())) => Json(json!({"ok": true})).into_response(),
        _ => err(StatusCode::INTERNAL_SERVER_ERROR, "Couldn't open it."),
    }
}

async fn app_show(State(st): State<AppState>, data: Data) -> Response {
    st.hooks.show_window(str_field(data.get("url")));
    Json(json!({"ok": true})).into_response()
}

/// Whether the browser extension has been in touch, and when
async fn extension_get() -> Response {
    let seen_at = extension::seen_at();
    Json(json!({"seen": seen_at.is_some(), "seen_at": seen_at})).into_response()
}

/// The extension says hello when the browser starts or it's installed
async fn extension_hello() -> Response {
    extension::note();
    Json(json!({"ok": true})).into_response()
}

/// The website's signed link to get the extension; `open` opens it in the browser here
async fn extension_link(data: Data) -> Response {
    match extension::link("desktop").await {
        Ok(url) => {
            let opened = data.get("open") == Some(&Value::Bool(true)) && {
                let target = url.clone();
                matches!(tokio::task::spawn_blocking(move || util::open(target)).await, Ok(Ok(())))
            };
            Json(json!({"url": url, "opened": opened})).into_response()
        }
        Err(message) => err(StatusCode::BAD_GATEWAY, message),
    }
}

/// The player's full screen. WebKitGTK crashes when the page asks for it itself
async fn app_fullscreen(State(st): State<AppState>, data: Data) -> Response {
    st.hooks.fullscreen(data.get("on") == Some(&Value::Bool(true)));
    Json(json!({"ok": true})).into_response()
}

/// The system's folder picker; with a category the choice is saved as its folder
async fn pick_folder(State(st): State<AppState>, data: Data) -> Response {
    let category = str_field(data.get("category"));
    let current = category.as_deref().map(|c| st.settings.get().folders.get(c).to_string());
    let mut dialog = rfd::AsyncFileDialog::new().set_title("Choose a download folder");
    if let Some(dir) = current.as_ref().filter(|d| std::path::Path::new(d).is_dir()) {
        dialog = dialog.set_directory(dir);
    }
    let Some(picked) = dialog.pick_folder().await else {
        return Json(json!({"path": null})).into_response();
    };
    let path = picked.path().to_string_lossy().into_owned();
    if let Some(c) = category.filter(|c| files::CATEGORIES.contains(&c.as_str())) {
        if let Err(msg) = st.settings.update(&json!({"folders": {c: path}})) {
            return err(StatusCode::BAD_REQUEST, msg);
        }
    }
    Json(json!({"path": path, "settings": st.settings.to_json()})).into_response()
}

async fn tools_get() -> Response {
    Json(tools::status().await).into_response()
}

async fn tools_install(data: Data) -> Response {
    let all = data.fields.get("all") == Some(&Value::Bool(true));
    tokio::spawn(async move {
        if let Err(e) = tools::install(all).await {
            tracing::warn!("Installing the tools failed: {e}");
        }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    Json(tools::status().await).into_response()
}

async fn tools_update() -> Response {
    match tools::update_ytdlp().await {
        Ok(message) => Json(json!({"ok": true, "message": message, "tools": tools::status().await})).into_response(),
        Err(msg) => err(StatusCode::BAD_REQUEST, msg),
    }
}

/// The path as the client sent it (a nested router sees it without "/api")
fn full_path(req: &Request) -> String {
    req.extensions()
        .get::<axum::extract::OriginalUri>()
        .map(|u| u.0.path().to_string())
        .unwrap_or_else(|| req.uri().path().to_string())
}

async fn method_not_allowed(req: Request) -> Response {
    let (path, method) = (full_path(&req), req.method().clone());
    drf_err(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", format!("Method \"{method}\" not allowed."), &path, &method)
}

/// /api/... that matched nothing: Django's APPEND_SLASH for GETs, 404 otherwise
async fn api_fallback(req: Request) -> Response {
    let path = full_path(&req);
    if !path.ends_with('/') && (req.method() == Method::GET || req.method() == Method::HEAD) {
        let mut to = format!("{path}/");
        if let Some(q) = req.uri().query() {
            to.push('?');
            to.push_str(q);
        }
        return (StatusCode::MOVED_PERMANENTLY, [(header::LOCATION, to)]).into_response();
    }
    (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/html; charset=utf-8")], "<h1>Not Found</h1>").into_response()
}

// --- the guard: hosts, origins, CORS ----------------------------------------------

static EXTENSION_ORIGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(chrome-extension://[a-p]{32}|moz-extension://[0-9a-f-]{36})$").unwrap());

fn host_allowed(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else { return false };
    let name = if host.starts_with('[') {
        host.split(']').next().map(|h| format!("{h}]")).unwrap_or_default()
    } else {
        host.split(':').next().unwrap_or("").to_string()
    };
    matches!(name.to_lowercase().as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

pub fn origin_allowed(origin: &str) -> bool {
    let port = config::get().port;
    let own = [
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
        format!("http://[::1]:{port}"),
        "http://localhost:3000".into(),
        "http://127.0.0.1:3000".into(),
        // The Tauri window on Windows (WebView2) and Linux, should it ever load the UI itself
        "http://tauri.localhost".into(),
        "tauri://localhost".into(),
    ];
    own.iter().any(|o| o == origin) || EXTENSION_ORIGIN.is_match(origin)
}

async fn guard(req: Request, next: Next) -> Response {
    // DNS rebinding: a page on evil.example that resolves to 127.0.0.1 still says evil.example
    if !host_allowed(req.headers()) {
        return err(StatusCode::BAD_REQUEST, "This address isn't served here.");
    }
    let origin = req.headers().get(header::ORIGIN).and_then(|o| o.to_str().ok()).map(String::from);
    if let Some(origin) = &origin {
        if origin != "null" && !origin_allowed(origin) {
            return err(StatusCode::FORBIDDEN, "Only Video Grabber and its browser extension may use this.");
        }
        if origin == "null" && req.method() != Method::GET {
            return err(StatusCode::FORBIDDEN, "Only Video Grabber and its browser extension may use this.");
        }
        if EXTENSION_ORIGIN.is_match(origin) {
            extension::note();
        }
    }
    let preflight = req.method() == Method::OPTIONS && req.headers().contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let mut res = if preflight {
        let mut r = StatusCode::OK.into_response();
        let h = r.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("DELETE, GET, OPTIONS, PATCH, POST, PUT"));
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("accept, authorization, content-type, user-agent, x-csrftoken, x-requested-with"),
        );
        h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
        // Chrome's Private Network Access asks before a public page talks to localhost
        if req.headers().contains_key("access-control-request-private-network") {
            h.insert("access-control-allow-private-network", HeaderValue::from_static("true"));
        }
        r
    } else {
        next.run(req).await
    };
    if let Some(origin) = origin.filter(|o| o != "null") {
        let h = res.headers_mut();
        if let Ok(v) = HeaderValue::from_str(&origin) {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
        }
        h.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
        h.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static("Content-Disposition"));
        h.append(header::VARY, HeaderValue::from_static("origin"));
    }
    res
}

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/status/", get(status))
        .route("/settings/", get(settings_get).post(settings_post))
        .route("/cookies/", post(cookies_post).delete(cookies_delete))
        .route("/info/", post(info_post))
        .route("/jobs/", get(jobs_get).post(jobs_post))
        .route("/jobs/stream/", get(job_stream))
        .route("/jobs/clear/", post(jobs_clear))
        .route("/jobs/pause-all/", post(jobs_pause_all))
        .route("/jobs/resume-all/", post(jobs_resume_all))
        .route("/jobs/{id}/", delete(job_delete))
        .route("/jobs/{id}/cancel/", post(job_cancel))
        .route("/jobs/{id}/pause/", post(job_pause))
        .route("/jobs/{id}/stop/", post(job_stop))
        .route("/jobs/{id}/resume/", post(job_resume))
        .route("/jobs/{id}/priority/", post(job_priority))
        .route("/jobs/{id}/retry/", post(job_retry))
        .route("/jobs/{id}/file/", get(job_file))
        .route("/jobs/{id}/reveal/", post(job_reveal))
        .route("/jobs/{id}/source/", post(job_source))
        .route("/folders/open/", post(open_folder))
        .route("/files/", get(files_get))
        .route("/files/open/", post(files_open))
        .route("/files/thumb/", get(files_thumb))
        .route("/files/media/", get(files_media))
        .route("/files/change/", post(files_change))
        .route("/app/show/", post(app_show))
        .route("/app/fullscreen/", post(app_fullscreen))
        .route("/pick-folder/", post(pick_folder))
        .route("/tools/", get(tools_get))
        .route("/tools/install/", post(tools_install))
        .route("/tools/update/", post(tools_update))
        .route("/extension/", get(extension_get))
        .route("/extension/hello/", post(extension_hello))
        .route("/extension/link/", post(extension_link))
        .method_not_allowed_fallback(method_not_allowed)
        .fallback(api_fallback)
        .with_state(state);
    Router::new()
        .nest("/api", api)
        .fallback(web::serve)
        .layer(middleware::from_fn(guard))
        .layer(axum::extract::DefaultBodyLimit::max(4 * 1024 * 1024))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispositions() {
        assert_eq!(content_disposition("a \"b\".mp4"), "attachment; filename=\"a \\\"b\\\".mp4\"");
        assert_eq!(content_disposition("é.mp4"), "attachment; filename*=utf-8''%C3%A9.mp4");
    }

    #[test]
    fn origins() {
        assert!(origin_allowed("chrome-extension://abcdefghijklmnopabcdefghijklmnop"));
        assert!(origin_allowed("moz-extension://0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"));
        assert!(origin_allowed("http://127.0.0.1:7845"));
        assert!(!origin_allowed("https://evil.example"));
        assert!(!origin_allowed("chrome-extension://zzzz"));
    }
}
