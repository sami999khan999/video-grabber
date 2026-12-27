//! yt-dlp, ffmpeg and deno: found in the app's data folder (downloaded on first run, checked
//! against the published SHA-256 sums) or, failing that, on the PATH. A new yt-dlp release is fetched daily.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use futures_util::StreamExt;
use parking_lot::RwLock;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{config, util};

const EXE: &str = if cfg!(windows) { ".exe" } else { "" };
const UPDATE_EVERY_SECS: f64 = 24.0 * 3600.0;

/// The fragment fix for HLS pieces dressed up as images (disguise.py), as a yt-dlp plugin
const DISGUISE_PLUGIN: &str = include_str!("../plugins/yt_dlp_plugins/postprocessor/vg_unmask.py");

#[derive(Debug, Clone, Default)]
pub struct Paths {
    pub ytdlp: Option<PathBuf>,
    /// The folder holding ffmpeg and ffprobe, or the ffmpeg binary
    pub ffmpeg: Option<PathBuf>,
    pub deno: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Install {
    pub active: bool,
    pub tool: Option<String>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

static PATHS: LazyLock<RwLock<Option<Paths>>> = LazyLock::new(|| RwLock::new(None));
static INSTALL: LazyLock<RwLock<Install>> = LazyLock::new(|| RwLock::new(Install::default()));
static VERSIONS: LazyLock<RwLock<Vec<(String, String)>>> = LazyLock::new(|| RwLock::new(vec![]));

/// yt-dlp's folder build, one folder per release (ytdlp/<release>/yt-dlp), with the one in use
/// named in ytdlp/current. The one-file build unpacks itself (85 MB) on every run, which made
/// each run seconds slower on Windows; and a new release goes in beside a running one.
fn ytdlp_root() -> PathBuf {
    config::get().tools_dir().join("ytdlp")
}
fn ytdlp_release() -> Option<String> {
    let text = std::fs::read_to_string(ytdlp_root().join("current")).ok()?;
    Some(text.trim().to_string()).filter(|r| is_release(r))
}
fn managed_ytdlp() -> Option<PathBuf> {
    let release = ytdlp_release()?;
    Some(ytdlp_root().join(release).join(format!("yt-dlp{EXE}"))).filter(|p| p.is_file())
}
/// The one-file yt-dlp earlier versions put in the tools folder; replaced at the first update
fn old_managed_ytdlp() -> PathBuf {
    config::get().tools_dir().join(format!("yt-dlp{EXE}"))
}
/// A release name that is safe as a folder name (yt-dlp's look like 2026.12.12)
fn is_release(name: &str) -> bool {
    !name.is_empty() && name.len() <= 40 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}
fn managed_ffmpeg_dir() -> PathBuf {
    config::get().tools_dir().join("ffmpeg")
}
fn managed_deno() -> PathBuf {
    config::get().tools_dir().join(format!("deno{EXE}"))
}

pub fn plugin_dir() -> PathBuf {
    config::get().data_dir.join("plugins")
}

/// Find a program on the PATH
fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|dir| dir.join(format!("{name}{EXE}"))).find(|p| p.is_file())
}

fn discover() -> Paths {
    let ffmpeg_dir = managed_ffmpeg_dir();
    Paths {
        ytdlp: managed_ytdlp()
            .or_else(|| Some(old_managed_ytdlp()).filter(|p| p.is_file()))
            .or_else(|| which("yt-dlp")),
        ffmpeg: Some(ffmpeg_dir.clone())
            .filter(|d| d.join(format!("ffmpeg{EXE}")).is_file())
            .or_else(|| which("ffmpeg")),
        deno: Some(managed_deno()).filter(|p| p.is_file()).or_else(|| which("deno")),
    }
}

pub fn paths() -> Paths {
    if let Some(p) = PATHS.read().clone() {
        return p;
    }
    let p = discover();
    *PATHS.write() = Some(p.clone());
    p
}

