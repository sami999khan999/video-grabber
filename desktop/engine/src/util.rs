use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// Seconds since the epoch, like Python's time.time()
pub fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// Write a file so a crash halfway never leaves half of it: a temporary file, then a rename.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!(
        "{}.tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    std::fs::write(&tmp, data)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)
}

/// Python's `max(items, key=...)`: the first of the largest, not the last as Iterator::max_by gives.
#[allow(clippy::neg_cmp_op_on_partial_ord)]
pub fn first_max_by<T, K: PartialOrd>(items: impl IntoIterator<Item = T>, key: impl Fn(&T) -> K) -> Option<T> {
    let mut best: Option<(T, K)> = None;
    for item in items {
        let k = key(&item);
        match &best {
            Some((_, bk)) if !(k > *bk) => {}
            _ => best = Some((item, k)),
        }
    }
    best.map(|(item, _)| item)
}

/// What an AppImage changes for its own programs, undone: the ones on this computer crash with the
/// libraries it brings (ffmpeg did, and videos lost their sound). None: the variable goes.
fn outside_env(vars: impl Iterator<Item = (String, String)>, appdir: &str) -> Vec<(String, Option<String>)> {
    vars.filter_map(|(name, value)| {
        if name == "GTK_THEME" || name.starts_with("WEBKIT_") {
            return Some((name, None));
        }
        if !value.contains(appdir) {
            return None;
        }
        let kept: Vec<&str> = value.split(':').filter(|part| !part.is_empty() && !part.starts_with(appdir)).collect();
        Some((name, (!kept.is_empty()).then(|| kept.join(":"))))
    })
    .collect()
}

fn env_changes() -> Vec<(String, Option<String>)> {
    match std::env::var("APPDIR") {
        Ok(dir) if cfg!(target_os = "linux") && dir.len() > 1 => {
            outside_env(std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))), &dir)
        }
        _ => vec![],
    }
}

/// Starts a console program on Windows without a console window (it still gets a hidden console)
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// For every program that isn't part of the app: no console window on Windows, and on Linux the
/// environment it would have without the app.
pub fn foreign(cmd: &mut tokio::process::Command) {
    for (name, value) in env_changes() {
        match value {
            Some(value) => cmd.env(name, value),
            None => cmd.env_remove(name),
        };
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
}

/// Open a file, folder or address in the program this computer uses for it
pub fn open(target: impl AsRef<std::ffi::OsStr>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut cmd = std::process::Command::new("xdg-open");
        for (name, value) in env_changes() {
            match value {
                Some(value) => cmd.env(name, value),
                None => cmd.env_remove(name),
            };
        }
        cmd.arg(target.as_ref()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        if let Ok(mut child) = cmd.spawn() {
            // It can stay as long as the program it opened: only a quick end says how it went
            for _ in 0..15 {
                if let Ok(Some(status)) = child.try_wait() {
                    return if status.success() { Ok(()) } else { Err("there's no program for it".into()) };
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            std::thread::spawn(move || child.wait());
            return Ok(());
        }
    }
    opener::open(target).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn programs_outside_the_appimage_get_their_own_environment() {
        let vars = [
            ("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib/:/tmp/.mount_a/lib/:"),
            ("PATH", "/tmp/.mount_a/usr/bin/:/usr/bin:/bin"),
            ("PYTHONHOME", "/tmp/.mount_a/usr/"),
            ("HOME", "/home/me"),
        ];
        let changes = outside_env(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())), "/tmp/.mount_a");
        assert_eq!(
            changes,
            [("LD_LIBRARY_PATH".into(), None), ("PATH".into(), Some("/usr/bin:/bin".into())), ("PYTHONHOME".to_string(), None)]
        );
    }

    #[test]
    fn first_max_keeps_the_first_on_ties() {
        let items = vec![("a", 1), ("b", 3), ("c", 3), ("d", 2)];
        assert_eq!(first_max_by(items, |x| x.1).unwrap().0, "b");
    }
}
