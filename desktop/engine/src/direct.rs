//! Plain files (a detected MP4, a download the browser handed over) fetched over several
//! connections, IDM-style: the file is split into ranges, and a connection that finishes early
//! takes half of what another one still has to do. Progress is kept in a sidecar file, so a
//! download continues after a pause, a crash or a reboot.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_DISPOSITION, CONTENT_RANGE, RANGE};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

use crate::jobs::{Failure, Manager};
use crate::{config, files, proxy, util};

/// Don't split pieces smaller than this
const MIN_SPLIT: u64 = 2 * 1024 * 1024;
const RETRIES: u32 = 5;

pub fn connections() -> usize {
    std::env::var("DIRECT_CONNECTIONS").ok().and_then(|v| v.parse().ok()).unwrap_or(8usize).clamp(1, 16)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Segment {
    start: u64,
    /// Next byte to write
    pos: u64,
    /// One past the last byte
    end: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Sidecar {
    url: String,
    size: u64,
    name: String,
    segments: Vec<Segment>,
}

struct Shared {
    segments: Mutex<Vec<Segment>>,
}

impl Shared {
    fn done(&self) -> u64 {
        self.segments.lock().iter().map(|s| s.pos - s.start).sum()
    }

    /// Hand a free connection work: an untaken segment, or half of the biggest remainder
    fn take(&self, taken: &Mutex<Vec<bool>>) -> Option<usize> {
        let mut segs = self.segments.lock();
        let mut busy = taken.lock();
        if let Some(i) = (0..segs.len()).find(|i| !busy[*i] && segs[*i].pos < segs[*i].end) {
            busy[i] = true;
            return Some(i);
        }
        let (victim, remaining) = segs
            .iter()
            .enumerate()
            .filter(|(i, _)| busy[*i])
            .map(|(i, s)| (i, s.end.saturating_sub(s.pos)))
            .max_by_key(|(_, r)| *r)?;
        if remaining < MIN_SPLIT * 2 {
            return None;
        }
        let mid = segs[victim].pos + remaining / 2;
        let end = segs[victim].end;
        segs[victim].end = mid;
        segs.push(Segment { start: mid, pos: mid, end });
        busy.push(true);
        Some(segs.len() - 1)
    }
}

pub fn client() -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .user_agent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36");
    if config::get().force_ipv4 {
        builder = builder.local_address(std::net::IpAddr::from([0, 0, 0, 0]));
    }
    builder.build().map_err(|e| e.to_string())
}

/// The Cookie header for `url` out of a Netscape cookies.txt
pub fn cookie_header(cookie_text: &str, url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    let host = parsed.host_str()?.to_lowercase();
    let path = parsed.path();
    let secure = parsed.scheme() == "https";
    let mut pairs = vec![];
    for line in cookie_text.lines() {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 7 {
            continue;
        }
        let domain = f[0].trim_start_matches('.').to_lowercase();
        let domain_ok = host == domain || host.ends_with(&format!(".{domain}"));
        let path_ok = path.starts_with(f[2]);
        let secure_ok = secure || !f[3].eq_ignore_ascii_case("TRUE");
        if domain_ok && path_ok && secure_ok {
            pairs.push(format!("{}={}", f[5], f[6].trim_end_matches('\r')));
        }
    }
    (!pairs.is_empty()).then(|| pairs.join("; "))
}

pub fn headers_for(job_headers: &[(String, String)], cookie_text: Option<&str>, url: &str) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (k, v) in job_headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            map.insert(name, value);
        }
    }
    if let Some(cookie) = cookie_text.and_then(|t| cookie_header(t, url)) {
        if let Ok(v) = HeaderValue::from_str(&cookie) {
            map.insert(reqwest::header::COOKIE, v);
        }
    }
    map
}

