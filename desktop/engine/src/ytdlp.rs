//! Running yt-dlp as a separate program (ytdlp.py, and clean_error from jobs.py).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;

use command_group::{AsyncCommandGroup, AsyncGroupChild};
use regex::Regex;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use url::Url;

use crate::cookies::TempCookies;
use crate::{config, tools, util};

/// YouTube wants a signed-in user for these; cookies can help
pub static SIGN_IN_NEEDED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)confirm you.re not a bot|Sign in to confirm|age.restricted|members.only|Private video|This video is available to this channel's members",
    )
    .unwrap()
});

/// The connection itself failed (a dropped link, DNS hiccup, too many at once): worth one more try
pub static NETWORK_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)Network is unreachable|Failed to establish a new connection|Connection (reset|refused|aborted)|timed out|Temporary failure in name resolution|Name or service not known|RemoteDisconnected",
    )
    .unwrap()
});

/// A YouTube Mix is a playlist named after the video it starts from: RD<id>, RDMM<id>, RDAMVM<id>
static MIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^RD(?:MM|AMVM|EM)?([A-Za-z0-9_-]{11})$").unwrap());

/// Python's urlparse(...).hostname and parse_qs(...) (which drops blank values)
fn parse_url(url: &str) -> Option<(String, String, HashMap<String, Vec<String>>)> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str().unwrap_or("").trim_matches(['[', ']']).to_lowercase();
    let mut query: HashMap<String, Vec<String>> = HashMap::new();
    for (k, v) in parsed.query_pairs() {
        if !v.is_empty() {
            query.entry(k.into_owned()).or_default().push(v.into_owned());
        }
    }
    Some((host, parsed.path().to_string(), query))
}

pub fn is_youtube_host(host: &str) -> bool {
    host == "youtube.com" || host.ends_with(".youtube.com")
}

pub fn host_of(url: &str) -> String {
    parse_url(url).map(|(h, _, _)| h).unwrap_or_default()
}

/// The video a YouTube Mix link starts from, or None (a bare Mix can't be opened as a playlist).
pub fn mix_video_url(url: &str) -> Option<String> {
    let (host, _, query) = parse_url(url)?;
    if !is_youtube_host(&host) || query.contains_key("v") {
        return None;
    }
    let list = query.get("list").and_then(|l| l.first()).map(String::as_str).unwrap_or("");
    let m = MIX.captures(list)?;
    Some(format!("https://www.youtube.com/watch?v={}", &m[1]))
}

/// The video id of a YouTube watch link played inside a playlist or a Mix (…?v=ID&list=…).
pub fn playing_playlist(url: &str) -> Option<String> {
    let (host, _, query) = parse_url(url)?;
    let playlist = query.get("list").and_then(|l| l.first());
    if !is_youtube_host(&host) || playlist.is_none() {
        return None;
    }
    query.get("v").and_then(|v| v.first()).cloned()
}

/// YouTube's home page or one of its /feed/ pages (history, subscriptions, ...).
pub fn is_youtube_feed(url: &str) -> bool {
    match parse_url(url) {
        Some((host, path, _)) => is_youtube_host(&host) && (path.is_empty() || path == "/" || path.starts_with("/feed/")),
        None => false,
    }
}

/// Headers the browser extension may pass on, keyed by their proper spelling.
pub fn clean_headers(raw: Option<&Value>) -> Vec<(String, String)> {
    let Some(Value::Object(map)) = raw else { return vec![] };
    let mut headers: Vec<(String, String)> = vec![];
    for (key, value) in map {
        let name = match key.to_lowercase().as_str() {
            "referer" => "Referer",
            "origin" => "Origin",
            "user-agent" => "User-Agent",
            _ => continue,
        };
        if let Value::String(v) = value {
            if !v.is_empty() && v.chars().count() <= 2000 && !v.contains(['\r', '\n']) {
                headers.retain(|(n, _)| n != name);
                headers.push((name.to_string(), v.clone()));
            }
        }
    }
    headers
}

