//! settings.json: the speed limit (as in Docker) plus what only the desktop app has.

use std::path::PathBuf;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config;
use crate::util::write_atomic;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Folders {
    pub video: String,
    pub music: String,
    pub programs: String,
    pub compressed: String,
    pub documents: String,
    pub other: String,
}

impl Default for Folders {
    fn default() -> Self {
        let root = dirs::download_dir()
            .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
            .unwrap_or_else(std::env::temp_dir)
            .join("Video Grabber");
        let at = |name: &str| root.join(name).to_string_lossy().into_owned();
        Folders {
            video: at("Video"),
            music: at("Music"),
            programs: at("Programs"),
            compressed: at("Compressed"),
            documents: at("Documents"),
            other: at("Other"),
        }
    }
}

impl Folders {
    pub fn get(&self, category: &str) -> &str {
        match category {
            "video" => &self.video,
            "music" => &self.music,
            "programs" => &self.programs,
            "compressed" => &self.compressed,
            "documents" => &self.documents,
            _ => &self.other,
        }
    }

    fn slot(&mut self, category: &str) -> Option<&mut String> {
        Some(match category {
            "video" => &mut self.video,
            "music" => &mut self.music,
            "programs" => &mut self.programs,
            "compressed" => &mut self.compressed,
            "documents" => &mut self.documents,
            "other" => &mut self.other,
            _ => return None,
        })
    }
}

/// When downloads may run. Outside the window queued jobs wait; at the stop time running ones pause.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Schedule {
    pub enabled: bool,
    /// 0 = Monday … 6 = Sunday
    pub days: Vec<u8>,
    /// "HH:MM", local time
    pub start: String,
    pub stop: String,
    /// "scheduled": only jobs queued with "Start at…"; "queue": every queued job
    pub scope: String,
    /// What to do when the queue runs empty inside the window: "nothing", "sleep", "shutdown"
    pub on_empty: String,
}

impl Default for Schedule {
    fn default() -> Self {
        Schedule {
            enabled: false,
            days: (0..7).collect(),
            start: "02:00".into(),
            stop: "06:00".into(),
            scope: "queue".into(),
            on_empty: "nothing".into(),
        }
    }
}

/// Which browser downloads the extension hands over to the app
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Catch {
    pub enabled: bool,
    pub extensions: Vec<String>,
    pub min_size_mb: f64,
}

/// Video Grabber is for video: only video files are taken from the browser (and offered from the
/// clipboard). Archives, installers and documents stay with the browser's own downloads.
pub const CATCH_EXTENSIONS: &[&str] = &[
    "mp4", "mkv", "webm", "avi", "mov", "m4v", "flv", "wmv", "mpg", "mpeg", "ts", "m2ts", "3gp",
    "ogv",
];

/// Every type that may be on the list: video only. The browser extension keeps the same list
/// (VIDEO_EXT in extension/src/background.js), so the two must change together.
pub const VIDEO_EXTENSIONS: &[&str] = &[
    "mp4", "mkv", "webm", "avi", "mov", "m4v", "flv", "wmv", "mpg", "mpeg", "ts", "m2ts", "3gp",
    "ogv", "mts", "vob", "f4v", "asf", "rm", "rmvb", "divx", "mxf",
];

/// The list 1.0.0 builds shipped with (any file type); a settings file still holding it gets the
/// video-only one
const OLD_CATCH_EXTENSIONS: &[&str] = &[
    "zip", "rar", "7z", "gz", "xz", "bz2", "tar", "zst", "iso", "exe", "msi", "deb", "rpm",
    "appimage", "dmg", "apk", "pdf", "epub", "mp4", "mkv", "webm", "avi", "mov", "m4v", "mp3",
    "m4a", "flac", "wav", "ogg", "opus",
];