/// The file name a server suggests (Content-Disposition), or the last part of the URL
pub fn name_from(headers: &HeaderMap, url: &str) -> String {
    if let Some(cd) = headers.get(CONTENT_DISPOSITION).and_then(|v| v.to_str().ok()) {
        // filename*=UTF-8''name wins over filename="name"
        for part in cd.split(';').map(str::trim) {
            if let Some(v) = part.strip_prefix("filename*=") {
                let v = v.trim_matches('"');
                let v = v.split_once("''").map_or(v, |(_, n)| n);
                let decoded = percent_encoding::percent_decode_str(v).decode_utf8_lossy().into_owned();
                if !decoded.is_empty() {
                    return files::safe_filename(&decoded);
                }
            }
        }
        for part in cd.split(';').map(str::trim) {
            if let Some(v) = part.strip_prefix("filename=") {
                let v = v.trim_matches('"');
                if !v.is_empty() {
                    return files::safe_filename(v);
                }
            }
        }
    }
    let last = url::Url::parse(url)
        .ok()
        .and_then(|u| u.path_segments().and_then(|mut s| s.next_back().map(String::from)))
        .unwrap_or_default();
    files::safe_filename(&percent_encoding::percent_decode_str(&last).decode_utf8_lossy())
}

/// "bytes 0-0/12345" -> 12345
fn total_from_range(headers: &HeaderMap) -> Option<u64> {
    headers.get(CONTENT_RANGE)?.to_str().ok()?.rsplit('/').next()?.trim().parse().ok()
}

fn sidecar_path(workdir: &Path) -> PathBuf {
    workdir.join("download.vgpart.json")
}

fn part_path(workdir: &Path) -> PathBuf {
    workdir.join("download.part")
}

fn save_sidecar(workdir: &Path, sidecar: &Sidecar) {
    if let Ok(data) = serde_json::to_vec(sidecar) {
        let _ = util::write_atomic(&sidecar_path(workdir), &data);
    }
}

