//! Clipboard watch: a copied video link (a site yt-dlp knows) or a link to a video file (a type
//! on the "catch downloads" list) brings up a "Download this link?" notification. Checked once a
//! second; off with `clipboard: false` in the settings.

use std::sync::Arc;
use std::time::Duration;

use tauri::AppHandle;

/// Sites worth offering. yt-dlp knows far more; these are the ones people copy links from.
const VIDEO_HOSTS: &[&str] = &[
    "youtube.com", "youtu.be", "vimeo.com", "dailymotion.com", "dai.ly", "twitch.tv", "tiktok.com",
    "instagram.com", "facebook.com", "fb.watch", "x.com", "twitter.com", "reddit.com", "redd.it",
    "soundcloud.com", "bandcamp.com", "bilibili.com", "nicovideo.jp", "rumble.com", "odysee.com",
    "streamable.com", "vk.com", "ok.ru", "mixcloud.com", "archive.org", "ted.com", "bitchute.com",
    "kick.com", "threads.net", "pinterest.com", "linkedin.com", "9gag.com", "imgur.com",
];

fn host_matches(host: &str) -> bool {
    let host = host.trim_start_matches("www.").trim_start_matches("m.");
    VIDEO_HOSTS.iter().any(|h| host == *h || host.ends_with(&format!(".{h}")))
}

/// A link worth offering, given the file extensions downloads are caught for
pub fn worth_offering(text: &str, extensions: &[String]) -> Option<String> {
    let text = text.trim();
    if text.len() > 2048 || text.contains(char::is_whitespace) {
        return None;
    }
    let url = url::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if host == "127.0.0.1" || host == "localhost" {
        return None;
    }
    if host_matches(&host) {
        return Some(url.to_string());
    }
    let name = url.path_segments()?.next_back()?.to_ascii_lowercase();
    let ext = name.rsplit_once('.')?.1;
    extensions.iter().any(|e| e == ext).then(|| url.to_string())
}

/// The link on the clipboard now, if any (for the tray's "Grab the copied link")
pub fn copied_link() -> Option<String> {
    let text = arboard::Clipboard::new().ok()?.get_text().ok()?;
    let text = text.trim();
    url::Url::parse(text).ok().filter(|u| matches!(u.scheme(), "http" | "https")).map(|u| u.to_string())
}

pub fn spawn(app: AppHandle, running: Arc<engine::Engine>) {
    std::thread::Builder::new()
        .name("clipboard".into())
        .spawn(move || {
            let mut clipboard = None;
            // Whatever is on the clipboard when the app starts was copied before: not offered
            let mut last: Option<String> = None;
            let mut first = true;
            loop {
                std::thread::sleep(Duration::from_secs(1));
                let settings = running.settings.get();
                if !settings.clipboard {
                    first = true;
                    continue;
                }
                if clipboard.is_none() {
                    clipboard = arboard::Clipboard::new().ok();
                }
                let Some(board) = clipboard.as_mut() else { continue };
                let text = match board.get_text() {
                    Ok(text) => text,
                    // Nothing (or a picture) on the clipboard
                    Err(arboard::Error::ContentNotAvailable) => String::new(),
                    Err(_) => {
                        clipboard = None;
                        continue;
                    }
                };
                if last.as_deref() == Some(text.as_str()) {
                    continue;
                }
                let seen_first = std::mem::replace(&mut first, false);
                last = Some(text.clone());
                if seen_first {
                    continue;
                }
                if let Some(link) = worth_offering(&text, &settings.catch.extensions) {
                    crate::notify::offer(&app, &link);
                }
            }
        })
        .expect("start the clipboard watch");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_video_and_file_links_only() {
        let ext = vec!["zip".to_string(), "mp4".to_string()];
        assert!(worth_offering("https://www.youtube.com/watch?v=abc", &ext).is_some());
        assert!(worth_offering("  https://youtu.be/abc  ", &ext).is_some());
        assert!(worth_offering("https://music.youtube.com/watch?v=abc", &ext).is_some());
        assert!(worth_offering("https://example.com/files/thing.zip", &ext).is_some());
        assert!(worth_offering("https://example.com/page.html", &ext).is_none());
        assert!(worth_offering("not a link", &ext).is_none());
        assert!(worth_offering("ftp://example.com/a.zip", &ext).is_none());
        assert!(worth_offering("http://127.0.0.1:7845/?url=x", &ext).is_none());
        assert!(worth_offering("https://notyoutube.com/x", &ext).is_none());
        assert!(worth_offering("two https://youtu.be/a words", &ext).is_none());
    }
}
