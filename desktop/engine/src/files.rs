//! Where finished files go: the Video and Music folders, clean names, no overwrites.

use std::path::{Path, PathBuf};

pub const CATEGORIES: [&str; 2] = ["video", "music"];

/// The category a yt-dlp download goes to, from the format asked for
pub fn category_for_format(format_id: &str) -> &'static str {
    if format_id.starts_with("audio") { "music" } else { "video" }
}

/// The category of a plain file, from its name: audio is music, everything else is video
pub fn category_for_name(name: &str) -> &'static str {
    match name.to_lowercase().rsplit('.').next().unwrap_or("") {
        "mp3" | "m4a" | "aac" | "flac" | "wav" | "ogg" | "opus" | "wma" | "aiff" | "alac" => "music",
        _ => "video",
    }
}

/// File systems take names of up to 255 bytes, and letters outside English take 2 to 4 each.
/// This leaves room for " (12)" and the extension.
const MAX_STEM_BYTES: usize = 220;

fn cut_bytes(s: &str, max: usize) -> &str {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// jobs.py safe_title: letters, digits and a few marks; "video" when nothing is left.
pub fn safe_title(title: &str) -> String {
    let kept: String = title.chars().filter(|c| c.is_alphanumeric() || " .-_()[]".contains(*c)).collect();
    // Windows refuses names ending in a dot or a space
    let name: String = kept.trim().chars().take(180).collect();
    let name = cut_bytes(&name, MAX_STEM_BYTES).trim_end_matches(['.', ' ']).to_string();
    let reserved = ["con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "lpt1", "lpt2", "lpt3"];
    if name.is_empty() || reserved.contains(&name.to_lowercase().as_str()) {
        return "video".into();
    }
    name
}

/// A file name for something the browser named (kept as is, minus what no file system takes)
pub fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let cleaned: String = base
        .chars()
        .map(|c| if "<>:\"|?*".contains(c) || c.is_control() { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() || cleaned.starts_with('.') && cleaned.len() < 2 {
        "download".into()
    } else {
        // Cut the name, not the extension
        let (stem, ext) = split_name(&cleaned);
        let (stem, ext) = if ext.len() > 20 { (cleaned.as_str(), "") } else { (stem.as_str(), ext.as_str()) };
        format!("{}{ext}", cut_bytes(stem, MAX_STEM_BYTES).trim_end())
    }
}

/// `dir/name.ext`, or `dir/name (1).ext`, `(2)`… when taken
pub fn unique_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let make = |n: usize| {
        let stem = if n == 0 { stem.to_string() } else { format!("{stem} ({n})") };
        dir.join(format!("{stem}{ext}"))
    };
    (0..).map(make).find(|p| !p.exists()).unwrap()
}

/// Split "name.tar.gz" style names for unique_path
pub fn split_name(name: &str) -> (String, String) {
    let lower = name.to_lowercase();
    for double in [".tar.gz", ".tar.xz", ".tar.bz2", ".tar.zst"] {
        if lower.ends_with(double) && name.len() > double.len() {
            let at = name.len() - double.len();
            return (name[..at].to_string(), name[at..].to_string());
        }
    }
    match name.rfind('.') {
        Some(at) if at > 0 => (name[..at].to_string(), name[at..].to_string()),
        _ => (name.to_string(), String::new()),
    }
}

/// Move a finished file to its folder under a free name; returns where it went.
pub fn place(file: &Path, dir: &Path, stem: &str, ext: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let target = unique_path(dir, stem, ext);
    match std::fs::rename(file, &target) {
        Ok(()) => Ok(target),
        Err(_) => {
            std::fs::copy(file, &target)?;
            std::fs::remove_file(file)?;
            Ok(target)
        }
    }
}

/// Where unfinished downloads of a category are worked on
pub fn work_root(category_dir: &Path) -> PathBuf {
    category_dir.join(".vg-work")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(safe_title("Hello: World / Part 1?"), "Hello World  Part 1");
        assert_eq!(safe_title("???"), "video");
        assert_eq!(safe_title("Ending dots..."), "Ending dots");
        assert_eq!(safe_filename("../evil/na:me?.zip"), "na_me_.zip");
        assert_eq!(split_name("a.tar.gz"), ("a".into(), ".tar.gz".into()));
        assert_eq!(split_name("noext"), ("noext".into(), "".into()));
        assert_eq!(split_name(".bashrc"), (".bashrc".into(), "".into()));
        assert_eq!(category_for_name("Clip.MP4"), "video");
        assert_eq!(category_for_name("song.FLAC"), "music");
        assert_eq!(category_for_name("x.tar.gz"), "video");
        assert_eq!(category_for_format("audio-mp3"), "music");
    }

    #[test]
    fn long_names_fit_the_file_system() {
        let long = "ভিডিও".repeat(60);
        assert!(safe_title(&long).len() <= MAX_STEM_BYTES);
        let name = safe_filename(&format!("{long}.mp4"));
        assert!(name.len() <= 240 && name.ends_with(".mp4"), "{name}");
        assert!(safe_filename(&format!("a.{}", "x".repeat(400))).len() <= MAX_STEM_BYTES);
    }

    #[test]
    fn unique_names() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.mp4"), b"x").unwrap();
        std::fs::write(dir.path().join("a (1).mp4"), b"x").unwrap();
        assert_eq!(unique_path(dir.path(), "a", ".mp4"), dir.path().join("a (2).mp4"));
    }
}
