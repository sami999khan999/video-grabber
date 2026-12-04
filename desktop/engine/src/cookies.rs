//! Netscape cookies.txt from a logged-in browser (ytdlp.py). They can be uploaded from the page,
//! synced by the extension, or pointed to with COOKIES_FILE; an upload wins.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::config;
use crate::util::{now, write_atomic};

pub const MAX_COOKIES_BYTES: usize = 1024 * 1024;
const COOKIE_ORIGINS: [&str; 2] = ["file", "extension"];

fn uploaded() -> PathBuf {
    config::get().data_dir.join("cookies.txt")
}

fn uploaded_meta() -> PathBuf {
    config::get().data_dir.join("cookies.json")
}

/// Which cookies file is in use, if any: "upload", "file" or None.
pub fn source() -> Option<&'static str> {
    if uploaded().is_file() {
        return Some("upload");
    }
    match &config::get().cookies_file {
        Some(p) if p.is_file() => Some("file"),
        _ => None,
    }
}

pub fn source_path() -> Option<PathBuf> {
    match source()? {
        "upload" => Some(uploaded()),
        _ => config::get().cookies_file.clone(),
    }
}

/// Check that it looks like a Netscape cookies.txt; returns (text, cookie count).
pub fn parse_cookie_text(content: &[u8]) -> Result<(String, usize), String> {
    if content.len() > MAX_COOKIES_BYTES {
        return Err("That file is too big for a cookies.txt.".into());
    }
    let text = std::str::from_utf8(content)
        .map_err(|_| "That isn't a text file. Export cookies as a Netscape cookies.txt.".to_string())?
        .to_string();
    let count = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter(|l| (!l.starts_with('#') || l.starts_with("#HttpOnly_")) && l.split('\t').count() >= 7)
        .count();
    if count == 0 {
        return Err("No cookies found. Export them in Netscape format (the cookies.txt that \
                    browser extensions like \"Get cookies.txt LOCALLY\" produce)."
            .into());
    }
    Ok((text, count))
}

/// Store an uploaded (or extension-synced) cookies.txt.
pub fn save_uploaded(content: &[u8], origin: &str) -> Result<usize, String> {
    let (mut text, count) = parse_cookie_text(content)?;
    if !text.ends_with('\n') {
        text.push('\n');
    }
    write_atomic(&uploaded(), text.as_bytes()).map_err(|e| e.to_string())?;
    let origin = if COOKIE_ORIGINS.contains(&origin) { origin } else { "file" };
    let meta = json!({"origin": origin, "updated_at": now(), "count": count});
    write_atomic(&uploaded_meta(), meta.to_string().as_bytes()).map_err(|e| e.to_string())?;
    Ok(count)
}

/// Where the uploaded cookies came from and when; null when there are none.
pub fn detail() -> Value {
    let path = uploaded();
    if !path.is_file() {
        return Value::Null;
    }
    if let Some(meta) = std::fs::read(uploaded_meta()).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
        return meta;
    }
    let mtime = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    json!({"origin": "file", "updated_at": mtime, "count": null})
}

pub fn delete_uploaded() -> bool {
    let mut removed = false;
    for path in [uploaded(), uploaded_meta()] {
        if std::fs::remove_file(path).is_ok() {
            removed = true;
        }
    }
    removed
}

/// A private cookies file that lives as long as this value: yt-dlp writes cookies back when it
/// exits, so it never gets the stored original, and a login sent with one request is never kept.
pub struct TempCookies(PathBuf);

impl TempCookies {
    pub fn path(&self) -> &Path {
        &self.0
    }

    fn create(contents: &[u8]) -> std::io::Result<Self> {
        let dir = config::get().data_dir.join("tmp");
        std::fs::create_dir_all(&dir)?;
        let name = format!("cookies-{:016x}.txt", rand::random::<u64>());
        let path = dir.join(name);
        write_atomic(&path, contents)?;
        Ok(TempCookies(path))
    }

    /// A copy of the stored cookies, if there are any
    pub fn stored() -> Option<Self> {
        let data = std::fs::read(source_path()?).ok()?;
        Self::create(&data).ok()
    }

    /// The login the extension sent with one request
    pub fn from_text(text: &str) -> std::io::Result<Self> {
        Self::create(text.as_bytes())
    }
}

impl Drop for TempCookies {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Leftover copies from a crash
pub fn clean_temp() {
    let _ = std::fs::remove_dir_all(config::get().data_dir.join("tmp"));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_netscape_cookies() {
        let text = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tHSID\tdef\n\n";
        assert_eq!(parse_cookie_text(text.as_bytes()).unwrap().1, 2);
        assert!(parse_cookie_text(b"# nothing\n").unwrap_err().starts_with("No cookies found."));
        assert!(parse_cookie_text(&[0xff, 0xfe]).unwrap_err().starts_with("That isn't a text file."));
        assert_eq!(
            parse_cookie_text(&vec![b'a'; MAX_COOKIES_BYTES + 1]).unwrap_err(),
            "That file is too big for a cookies.txt."
        );
    }
}