static NOT_A_BOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"confirm you.re not a bot|Sign in to confirm").unwrap());
static ERROR_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^ERROR:\s*").unwrap());
static HOST_IN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"host='([^']+)'").unwrap());
static EXTRACTOR_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[[\w:]+\]\s+[^:]+:\s*").unwrap());
static CAUSED_BY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\(caused by .*\)\s*$").unwrap());

/// What a person should read instead of yt-dlp's error (jobs.py clean_error).
pub fn clean_error(raw: &str) -> String {
    let message = if raw.is_empty() { "Exception" } else { raw };
    if NOT_A_BOT.is_match(message) {
        return "YouTube is blocking this server and wants a signed-in user \
                (\"confirm you're not a bot\"). Send your YouTube login with the browser \
                extension, or upload a cookies.txt in the Cookies tab, then try again."
            .into();
    }
    let message = ERROR_PREFIX.replace(message, "").into_owned();
    if message.starts_with("Unsupported URL") {
        return "No video found at this link. Either the site isn't supported, or the page needs \
                you to be logged in (a login or private page, like a chat)."
            .into();
    }
    if message.contains("is not a valid URL") {
        return "That doesn't look like a link. Paste the full address, starting with https://.".into();
    }
    if message.contains("DRM") {
        return "This video is DRM-protected (like on Netflix or Spotify), so it can't be downloaded.".into();
    }
    if message.contains("HTTP Error 404") {
        return "The site says this page doesn't exist (404). Check the link.".into();
    }
    if message.contains("HTTP Error 403") {
        return "The site refused the request (403). Try again in a little while.".into();
    }
    if NETWORK_ERROR.is_match(&message) {
        let at = HOST_IN.captures(&message).map(|c| format!(" ({})", &c[1])).unwrap_or_default();
        return format!(
            "Couldn't connect to the site{at}: the server's internet connection dropped or timed out. Try again."
        );
    }
    let message = EXTRACTOR_PREFIX.replace(&message, "").into_owned();
    CAUSED_BY.replace(&message, "").into_owned()
}

/// Arguments every yt-dlp run gets.
pub fn base_args(cookies: Option<&Path>, headers: &[(String, String)]) -> Result<(String, Vec<String>), String> {
    let paths = tools::paths();
    let ytdlp = paths
        .ytdlp
        .ok_or("yt-dlp isn't installed yet. Open the app to finish setting it up.")?;
    let mut args: Vec<String> = vec!["--ignore-config".into(), "--no-warnings".into(), "--encoding".into(), "utf-8".into()];
    args.push("--plugin-dirs".into());
    args.push(tools::plugin_dir().to_string_lossy().into_owned());
    if let Some(ffmpeg) = paths.ffmpeg {
        args.push("--ffmpeg-location".into());
        args.push(ffmpeg.to_string_lossy().into_owned());
    }
    if let Some(deno) = paths.deno {
        args.push("--js-runtimes".into());
        args.push(format!("deno:{}", deno.to_string_lossy()));
    }
    if config::get().force_ipv4 {
        args.push("--force-ipv4".into());
    }
    if let Some(cookies) = cookies {
        args.push("--cookies".into());
        args.push(cookies.to_string_lossy().into_owned());
        // Some accounts only get SABR streams on the default web client (one 360p file);
        // web_safari still lists the HLS formats up to 1080p, so ask both and merge
        args.push("--extractor-args".into());
        args.push("youtube:player_client=default,web_safari".into());
    }
    for (name, value) in headers {
        args.push("--add-headers".into());
        args.push(format!("{name}:{value}"));
    }
    Ok((ytdlp.to_string_lossy().into_owned(), args))
}

/// A place for yt-dlp to unpack itself (85 MB). It cleans up when it ends, but not when it's killed
/// (a pause, a cancel), so the folder goes with this value.
pub struct Unpacked(PathBuf);

const UNPACKED_PREFIX: &str = "video-grabber-";