impl Default for Catch {
    fn default() -> Self {
        Catch {
            enabled: true,
            extensions: CATCH_EXTENSIONS.iter().map(|s| s.to_string()).collect(),
            min_size_mb: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Settings {
    pub speed_limit_kbps: u64,
    pub folders: Folders,
    pub schedule: Schedule,
    pub catch: Catch,
    pub clipboard: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            speed_limit_kbps: config::get().default_speed_limit,
            folders: Folders::default(),
            schedule: Schedule::default(),
            catch: Catch::default(),
            clipboard: true,
        }
    }
}

pub struct Store {
    path: PathBuf,
    inner: RwLock<Settings>,
    changed: tokio::sync::watch::Sender<u64>,
}

impl Store {
    pub fn load(path: PathBuf) -> Self {
        let mut settings: Settings = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .map(|v| {
                // Start from the defaults so a file from an older version (or Docker's
                // {"speed_limit_kbps": N}) fills in the rest
                let mut base = serde_json::to_value(Settings::default()).unwrap();
                merge(&mut base, &v);
                serde_json::from_value(base).unwrap_or_default()
            })
            .unwrap_or_default();
        if settings.folders.video.is_empty() {
            settings.folders = Folders::default();
        }
        if settings.catch.extensions.iter().map(String::as_str).eq(OLD_CATCH_EXTENSIONS.iter().copied()) {
            settings.catch.extensions = Catch::default().extensions;
        }
        // Anything else that isn't video (added by hand to an older version) can't be caught
        settings.catch.extensions.retain(|e| VIDEO_EXTENSIONS.contains(&e.as_str()));
        Store { path, inner: RwLock::new(settings), changed: tokio::sync::watch::channel(0).0 }
    }

    pub fn get(&self) -> Settings {
        self.inner.read().clone()
    }

    pub fn speed_limit(&self) -> u64 {
        self.inner.read().speed_limit_kbps
    }

    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changed.subscribe()
    }

    fn save(&self, settings: &Settings) -> std::io::Result<()> {
        write_atomic(&self.path, serde_json::to_string_pretty(settings).unwrap().as_bytes())
    }

    /// Apply the keys present in a POST body; Err carries the message for the 400 answer.
    pub fn update(&self, body: &Value) -> Result<Settings, String> {
        let mut next = self.get();
        if let Some(raw) = body.get("speed_limit_kbps") {
            next.speed_limit_kbps = parse_kbps(raw).ok_or_else(|| {
                "speed_limit_kbps must be a whole number of KB/s (0 for no limit).".to_string()
            })?;
        }
        if let Some(folders) = body.get("folders") {
            let map = folders.as_object().ok_or("folders must be an object.")?;
            for (key, value) in map {
                let path = value.as_str().map(str::trim).unwrap_or_default();
                if !PathBuf::from(path).is_absolute() {
                    return Err(format!("The {key} folder must be a full path."));
                }
                *next.folders.slot(key).ok_or_else(|| format!("Unknown folder: {key}."))? = path.to_string();
            }
        }
        if let Some(schedule) = body.get("schedule") {
            let mut base = serde_json::to_value(&next.schedule).unwrap();
            merge(&mut base, schedule);
            let schedule: Schedule =
                serde_json::from_value(base).map_err(|_| "That schedule isn't valid.".to_string())?;
            for time in [&schedule.start, &schedule.stop] {
                if parse_hhmm(time).is_none() {
                    return Err(format!("{time} isn't a time; use HH:MM."));
                }
            }
            if !["scheduled", "queue"].contains(&schedule.scope.as_str()) {
                return Err("schedule.scope must be \"scheduled\" or \"queue\".".into());
            }
            if !["nothing", "sleep", "shutdown"].contains(&schedule.on_empty.as_str()) {
                return Err("schedule.on_empty must be \"nothing\", \"sleep\" or \"shutdown\".".into());
            }
            if schedule.days.iter().any(|d| *d > 6) {
                return Err("schedule.days go from 0 (Monday) to 6 (Sunday).".into());
            }
            next.schedule = schedule;
        }
        if let Some(catch) = body.get("catch") {
            let mut base = serde_json::to_value(&next.catch).unwrap();
            merge(&mut base, catch);
            let mut catch: Catch =
                serde_json::from_value(base).map_err(|_| "Those catch rules aren't valid.".to_string())?;
            catch.extensions = catch
                .extensions
                .iter()
                .map(|e| e.trim().trim_start_matches('.').to_lowercase())
                .filter(|e| !e.is_empty())
                .collect();
            if let Some(other) = catch.extensions.iter().find(|e| !VIDEO_EXTENSIONS.contains(&e.as_str())) {
                return Err(format!("Only video files are caught, and .{other} isn't one. Video types: {}.", VIDEO_EXTENSIONS.join(", ")));
            }
            let mut seen = std::collections::HashSet::new();
            catch.extensions.retain(|e| seen.insert(e.clone()));
            catch.min_size_mb = catch.min_size_mb.max(0.0);
            next.catch = catch;
        }
        if let Some(clipboard) = body.get("clipboard") {
            next.clipboard = clipboard.as_bool().ok_or("clipboard must be true or false.")?;
        }
        self.save(&next).map_err(|e| format!("Couldn't save the settings: {e}"))?;
        *self.inner.write() = next.clone();
        self.changed.send_modify(|v| *v += 1);
        Ok(next)
    }