fn refresh() {
    *PATHS.write() = Some(discover());
    VERSIONS.write().clear();
}

/// Write the plugin and look for the tools; call once at start
pub fn init() {
    // --plugin-dirs DIR looks for DIR/<package>/yt_dlp_plugins/...
    let root = plugin_dir();
    let _ = std::fs::remove_dir_all(&root);
    let dir = root.join("video-grabber").join("yt_dlp_plugins").join("postprocessor");
    let _ = std::fs::create_dir_all(&dir);
    let _ = util::write_atomic(&dir.join("vg_unmask.py"), DISGUISE_PLUGIN.as_bytes());
    crate::ytdlp::Unpacked::sweep();
    remove_old_ytdlp();
    refresh();
}

pub fn ready() -> bool {
    let p = paths();
    p.ytdlp.is_some() && p.ffmpeg.is_some()
}

async fn version_of(program: &Path, arg: &str) -> Option<String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.arg(arg).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    util::foreign(&mut cmd);
    // In a group, so a timeout also ends what yt-dlp.exe unpacked and started
    let child = crate::ytdlp::spawn(&mut cmd).ok()?;
    let out = tokio::time::timeout(std::time::Duration::from_secs(20), child.wait_with_output()).await.ok()?.ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().next()?.trim().to_string();
    Some(match line.strip_prefix("ffmpeg version ") {
        Some(rest) => rest.split_whitespace().next().unwrap_or(rest).to_string(),
        None => line.strip_prefix("deno ").map(|r| r.split_whitespace().next().unwrap_or(r).to_string()).unwrap_or(line),
    })
}

fn source_of(path: &Option<PathBuf>) -> &'static str {
    match path {
        Some(p) if p.starts_with(config::get().tools_dir()) => "managed",
        Some(_) => "system",
        None => "missing",
    }
}

/// GET /api/tools/
pub async fn status() -> Value {
    let p = paths();
    if VERSIONS.read().is_empty() {
        let mut versions = vec![];
        if let Some(y) = &p.ytdlp {
            versions.push(("yt-dlp".into(), version_of(y, "--version").await.unwrap_or_default()));
        }
        if let Some(f) = &p.ffmpeg {
            let bin = if f.is_dir() { f.join(format!("ffmpeg{EXE}")) } else { f.clone() };
            versions.push(("ffmpeg".into(), version_of(&bin, "-version").await.unwrap_or_default()));
        }
        if let Some(d) = &p.deno {
            versions.push(("deno".into(), version_of(d, "--version").await.unwrap_or_default()));
        }
        *VERSIONS.write() = versions;
    }
    let versions = VERSIONS.read().clone();
    let version = |name: &str| versions.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
    let tool = |name: &str, path: &Option<PathBuf>| {
        json!({
            "name": name,
            "path": path.as_ref().map(|p| p.to_string_lossy()),
            "source": source_of(path),
            "version": version(name),
        })
    };
    json!({
        "ready": ready(),
        "tools": [tool("yt-dlp", &p.ytdlp), tool("ffmpeg", &p.ffmpeg), tool("deno", &p.deno)],
        "install": INSTALL.read().clone(),
    })
}

struct Asset {
    url: String,
    sums_url: String,
    name: String,
}

fn arch() -> &'static str {
    if cfg!(target_arch = "aarch64") { "aarch64" } else { "x86_64" }
}

fn ytdlp_asset(release: &str) -> Asset {
    let name = match (cfg!(windows), arch()) {
        (true, "aarch64") => "yt-dlp_win_arm64.zip",
        (true, _) => "yt-dlp_win.zip",
        (false, "aarch64") => "yt-dlp_linux_aarch64.zip",
        _ => "yt-dlp_linux.zip",
    };
    let base = format!("https://github.com/yt-dlp/yt-dlp/releases/download/{release}");
    Asset { url: format!("{base}/{name}"), sums_url: format!("{base}/SHA2-256SUMS"), name: name.into() }
}

