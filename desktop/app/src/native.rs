//! Native messaging: the browser extension starts the app through it.
//!
//! The browser runs this same binary as the "host" (Chrome passes `chrome-extension://<id>/`,
//! Firefox the manifest's path and the add-on id). It answers one message, `{"type":"start"}`:
//! if nothing answers on the app's port it starts the app in the background, waits until it's
//! ready and replies `{"ok":true}`.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

pub const HOST_NAME: &str = "com.videograbber.app";
/// The extension's ids: Chrome's comes from the `key` in its manifest (extension/build.mjs)
pub const CHROME_EXTENSION_ID: &str = "lkfbocjngekkiecahfipagdlajbggeab";
pub const FIREFOX_EXTENSION_ID: &str = "video-grabber@sami999";

/// Was this process started by a browser as the native messaging host?
pub fn is_host_call(args: &[String]) -> bool {
    args.iter().skip(1).any(|a| {
        a == "--native-messaging"
            || a.starts_with("chrome-extension://")
            || a == FIREFOX_EXTENSION_ID
            || a.ends_with(&format!("{HOST_NAME}.json"))
    })
}

fn read_message() -> Option<Value> {
    let mut stdin = std::io::stdin().lock();
    let mut len = [0u8; 4];
    stdin.read_exact(&mut len).ok()?;
    let len = u32::from_ne_bytes(len) as usize;
    if len > 1024 * 1024 {
        return None;
    }
    let mut body = vec![0u8; len];
    stdin.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

fn write_message(value: &Value) {
    let body = value.to_string();
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(&(body.len() as u32).to_ne_bytes());
    let _ = stdout.write_all(body.as_bytes());
    let _ = stdout.flush();
}

/// The program to start: the AppImage itself when running from one (the binary inside it lives
/// in a temporary mount that's gone once the AppImage exits)
pub fn app_path() -> Option<PathBuf> {
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        return Some(PathBuf::from(appimage));
    }
    std::env::current_exe().ok()
}

fn answers(port: u16) -> bool {
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(_) => return false,
    };
    rt.block_on(engine::already_running(port))
}

fn launch_app() -> std::io::Result<()> {
    let path = app_path().ok_or_else(|| std::io::Error::other("can't find the app"))?;
    let mut cmd = std::process::Command::new(path);
    cmd.arg("--hidden")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Its own process group, so the browser ending the host doesn't end the app
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB: Chrome puts
        // native hosts in a job that is closed with them
        cmd.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0100_0000);
    }
    cmd.spawn().map(|_| ())
}

/// Run as the host: answer the extension's messages until it disconnects.
pub fn run_host() {
    let port = engine::config::init(engine::config::Config::from_env()).port;
    while let Some(message) = read_message() {
        let reply = match message.get("type").and_then(Value::as_str) {
            Some("start") => start(port),
            Some("ping") => json!({"ok": true, "running": answers(port), "port": port}),
            _ => json!({"ok": false, "error": "Unknown message."}),
        };
        write_message(&reply);
    }
}

fn start(port: u16) -> Value {
    if answers(port) {
        return json!({"ok": true, "port": port, "started": false});
    }
    if let Err(e) = launch_app() {
        return json!({"ok": false, "error": format!("Couldn't start Video Grabber: {e}")});
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(400));
        if answers(port) {
            return json!({"ok": true, "port": port, "started": true});
        }
    }
    json!({"ok": false, "error": "Video Grabber started but didn't answer in time."})
}

// --- registration ---------------------------------------------------------------------------

fn chrome_manifest(path: &str) -> Value {
    json!({
        "name": HOST_NAME,
        "description": "Starts the Video Grabber app for its browser extension",
        "path": path,
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{CHROME_EXTENSION_ID}/")],
    })
}

fn firefox_manifest(path: &str) -> Value {
    json!({
        "name": HOST_NAME,
        "description": "Starts the Video Grabber app for its browser extension",
        "path": path,
        "type": "stdio",
        "allowed_extensions": [FIREFOX_EXTENSION_ID],
    })
}