    pub fn to_json(&self) -> Value {
        json!(self.get())
    }
}

/// Python's `int(value or 0)` for what JSON can carry, refusing negatives.
fn parse_kbps(raw: &Value) -> Option<u64> {
    let n: f64 = match raw {
        Value::Null => 0.0,
        Value::Bool(b) => *b as u8 as f64,
        Value::Number(n) => n.as_f64()?.trunc(),
        Value::String(s) if s.is_empty() => 0.0,
        Value::String(s) => s.trim().parse::<i64>().ok()? as f64,
        _ => return None,
    };
    (n >= 0.0 && n.is_finite()).then_some(n as u64)
}

pub fn parse_hhmm(s: &str) -> Option<(u32, u32)> {
    let (h, m) = s.split_once(':')?;
    let (h, m) = (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?);
    (h < 24 && m < 60).then_some((h, m))
}

fn merge(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            for (k, v) in p {
                match b.get_mut(k) {
                    Some(slot) if slot.is_object() && v.is_object() => merge(slot, v),
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, p) => *b = p.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_catch_list_becomes_video_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, json!({"catch": {"enabled": true, "extensions": OLD_CATCH_EXTENSIONS, "min_size_mb": 1}}).to_string()).unwrap();
        assert_eq!(Store::load(path.clone()).get().catch.extensions, CATCH_EXTENSIONS);
        // A list the user chose stays, without what isn't video
        std::fs::write(&path, json!({"catch": {"extensions": ["zip", "mp4", "vob"]}}).to_string()).unwrap();
        let store = Store::load(path);
        assert_eq!(store.get().catch.extensions, ["mp4", "vob"]);
        // ... and can't be given other types
        assert!(store.update(&json!({"catch": {"extensions": ["mkv", ".PDF"]}})).unwrap_err().contains(".pdf isn't one"));
        assert_eq!(store.update(&json!({"catch": {"extensions": [" .MKV", "mp4"]}})).unwrap().catch.extensions, ["mkv", "mp4"]);
    }

    #[test]
    fn kbps_like_python_int() {
        assert_eq!(parse_kbps(&json!(512)), Some(512));
        assert_eq!(parse_kbps(&json!("256")), Some(256));
        assert_eq!(parse_kbps(&json!(5.7)), Some(5));
        assert_eq!(parse_kbps(&json!(null)), Some(0));
        assert_eq!(parse_kbps(&json!("")), Some(0));
        assert_eq!(parse_kbps(&json!(-1)), None);
        assert_eq!(parse_kbps(&json!("abc")), None);
        assert_eq!(parse_kbps(&json!([1])), None);
    }
}