/// The name of yt-dlp's newest release
async fn latest_ytdlp_release() -> Result<String, String> {
    let info: Value = client()
        .get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Couldn't ask GitHub for the newest yt-dlp: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Couldn't read GitHub's answer about yt-dlp: {e}"))?;
    info["tag_name"]
        .as_str()
        .filter(|t| is_release(t))
        .map(String::from)
        .ok_or_else(|| "GitHub didn't name yt-dlp's newest release.".into())
}

fn ffmpeg_asset() -> Asset {
    let platform = match (cfg!(windows), arch()) {
        (true, "aarch64") => "winarm64",
        (true, _) => "win64",
        (false, "aarch64") => "linuxarm64",
        _ => "linux64",
    };
    let ext = if cfg!(windows) { "zip" } else { "tar.xz" };
    let name = format!("ffmpeg-master-latest-{platform}-gpl.{ext}");
    let base = "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest";
    Asset { url: format!("{base}/{name}"), sums_url: format!("{base}/checksums.sha256"), name }
}

fn deno_asset() -> Asset {
    let target = if cfg!(windows) { "pc-windows-msvc" } else { "unknown-linux-gnu" };
    let name = format!("deno-{}-{target}.zip", arch());
    let base = "https://github.com/denoland/deno/releases/latest/download";
    Asset { url: format!("{base}/{name}"), sums_url: format!("{base}/{name}.sha256sum"), name }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("video-grabber-desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("http client")
}

/// The expected hash of `name` in a sums file ("<hex>  <name>" lines, or a lone hash)
fn expected_hash(sums: &str, name: &str) -> Option<String> {
    let is_hash = |t: &str| t.len() == 64 && t.chars().all(|c| c.is_ascii_hexdigit());
    for line in sums.lines() {
        let mut parts = line.split_whitespace();
        if let (Some(hash), Some(file)) = (parts.next(), parts.next()) {
            if is_hash(hash) && file.trim_start_matches('*').trim_start_matches("./") == name {
                return Some(hash.to_lowercase());
            }
        }
    }
    // A sums file for one asset may hold just the hash (or "Hash: …" style text)
    let hashes: Vec<&str> = sums.split(|c: char| !c.is_ascii_hexdigit()).filter(|t| is_hash(t)).collect();
    match hashes.as_slice() {
        [only] => Some(only.to_lowercase()),
        _ => None,
    }
}

async fn download(asset: &Asset, tool: &str, to: &Path) -> Result<(), String> {
    let client = client();
    let sums = client
        .get(&asset.sums_url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Couldn't get the checksums for {tool}: {e}"))?
        .text()
        .await
        .map_err(|e| e.to_string())?;
    let expected = expected_hash(&sums, &asset.name).ok_or_else(|| format!("No checksum published for {}", asset.name))?;

    let resp = client
        .get(&asset.url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Couldn't download {tool}: {e}"))?;
    {
        let mut st = INSTALL.write();
        st.tool = Some(tool.into());
        st.downloaded = 0;
        st.total = resp.content_length();
    }
    if let Some(dir) = to.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
    }
    let mut file = tokio::fs::File::create(to).await.map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("The {tool} download broke off: {e}"))?;
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        INSTALL.write().downloaded += chunk.len() as u64;
    }
    file.flush().await.map_err(|e| e.to_string())?;
    let got = hex::encode(hasher.finalize());
    if got != expected {
        let _ = std::fs::remove_file(to);
        return Err(format!("The {tool} download doesn't match its published checksum; not using it."));
    }
    Ok(())
}