impl Unpacked {
    pub fn new() -> std::io::Result<Unpacked> {
        let dir = std::env::temp_dir().join(format!("{UNPACKED_PREFIX}{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&dir)?;
        Ok(Unpacked(dir))
    }

    /// Remove the folders that earlier runs left. On Windows a folder can't go while the yt-dlp
    /// that was just killed still holds its files, so a cancel there can leave one behind.
    pub fn sweep() {
        let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
        let day = std::time::Duration::from_secs(24 * 3600);
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(rest) = name.to_str().and_then(|n| n.strip_prefix(UNPACKED_PREFIX)) else { continue };
            if rest.len() != 16 || !rest.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            let old = entry.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|age| age > day);
            if old {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
}

impl Drop for Unpacked {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn command(program: &str, args: &[String], unpacked: &Unpacked) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .env("TMPDIR", &unpacked.0)
        .env("TEMP", &unpacked.0)
        .env("TMP", &unpacked.0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    util::foreign(&mut cmd);
    cmd
}

/// Start yt-dlp with everything it starts (ffmpeg, deno, and on Windows the Python that its .exe
/// unpacks and runs) in one group, which goes when the returned child is dropped.
///
/// On Windows command_group sets its own creation flags and drops the ones on the command, so
/// CREATE_NO_WINDOW is given again here: without it yt-dlp opens a console window of its own,
/// and closing that window ends it with 0xC000013A (exit code -1073741510).
pub fn spawn(cmd: &mut tokio::process::Command) -> std::io::Result<AsyncGroupChild> {
    let mut group = cmd.group();
    group.kill_on_drop(true);
    #[cfg(windows)]
    group.creation_flags(util::CREATE_NO_WINDOW);
    group.spawn()
}

/// The last "ERROR: ..." yt-dlp printed, or the tail of its output.
pub fn error_from_stderr(stderr: &str, code: Option<i32>) -> String {
    if let Some(line) = stderr.lines().rev().find(|l| l.starts_with("ERROR:")) {
        return line.trim_end().to_string();
    }
    let tail: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
    match tail.last() {
        Some(last) => last.trim().to_string(),
        None => format!("yt-dlp stopped unexpectedly (exit code {}).", code.map_or("?".into(), |c| c.to_string())),
    }
}

/// One yt-dlp run that answers with JSON on stdout (-J).
async fn run_json(url: &str, headers: &[(String, String)], cookies: Option<&Path>, extra: &[String]) -> Result<Value, String> {
    let (program, mut args) = base_args(cookies, headers)?;
    args.extend(extra.iter().cloned());
    args.push("--".into());
    args.push(url.to_string());
    let unpacked = Unpacked::new().map_err(|e| format!("Couldn't start yt-dlp: {e}"))?;
    let mut child = spawn(&mut command(&program, &args, &unpacked)).map_err(|e| format!("Couldn't start yt-dlp: {e}"))?;
    let mut stdout = child.inner().stdout.take().unwrap();
    let mut stderr = child.inner().stderr.take().unwrap();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let (r1, r2) = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
    r1.and(r2).map_err(|e| e.to_string())?;
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let stderr = String::from_utf8_lossy(&err);
    if !status.success() {
        return Err(error_from_stderr(&stderr, status.code()));
    }
    // -J prints one JSON document; with a playlist and errors in it there may be more lines
    let text = String::from_utf8_lossy(&out);
    let line = text.lines().rev().find(|l| l.trim_start().starts_with('{')).unwrap_or("");
    serde_json::from_str(line).map_err(|_| error_from_stderr(&stderr, status.code()))
}

/// The login to fall back on for a request: the one it brought, or the stored cookies.
pub enum Login {
    Request(TempCookies),
    Stored(TempCookies),
}

impl Login {
    pub fn for_request(cookie_text: Option<&str>) -> Result<Option<Login>, String> {
        Ok(match cookie_text {
            Some(text) => Some(Login::Request(
                TempCookies::from_text(text).map_err(|e| format!("Couldn't store the login: {e}"))?,
            )),
            None => TempCookies::stored().map(Login::Stored),
        })
    }

    pub fn path(&self) -> &Path {
        match self {
            Login::Request(c) | Login::Stored(c) => c.path(),
        }
    }

    /// Should an anonymous failure get a second try with this login?
    pub fn worth_retry(&self, error: &str) -> bool {
        // Another site's login can matter in ways yt-dlp words differently (403, ...),
        // so with one sent along any anonymous failure gets a second try with it
        matches!(self, Login::Request(_)) || SIGN_IN_NEEDED.is_match(error)
    }
}

/// Look a link up (no download). Always anonymous first: cookies can cut a YouTube account down
/// to fewer, lower-quality streams; if the site insists on a signed-in user, retry with them.
pub async fn extract_info(
    url: &str,
    headers: &[(String, String)],
    cookie_text: Option<&str>,
    extra: &[String],
) -> Result<Value, String> {
    let login = Login::for_request(cookie_text)?;
    match run_json(url, headers, None, extra).await {
        Ok(info) => {
            // YouTube's history, feeds and private playlists come back empty, not refused,
            // to a visitor who isn't signed in
            let empty_playlist = info.get("_type").and_then(Value::as_str) == Some("playlist")
                && info.get("entries").and_then(Value::as_array).is_none_or(|e| e.is_empty());
            match &login {
                Some(login) if empty_playlist => run_json(url, headers, Some(login.path()), extra).await,
                _ => Ok(info),
            }
        }
        Err(error) => match &login {
            Some(login) if login.worth_retry(&error) => run_json(url, headers, Some(login.path()), extra).await,
            _ => Err(error),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mixes_and_playlists() {
        assert_eq!(
            mix_video_url("https://www.youtube.com/watch?list=RDMMdQw4w9WgXcQ").as_deref(),
            Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        );
        assert_eq!(mix_video_url("https://www.youtube.com/watch?v=abc&list=RDdQw4w9WgXcQ"), None);
        assert_eq!(mix_video_url("https://example.com/?list=RDdQw4w9WgXcQ"), None);
        assert_eq!(mix_video_url("https://www.youtube.com/playlist?list=PL123"), None);
        assert_eq!(
            playing_playlist("https://www.youtube.com/watch?v=abc123&list=PL1").as_deref(),
            Some("abc123")
        );
        assert_eq!(playing_playlist("https://www.youtube.com/watch?v=abc123&list="), None);
        assert_eq!(playing_playlist("https://www.youtube.com/playlist?list=PL1"), None);
        assert!(is_youtube_feed("https://www.youtube.com/"));
        assert!(is_youtube_feed("https://m.youtube.com/feed/history"));
        assert!(!is_youtube_feed("https://www.youtube.com/watch?v=x"));
    }

    #[test]
    fn headers_are_filtered() {
        let h = clean_headers(Some(&json!({
            "referer": "https://a/", "Cookie": "x", "User-Agent": "UA", "origin": "bad\nvalue", "Origin": ""
        })));
        assert_eq!(h, vec![("Referer".into(), "https://a/".into()), ("User-Agent".into(), "UA".into())]);
        assert!(clean_headers(Some(&json!("x"))).is_empty());
    }

    #[test]
    fn errors_read_like_the_python_ones() {
        assert!(clean_error("ERROR: [youtube] abc: Sign in to confirm you’re not a bot").starts_with("YouTube is blocking"));
        assert!(clean_error("ERROR: Unsupported URL: https://x").starts_with("No video found"));
        assert_eq!(
            clean_error("ERROR: [generic] abc123: Unable to download webpage (caused by <HTTPError 500>)"),
            "Unable to download webpage"
        );
        assert_eq!(
            clean_error("ERROR: unable to download video data: HTTP Error 403: Forbidden"),
            "The site refused the request (403). Try again in a little while."
        );
        assert_eq!(
            clean_error("HTTPSConnectionPool(host='rr1.googlevideo.com', port=443): Max retries exceeded (Connection reset by peer)"),
            "Couldn't connect to the site (rr1.googlevideo.com): the server's internet connection dropped or timed out. Try again."
        );
        assert_eq!(clean_error(""), "Exception");
    }
}
