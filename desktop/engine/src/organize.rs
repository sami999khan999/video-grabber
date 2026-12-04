//! Changing what's in the download folders from the Saved view: new folders, renaming, moving,
//! copying, the trash. Everything stays inside the download folders.

use std::path::{Component, Path, PathBuf};

use crate::files::{inside, safe_filename, split_name, unique_path};

/// A file or folder below a download folder: not the folder itself, nor hidden work files
pub fn item(root: &Path, relative: &str) -> Result<PathBuf, String> {
    place_in(root, relative)
        .filter(|p| root.canonicalize().is_ok_and(|r| r != *p))
        .ok_or_else(|| "That file isn't there any more.".into())
}

/// A folder to put things in: the download folder itself ("") or one below it
pub fn folder(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let _ = std::fs::create_dir_all(root);
    place_in(root, relative).filter(|p| p.is_dir()).ok_or_else(|| "That folder isn't there any more.".into())
}

fn place_in(root: &Path, relative: &str) -> Option<PathBuf> {
    let hidden = Path::new(relative).components().any(|c| matches!(c, Component::Normal(n) if n.to_string_lossy().starts_with('.')));
    if hidden { None } else { inside(root, relative) }
}

fn clean_name(name: &str) -> Result<String, String> {
    // A name starting with a dot would hide the file
    let name = name.replace(['/', '\\'], "_");
    let name = name.trim().trim_start_matches('.').trim();
    if name.is_empty() { Err("Give it a name.".into()) } else { Ok(safe_filename(name)) }
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// A free place for `path` in `dir`: "name (1).mp4" when the name is taken
fn free_in(dir: &Path, path: &Path) -> PathBuf {
    let name = name_of(path);
    let (stem, ext) = if path.is_dir() { (name, String::new()) } else { split_name(&name) };
    unique_path(dir, &stem, &ext)
}

pub fn new_folder(parent: &Path, name: &str) -> Result<String, String> {
    let target = unique_path(parent, &clean_name(name)?, "");
    std::fs::create_dir(&target).map_err(|e| format!("Couldn't make the folder: {e}"))?;
    Ok(name_of(&target))
}

pub fn rename(path: &Path, name: &str) -> Result<String, String> {
    let target = path.with_file_name(clean_name(name)?);
    if target == path {
        return Ok(name_of(&target));
    }
    // On Windows and macOS "film.mp4" and "Film.mp4" are the same file, which may be renamed
    if target.exists() && target.canonicalize().ok() != path.canonicalize().ok() {
        return Err(format!("There's already a \"{}\" here.", name_of(&target)));
    }
    std::fs::rename(path, &target).map_err(|e| format!("Couldn't rename it: {e}"))?;
    Ok(name_of(&target))
}

pub fn transfer(path: &Path, dir: &Path, copy: bool) -> Result<(), String> {
    if dir.starts_with(path) {
        return Err(format!("\"{}\" can't go inside itself.", name_of(path)));
    }
    if !copy && path.parent() == Some(dir) {
        return Ok(());
    }
    let target = free_in(dir, path);
    if !copy && std::fs::rename(path, &target).is_ok() {
        return Ok(());
    }
    // A copy, or a move to another drive
    if let Err(e) = copy_all(path, &target) {
        let _ = if target.is_dir() { std::fs::remove_dir_all(&target) } else { std::fs::remove_file(&target) };
        return Err(format!("Couldn't copy \"{}\": {e}", name_of(path)));
    }
    if copy {
        return Ok(());
    }
    let removed = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
    removed.map_err(|e| format!("It was copied, but the original couldn't be removed: {e}"))
}

fn copy_all(from: &Path, to: &Path) -> std::io::Result<()> {
    if !from.is_dir() {
        return std::fs::copy(from, to).map(|_| ());
    }
    std::fs::create_dir(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        copy_all(&entry.path(), &to.join(entry.file_name()))?;
    }
    Ok(())
}

pub fn to_trash(path: &Path) -> Result<(), String> {
    trash::delete(path).map_err(|e| format!("Couldn't move \"{}\" to the trash: {e}", name_of(path)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn organizes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().join("Video");
        std::fs::create_dir_all(root.join(".vg-work")).unwrap();
        std::fs::write(root.join("a.mp4"), b"a").unwrap();
        std::fs::write(root.join("b.mp4"), b"b").unwrap();

        assert_eq!(new_folder(&root, "Show").unwrap(), "Show");
        assert_eq!(new_folder(&root, "Show").unwrap(), "Show (1)");
        assert!(rename(&root.join("a.mp4"), "b.mp4").unwrap_err().contains("already"));
        assert_eq!(rename(&root.join("a.mp4"), "../c.mp4").unwrap(), "_c.mp4");
        assert!(rename(&root.join("b.mp4"), " . ").is_err());

        let show = folder(&root, "Show").unwrap();
        transfer(&item(&root, "b.mp4").unwrap(), &show, true).unwrap();
        transfer(&item(&root, "b.mp4").unwrap(), &show, false).unwrap();
        assert!(show.join("b.mp4").exists() && show.join("b (1).mp4").exists() && !root.join("b.mp4").exists());
        transfer(&show, &root, true).unwrap();
        assert!(root.join("Show (2)/b.mp4").exists());
        assert!(transfer(&show, &show, false).unwrap_err().contains("itself"));

        // The download folder itself, work files and anything outside are off limits
        assert!(item(&root, "").is_err() && item(&root, ".").is_err());
        assert!(item(&root, ".vg-work").is_err());
        assert!(item(&root, "..").is_err());
        assert!(folder(&root, "").is_ok());
    }
}