#[cfg(unix)]
fn make_executable(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}
#[cfg(not(unix))]
fn make_executable(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Take the named programs out of an archive into `dir` (any folder inside the archive)
fn extract(archive: &Path, wanted: &[&str], dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut found = 0;
    let name = archive.to_string_lossy().to_string();
    let mut save = |entry_name: &str, reader: &mut dyn Read| -> Result<(), String> {
        let base = entry_name.rsplit('/').next().unwrap_or(entry_name);
        if wanted.contains(&base) {
            let target = dir.join(base);
            let tmp = target.with_extension("partial");
            let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
            std::io::copy(reader, &mut out).map_err(|e| e.to_string())?;
            drop(out);
            make_executable(&tmp).map_err(|e| e.to_string())?;
            std::fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
            found += 1;
        }
        Ok(())
    };
    let file = std::fs::File::open(archive).map_err(|e| e.to_string())?;
    if name.ends_with(".zip") {
        let mut zip = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
            let entry_name = entry.name().map_err(|e| e.to_string())?.into_owned();
            save(&entry_name, &mut entry)?;
        }
    } else {
        let mut tar = tar::Archive::new(xz2::read::XzDecoder::new(file));
        for entry in tar.entries().map_err(|e| e.to_string())? {
            let mut entry = entry.map_err(|e| e.to_string())?;
            let entry_name = entry.path().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
            save(&entry_name, &mut entry)?;
        }
    }
    if found < wanted.len() {
        return Err(format!("{} didn't hold {}", archive.display(), wanted.join(" and ")));
    }
    Ok(())
}

/// Unpack yt-dlp's folder build into `dir`, its program renamed yt-dlp(.exe)
fn unpack_ytdlp(archive: &Path, dir: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = std::fs::File::open(archive).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut program: Option<PathBuf> = None;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        // enclosed_name refuses names that would land outside the folder
        let Some(name) = entry.enclosed_name() else { continue };
        let target = dir.join(&name);
        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = std::fs::File::create(&target).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        drop(out);
        // The program is the one file at the top (yt-dlp.exe, yt-dlp_linux, ...); the rest is in _internal
        if name.components().count() == 1 {
            program = Some(target.clone());
        }
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode & 0o777));
        }
    }
    let program = program.ok_or_else(|| format!("{} didn't hold yt-dlp", archive.display()))?;
    let named = dir.join(format!("yt-dlp{EXE}"));
    if program != named {
        std::fs::rename(&program, &named).map_err(|e| e.to_string())?;
    }
    make_executable(&named).map_err(|e| e.to_string())
}