fn write_json(path: &std::path::Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let text = serde_json::to_string_pretty(value).unwrap_or_default();
    // Unchanged: leave the file (and its date) alone
    if std::fs::read_to_string(path).is_ok_and(|old| old == text) {
        return Ok(());
    }
    std::fs::write(path, text)
}

/// (Re)write the host manifests so every installed browser can find this copy of the app.
#[cfg(not(windows))]
pub fn register() {
    let Some(exe) = app_path() else { return };
    let path = exe.to_string_lossy().into_owned();
    let Some(home) = dirs_home() else { return };
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".config"));
    let file = format!("{HOST_NAME}.json");

    // Only browsers that are installed (their profile folder exists)
    let chromes = [
        "google-chrome",
        "google-chrome-beta",
        "google-chrome-unstable",
        "chromium",
        "BraveSoftware/Brave-Browser",
        "microsoft-edge",
        "microsoft-edge-beta",
        "vivaldi",
        "net.imput.helium",
    ];
    for browser in chromes {
        let dir = config.join(browser);
        if dir.is_dir() {
            if let Err(e) = write_json(&dir.join("NativeMessagingHosts").join(&file), &chrome_manifest(&path)) {
                tracing::warn!("Couldn't register with {browser}: {e}");
            }
        }
    }
    for firefox in [".mozilla", ".librewolf", ".waterfox", ".floorp", ".zen"] {
        let dir = home.join(firefox);
        if dir.is_dir() {
            if let Err(e) = write_json(&dir.join("native-messaging-hosts").join(&file), &firefox_manifest(&path)) {
                tracing::warn!("Couldn't register with {firefox}: {e}");
            }
        }
    }
}

#[cfg(not(windows))]
fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Windows: the manifests sit in the app's data folder; registry keys point the browsers there.
#[cfg(windows)]
pub fn register() {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let Some(exe) = app_path() else { return };
    let path = exe.to_string_lossy().into_owned();
    let dir = engine::config::get().data_dir.join("native-messaging");
    let chrome_file = dir.join(format!("{HOST_NAME}.chrome.json"));
    let firefox_file = dir.join(format!("{HOST_NAME}.firefox.json"));
    if let Err(e) = write_json(&chrome_file, &chrome_manifest(&path)).and_then(|_| write_json(&firefox_file, &firefox_manifest(&path))) {
        tracing::warn!("Couldn't write the native messaging manifests: {e}");
        return;
    }
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let keys = [
        ("Software\\Google\\Chrome\\NativeMessagingHosts", &chrome_file),
        ("Software\\Chromium\\NativeMessagingHosts", &chrome_file),
        ("Software\\Microsoft\\Edge\\NativeMessagingHosts", &chrome_file),
        ("Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts", &chrome_file),
        ("Software\\Vivaldi\\NativeMessagingHosts", &chrome_file),
        ("Software\\Mozilla\\NativeMessagingHosts", &firefox_file),
    ];
    for (key, file) in keys {
        match hkcu.create_subkey(format!("{key}\\{HOST_NAME}")) {
            Ok((k, _)) => {
                if let Err(e) = k.set_value("", &file.to_string_lossy().into_owned()) {
                    tracing::warn!("Couldn't register {key}: {e}");
                }
            }
            Err(e) => tracing::warn!("Couldn't register {key}: {e}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_browser_launches() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(is_host_call(&s(&["vg", "chrome-extension://lkfbocjngekkiecahfipagdlajbggeab/"])));
        assert!(is_host_call(&s(&["vg", "chrome-extension://abc/", "--parent-window=0"])));
        assert!(is_host_call(&s(&["vg", "/home/u/.mozilla/native-messaging-hosts/com.videograbber.app.json", "video-grabber@sami999"])));
        assert!(!is_host_call(&s(&["vg"])));
        assert!(!is_host_call(&s(&["vg", "--hidden"])));
    }
}
