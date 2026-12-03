//! The segmented downloader against an in-process file server that supports ranges and can be
//! "unplugged" partway: the download must pick up where it stopped and produce the exact file.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

const SIZE: usize = 24 * 1024 * 1024;

#[derive(Clone)]
struct Files {
    data: Arc<Vec<u8>>,
    broken: Arc<AtomicBool>,
}

async fn file(State(f): State<Files>, headers: HeaderMap) -> Response {
    if f.broken.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(|r| r.strip_prefix("bytes="));
    let (start, end) = match range.and_then(|r| r.split_once('-')) {
        Some((a, b)) => (a.parse().unwrap_or(0), if b.is_empty() { SIZE - 1 } else { b.parse().unwrap() }),
        None => (0, SIZE - 1),
    };
    let (data, broken) = (f.data.clone(), f.broken.clone());
    let stream = async_stream::stream! {
        let mut at = start;
        while at <= end {
            if broken.load(Ordering::SeqCst) {
                yield Err(std::io::Error::other("unplugged"));
                return;
            }
            let to = (at + 64 * 1024).min(end + 1);
            yield Ok(Bytes::copy_from_slice(&data[at..to]));
            at = to;
            // ~1.6 MB/s per connection, so the test has time to pull the plug
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let mut res = Response::new(Body::from_stream(stream));
    *res.status_mut() = if range.is_some() { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
    let h = res.headers_mut();
    h.insert(header::CONTENT_LENGTH, (end + 1 - start).into());
    h.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    h.insert(header::CONTENT_DISPOSITION, "attachment; filename=\"archive.zip\"".parse().unwrap());
    if range.is_some() {
        h.insert(header::CONTENT_RANGE, format!("bytes {start}-{end}/{SIZE}").parse().unwrap());
    }
    res
}

async fn api(port: u16, method: &str, path: &str, body: Option<Value>) -> Value {
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/api{path}");
    let mut req = if method == "POST" { client.post(url) } else { client.get(url) };
    if let Some(b) = body {
        req = req.json(&b);
    }
    req.send().await.unwrap().json().await.unwrap_or(Value::Null)
}

async fn job(port: u16, id: &str) -> Value {
    let jobs = api(port, "GET", "/jobs/", None).await;
    jobs["jobs"].as_array().unwrap().iter().find(|j| j["id"] == id).cloned().unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn segmented_download_survives_a_broken_server() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = engine::config::Config::from_env();
    cfg.data_dir = dir.path().join("data");
    cfg.port = 0;
    cfg.polite = false;
    engine::config::init(cfg);

    // Every 8 bytes hold their own offset, so misplaced data says where it came from
    let data: Vec<u8> = (0..SIZE / 8).flat_map(|i| ((i * 8) as u64).to_le_bytes()).collect();
    let files = Files { data: Arc::new(data), broken: Arc::new(AtomicBool::new(false)) };
    let app = Router::new().route("/archive", get(file)).with_state(files.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let file_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let engine = engine::start(engine::Options { install_tools: false, hooks: None }).await.unwrap();
    let port = engine.port;
    let out = dir.path().join("out");
    let folders: serde_json::Map<String, Value> =
        engine::files::CATEGORIES.iter().map(|c| (c.to_string(), json!(out.join(c).to_string_lossy()))).collect();
    api(port, "POST", "/settings/", Some(json!({"folders": folders}))).await;

    let created = api(port, "POST", "/jobs/", Some(json!({"items": [{"url": format!("http://127.0.0.1:{file_port}/archive"), "mode": "direct"}]}))).await;
    let id = created["jobs"][0]["id"].as_str().unwrap().to_string();

    // Let it get going, then pause: the partial file and its sidecar stay
    loop {
        let j = job(port, &id).await;
        if j["downloaded_bytes"].as_u64().unwrap_or(0) > 4 * 1024 * 1024 {
            assert!(j["stage"].as_str().unwrap().ends_with("connections"), "{j}");
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    api(port, "POST", &format!("/jobs/{id}/pause/"), None).await;
    let started = std::time::Instant::now();
    while job(port, &id).await["status"] != "paused" {
        assert!(started.elapsed() < Duration::from_secs(3), "pausing took too long");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // The work folder is picked before the server names the file, so it may sit in another category
    let work = engine::files::CATEGORIES.iter().map(|c| out.join(c).join(".vg-work").join(&id)).find(|p| p.exists()).expect("no work folder");
    assert!(work.join("download.vgpart.json").is_file());
    let paused_at = job(port, &id).await["downloaded_bytes"].as_u64().unwrap();

    // Resume, then unplug the server halfway for a few seconds: the connections retry
    api(port, "POST", &format!("/jobs/{id}/resume/"), None).await;
    loop {
        let j = job(port, &id).await;
        if j["downloaded_bytes"].as_u64().unwrap_or(0) > SIZE as u64 / 2 {
            assert!(j["downloaded_bytes"].as_u64().unwrap() >= paused_at, "resumed from the start");
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    files.broken.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(3)).await;
    files.broken.store(false, Ordering::SeqCst);

    let started = std::time::Instant::now();
    let done = loop {
        let j = job(port, &id).await;
        match j["status"].as_str().unwrap() {
            "done" => break j,
            "error" | "cancelled" => panic!("download failed: {j}"),
            _ => {}
        }
        assert!(started.elapsed() < Duration::from_secs(60), "never finished: {j}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(done["filename"], "archive.zip");
    assert_eq!(done["category"], "compressed");
    let saved = std::fs::read(out.join("compressed").join("archive.zip")).unwrap();
    assert_eq!(saved.len(), SIZE);
    if let Some(at) = saved.iter().zip(files.data.iter()).position(|(a, b)| a != b) {
        let bad = saved.iter().zip(files.data.iter()).filter(|(a, b)| a != b).count();
        let word = at / 8 * 8;
        let came_from = u64::from_le_bytes(saved[word..word + 8].try_into().unwrap());
        panic!("the file differs from the original at byte {at}; {bad} bytes differ; the data there came from byte {came_from}");
    }
    assert!(!work.exists(), "the work folder was left behind");
}