/// The yt-dlp releases no longer in use, and the old one-file yt-dlp, removed. Only at start:
/// a yt-dlp that is running still loads parts of itself from its folder.
fn remove_old_ytdlp() {
    let Some(release) = ytdlp_release().filter(|_| managed_ytdlp().is_some()) else { return };
    if let Ok(entries) = std::fs::read_dir(ytdlp_root()) {
        for entry in entries.flatten() {
            if entry.path().is_dir() && entry.file_name() != release.as_str() {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    let _ = std::fs::remove_file(old_managed_ytdlp());
}

/// One yt-dlp install or update at a time
static YTDLP_BUSY: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Put yt-dlp's newest release in place, unless it already is (or `force`). Says which release
/// is in use and whether it is new.
async fn install_ytdlp(force: bool) -> Result<(String, bool), String> {
    let _busy = YTDLP_BUSY.lock().await;
    let release = latest_ytdlp_release().await?;
    let root = ytdlp_root();
    let installed = !force && ytdlp_release() == Some(release.clone()) && managed_ytdlp().is_some();
    if !installed {
        let asset = ytdlp_asset(&release);
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let archive = root.join(&asset.name);
        download(&asset, "yt-dlp", &archive).await?;
        let (from, dir) = (archive.clone(), root.join(&release));
        let unpacked = tokio::task::spawn_blocking(move || unpack_ytdlp(&from, &dir)).await.map_err(|e| e.to_string());
        let _ = std::fs::remove_file(&archive);
        if let Err(e) = unpacked.and_then(|r| r) {
            let _ = std::fs::remove_dir_all(root.join(&release));
            return Err(format!("Couldn't unpack yt-dlp: {e}"));
        }
        util::write_atomic(&root.join("current"), release.as_bytes()).map_err(|e| e.to_string())?;
        refresh();
    }
    mark_updated();
    Ok((release, !installed))
}

async fn install_archive(asset: Asset, tool: &str, wanted: Vec<String>, dir: PathBuf) -> Result<(), String> {
    let tmp = config::get().tools_dir().join(&asset.name);
    download(&asset, tool, &tmp).await?;
    let archive = tmp.clone();
    let result = tokio::task::spawn_blocking(move || {
        let wanted: Vec<&str> = wanted.iter().map(String::as_str).collect();
        extract(&archive, &wanted, &dir)
    })
    .await
    .map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&tmp);
    result
}

/// Download whatever is missing (or everything with `all`). Runs once at a time.
pub async fn install(all: bool) -> Result<(), String> {
    {
        let mut st = INSTALL.write();
        if st.active {
            return Ok(());
        }
        *st = Install { active: true, ..Default::default() };
    }
    let p = discover();
    let result = async {
        if all || p.ytdlp.is_none() {
            install_ytdlp(all).await?;
        }
        if all || p.ffmpeg.is_none() {
            let exe = |n: &str| format!("{n}{EXE}");
            install_archive(ffmpeg_asset(), "ffmpeg", vec![exe("ffmpeg"), exe("ffprobe")], managed_ffmpeg_dir()).await?;
        }
        if all || p.deno.is_none() {
            install_archive(deno_asset(), "deno", vec![format!("deno{EXE}")], config::get().tools_dir()).await?;
        }
        Ok::<(), String>(())
    }
    .await;
    refresh();
    let mut st = INSTALL.write();
    st.active = false;
    st.tool = None;
    st.error = result.as_ref().err().cloned();
    result
}

fn state_file() -> PathBuf {
    config::get().tools_dir().join("state.json")
}

fn mark_updated() {
    let _ = util::write_atomic(&state_file(), json!({"ytdlp_checked_at": util::now()}).to_string().as_bytes());
}

fn last_update() -> f64 {
    std::fs::read(state_file())
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v["ytdlp_checked_at"].as_f64())
        .unwrap_or(0.0)
}

fn has_managed_ytdlp() -> bool {
    managed_ytdlp().is_some() || old_managed_ytdlp().is_file()
}

/// Bring the managed yt-dlp to its newest release (a system one belongs to its package manager).
/// Its folder build can't update itself (`yt-dlp -U`), so a new release is downloaded instead.
pub async fn update_ytdlp() -> Result<String, String> {
    if !has_managed_ytdlp() {
        return Err("yt-dlp comes from the system here; update it with your package manager.".into());
    }
    let result = tokio::time::timeout(std::time::Duration::from_secs(600), install_ytdlp(false))
        .await
        .map_err(|_| "The yt-dlp update took too long.".to_string())?;
    VERSIONS.write().clear();
    let (release, new) = result?;
    Ok(if new { format!("Updated yt-dlp to {release}.") } else { format!("yt-dlp is up to date ({release}).") })
}

/// Check for a new yt-dlp once a day, in the background
pub fn spawn_daily_update() {
    tokio::spawn(async {
        loop {
            // The old one-file yt-dlp is replaced right away: it is the slow one
            let old = old_managed_ytdlp().is_file() && managed_ytdlp().is_none();
            if has_managed_ytdlp() && (old || util::now() - last_update() > UPDATE_EVERY_SECS) {
                match update_ytdlp().await {
                    Ok(msg) => tracing::info!("yt-dlp update: {msg}"),
                    Err(e) => tracing::warn!("yt-dlp update: {e}"),
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes() {
        let h = "a".repeat(64);
        assert_eq!(expected_hash(&format!("{h}  yt-dlp_linux\n{}  yt-dlp.exe", "b".repeat(64)), "yt-dlp_linux"), Some(h.clone()));
        assert_eq!(expected_hash(&format!("{}\n", h.to_uppercase()), "x.zip"), Some(h));
    }
}
