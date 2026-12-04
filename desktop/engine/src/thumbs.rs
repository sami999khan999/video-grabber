//! Small pictures of downloaded files: a frame of a video, the cover of a song. Made by ffmpeg
//! when first asked for, then kept in the data folder.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::{config, tools, util};

/// A folder full of videos asks for all its pictures at once
static SLOTS: Semaphore = Semaphore::const_new(2);

/// The picture for a file, or None when it has none (a song without a cover)
pub async fn get(file: &Path) -> Option<PathBuf> {
    let meta = tokio::fs::metadata(file).await.ok()?;
    let key = format!("2|{}|{}|{:?}", file.display(), meta.len(), meta.modified().ok());
    let dir = config::get().data_dir.join("thumbs");
    let target = dir.join(format!("{}.jpg", &hex::encode(Sha256::digest(key))[..24]));
    let _slot = SLOTS.acquire().await.ok()?;
    if !target.is_file() {
        tokio::fs::create_dir_all(&dir).await.ok()?;
        // An empty file remembers that there's nothing to show
        let picture = frame(file).await.unwrap_or_default();
        util::write_atomic(&target, &picture).ok()?;
    }
    (tokio::fs::metadata(&target).await.ok()?.len() > 0).then_some(target)
}

async fn frame(file: &Path) -> Option<Vec<u8>> {
    let mut ffmpeg = tools::paths().ffmpeg?;
    if ffmpeg.is_dir() {
        ffmpeg.push(format!("ffmpeg{}", std::env::consts::EXE_SUFFIX));
    }
    // Past the opening logos when it's long enough; a cover only exists at the start
    for start in ["60", "5", "0"] {
        let mut cmd = tokio::process::Command::new(&ffmpeg);
        cmd.args(["-v", "error"]);
        // Even "-ss 0" makes ffmpeg miss a cover
        if start != "0" {
            cmd.args(["-ss", start]);
        }
        cmd.arg("-i").arg(file);
        cmd.args(["-map", "0:v:0", "-frames:v", "1", "-vf", "thumbnail=30,scale=320:-2", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"]);
        cmd.stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        util::hide_window(&mut cmd);
        let out = tokio::time::timeout(Duration::from_secs(20), cmd.output()).await.ok()?.ok()?;
        if !out.stdout.is_empty() {
            return Some(out.stdout);
        }
    }
    None
}