pub async fn run(manager: Arc<Manager>, id: &str, cancel: &CancellationToken, link: Arc<proxy::Link>) -> Result<PathBuf, Failure> {
    let job = manager.get(id).ok_or(Failure::Cancelled)?;
    let client = client().map_err(Failure::Error)?;
    let headers = headers_for(&job.headers, job.cookie_text.as_deref(), &job.url);
    let workdir = job.workdir.clone();
    tokio::fs::create_dir_all(&workdir).await.map_err(|e| Failure::Error(e.to_string()))?;
    let part = part_path(&workdir);

    // A previous run of this download
    let previous: Option<Sidecar> = std::fs::read(sidecar_path(&workdir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(|s: &Sidecar| s.url == job.url && part.exists());

    // Ask for the whole file as a range: a 206 answer says ranges work and how big it is
    let probe = client.get(&job.url).headers(headers.clone()).header(RANGE, "bytes=0-").send();
    let first = tokio::select! {
        r = probe => r.and_then(|r| r.error_for_status()).map_err(|e| Failure::Error(describe(&e)))?,
        _ = cancel.cancelled() => return Err(Failure::Cancelled),
    };
    let ranged = first.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    let total = if ranged { total_from_range(first.headers()) } else { first.content_length() };
    let name = job.direct_name.clone().unwrap_or_else(|| name_from(first.headers(), &job.url));
    manager.set_direct_name(id, name.clone());

    let Some(size) = total.filter(|_| ranged) else {
        // No ranges (or no size): one connection, from the start
        return single(manager, id, cancel, link, first, &part, total).await;
    };

    let segments = match previous.filter(|p| p.size == size) {
        Some(p) => p.segments,
        None => {
            let file = std::fs::File::create(&part).map_err(|e| Failure::Error(e.to_string()))?;
            file.set_len(size).map_err(|e| Failure::Error(format!("Not enough room for the file: {e}")))?;
            let n = (connections() as u64).min(size.div_ceil(MIN_SPLIT)).max(1);
            let step = size.div_ceil(n);
            (0..n).map(|i| Segment { start: i * step, pos: i * step, end: ((i + 1) * step).min(size) }).filter(|s| s.start < s.end).collect()
        }
    };
    let shared = Arc::new(Shared { segments: Mutex::new(segments) });
    let taken = Arc::new(Mutex::new(vec![false; shared.segments.lock().len()]));
    let sidecar = |segments: Vec<Segment>| Sidecar { url: job.url.clone(), size, name: name.clone(), segments };
    save_sidecar(&workdir, &sidecar(shared.segments.lock().clone()));

    // The first answer serves segment 0 if it still starts at 0
    let starts_at_zero = shared.segments.lock().first().is_some_and(|s| s.pos == 0);
    let mut first = starts_at_zero.then_some(first);
    if first.is_some() {
        // Segment 0 belongs to the connection that already has the answer starting at byte 0
        taken.lock()[0] = true;
    }
    let failed: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    // Stops the other connections when one gives up, without counting as a cancel by the user
    let stop = cancel.child_token();
    let mut workers = tokio::task::JoinSet::new();
    for _ in 0..connections() {
        let (shared, taken, failed) = (shared.clone(), taken.clone(), failed.clone());
        let (client, headers, url, part) = (client.clone(), headers.clone(), job.url.clone(), part.clone());
        let (manager, link, cancel, id) = (manager.clone(), link.clone(), stop.clone(), id.to_string());
        let mut opening = first.take();
        workers.spawn(async move {
            let mut file = match tokio::fs::OpenOptions::new().write(true).open(&part).await {
                Ok(f) => f,
                Err(e) => {
                    *failed.lock() = Some(e.to_string());
                    return;
                }
            };
            let mut next = opening.as_ref().map(|_| 0);
            while let Some(index) = next.take().or_else(|| shared.take(&taken)) {
                let mut tries = 0;
                loop {
                    let res = tokio::select! {
                        r = piece(&shared, index, &client, &headers, &url, &mut file, opening.take(), &manager, &id, &link, &cancel) => r,
                        _ = cancel.cancelled() => return,
                    };
                    match res {
                        Ok(()) => break,
                        Err(_) if cancel.is_cancelled() => return,
                        Err(e) => {
                            tries += 1;
                            if tries > RETRIES {
                                *failed.lock() = Some(e);
                                cancel.cancel();
                                return;
                            }
                            tokio::time::sleep(Duration::from_secs(tries as u64 * 2)).await;
                        }
                    }
                }
            }
        });
    }

    // Progress and the sidecar, while the connections run
    let started = Instant::now();
    loop {
        tokio::select! {
            joined = workers.join_next() => {
                if joined.is_none() { break; }
            }
            _ = tokio::time::sleep(Duration::from_millis(250)) => {
                let busy = workers.len();
                let rate = link.meter.rate();
                manager.direct_progress(id, shared.done(), Some(size), (rate > 0.0 || started.elapsed() > Duration::from_secs(2)).then_some(rate), busy);
                save_sidecar(&workdir, &sidecar(shared.segments.lock().clone()));
            }
        }
    }
    save_sidecar(&workdir, &sidecar(shared.segments.lock().clone()));
    if let Some(error) = failed.lock().take() {
        return Err(Failure::Error(error));
    }
    if cancel.is_cancelled() {
        return Err(Failure::Cancelled);
    }
    if shared.done() < size {
        return Err(Failure::Error("The download stopped before the end of the file.".into()));
    }
    finish_file(&workdir, &part, &name)
}

/// Fetch one segment until its (possibly shrinking) end
#[allow(clippy::too_many_arguments)]
async fn piece(
    shared: &Shared,
    index: usize,
    client: &reqwest::Client,
    headers: &HeaderMap,
    url: &str,
    file: &mut tokio::fs::File,
    opening: Option<reqwest::Response>,
    manager: &Manager,
    id: &str,
    link: &Arc<proxy::Link>,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let (pos, end) = {
        let segs = shared.segments.lock();
        (segs[index].pos, segs[index].end)
    };
    if pos >= end {
        return Ok(());
    }
    // An answer that starts at byte 0 only serves a piece that starts there too
    let resp = match opening.filter(|_| pos == 0) {
        Some(r) => r,
        None => {
            let r = client
                .get(url)
                .headers(headers.clone())
                .header(RANGE, format!("bytes={pos}-{}", end - 1))
                .send()
                .await
                .and_then(|r| r.error_for_status())
                .map_err(|e| describe(&e))?;
            if r.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                return Err("The server stopped accepting ranges.".into());
            }
            r
        }
    };
    file.seek(std::io::SeekFrom::Start(pos)).await.map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    loop {
        let chunk = tokio::select! {
            c = stream.next() => c,
            _ = cancel.cancelled() => return Err("cancelled".into()),
        };
        let Some(chunk) = chunk else { break };
        let chunk = chunk.map_err(|e| describe(&e))?;
        // Another connection may have taken over the tail of this segment
        let (pos, end) = {
            let segs = shared.segments.lock();
            (segs[index].pos, segs[index].end)
        };
        let room = end.saturating_sub(pos) as usize;
        let take = chunk.len().min(room);
        file.write_all(&chunk[..take]).await.map_err(|e| e.to_string())?;
        shared.segments.lock()[index].pos += take as u64;
        manager.proxy.throttle(id, Some(link), take).await;
        if take < chunk.len() || pos + take as u64 >= end {
            break;
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    let segs = shared.segments.lock();
    if segs[index].pos < segs[index].end {
        return Err("The connection closed early.".into());
    }
    Ok(())
}

/// A server without ranges: one stream from the start
async fn single(
    manager: Arc<Manager>,
    id: &str,
    cancel: &CancellationToken,
    link: Arc<proxy::Link>,
    resp: reqwest::Response,
    part: &Path,
    total: Option<u64>,
) -> Result<PathBuf, Failure> {
    let workdir = part.parent().unwrap().to_path_buf();
    let _ = std::fs::remove_file(sidecar_path(&workdir));
    let mut file = tokio::fs::File::create(part).await.map_err(|e| Failure::Error(e.to_string()))?;
    let mut stream = resp.bytes_stream();
    let mut done = 0u64;
    let mut last = Instant::now();
    loop {
        let chunk = tokio::select! {
            c = stream.next() => c,
            _ = cancel.cancelled() => return Err(Failure::Cancelled),
        };
        let Some(chunk) = chunk else { break };
        let chunk = chunk.map_err(|e| Failure::Error(describe(&e)))?;
        file.write_all(&chunk).await.map_err(|e| Failure::Error(e.to_string()))?;
        done += chunk.len() as u64;
        manager.proxy.throttle(id, Some(&link), chunk.len()).await;
        if last.elapsed() > Duration::from_millis(250) {
            last = Instant::now();
            manager.direct_progress(id, done, total, Some(link.meter.rate()), 1);
        }
    }
    file.flush().await.map_err(|e| Failure::Error(e.to_string()))?;
    if total.is_some_and(|t| done < t) {
        return Err(Failure::Error("The download stopped before the end of the file.".into()));
    }
    let name = manager.get(id).and_then(|j| j.direct_name).unwrap_or_else(|| "download".into());
    finish_file(&workdir, part, &name)
}

fn finish_file(workdir: &Path, part: &Path, name: &str) -> Result<PathBuf, Failure> {
    let target = workdir.join(name);
    std::fs::rename(part, &target).map_err(|e| Failure::Error(e.to_string()))?;
    let _ = std::fs::remove_file(sidecar_path(workdir));
    Ok(target)
}

fn describe(e: &reqwest::Error) -> String {
    if let Some(status) = e.status() {
        return format!("HTTP Error {}: {}", status.as_u16(), status.canonical_reason().unwrap_or(""));
    }
    if e.is_timeout() {
        return "The connection timed out".into();
    }
    if e.is_connect() {
        return format!("Failed to establish a new connection: {e}");
    }
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookies_for_url() {
        let text = ".example.com\tTRUE\t/\tTRUE\t0\ta\t1\nother.com\tTRUE\t/\tFALSE\t0\tb\t2\n#HttpOnly_.example.com\tTRUE\t/dl\tFALSE\t0\tc\t3\n";
        assert_eq!(cookie_header(text, "https://files.example.com/dl/x.zip").as_deref(), Some("a=1; c=3"));
        assert_eq!(cookie_header(text, "http://files.example.com/x.zip"), None);
    }

    #[test]
    fn names() {
        let mut h = HeaderMap::new();
        h.insert(CONTENT_DISPOSITION, HeaderValue::from_static("attachment; filename=\"a b.zip\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"));
        assert_eq!(name_from(&h, "https://x/y"), "résumé.pdf");
        assert_eq!(name_from(&HeaderMap::new(), "https://x/dir/file%20one.tar.gz?x=1"), "file one.tar.gz");
    }

    #[test]
    fn work_stealing_splits_the_biggest() {
        let shared = Shared { segments: Mutex::new(vec![Segment { start: 0, pos: 0, end: 100 * 1024 * 1024 }]) };
        let taken = Mutex::new(vec![false]);
        assert_eq!(shared.take(&taken), Some(0));
        assert_eq!(shared.take(&taken), Some(1));
        let segs = shared.segments.lock();
        assert_eq!(segs[0].end, 50 * 1024 * 1024);
        assert_eq!(segs[1].start, 50 * 1024 * 1024);
        assert_eq!(segs[1].end, 100 * 1024 * 1024);
    }
}
