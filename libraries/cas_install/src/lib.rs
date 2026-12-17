//! File ownership and player-data preservation shared by CAS installers.
use anyhow::{Context, Result, bail};
use droplet_types::{CAS_TREE_FORMAT, TreeManifest};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::{Path, PathBuf},
};

mod bounded;
mod confined;
pub use bounded::{byte_batches, read_bounded, validate_recipe};
mod limits;
pub use confined::Root;
pub use limits::TRANSFER_LIMITS;
mod locking;
pub use locking::FileLock;
mod state;
pub use state::{read_state, update_state};
mod ownership;
pub use ownership::{InstallationLease, UninstallOutcome, install_directory_name};

pub const BACKUPS: &str = ".drop-cas-backups";
pub const INSTALLED_TREE: &str = ".drop-cas-tree.json";

pub fn normalize_relative_path(raw: &str) -> Result<String> {
    if raw.starts_with(['/', '\\']) {
        bail!("Absolute archive path: {raw}");
    }
    let replaced = raw.replace('\\', "/");
    let normalized = replaced
        .split('/')
        .filter(|part| !matches!(*part, "" | "."))
        .collect::<Vec<_>>()
        .join("/");
    validate_path(&normalized)?;
    Ok(normalized)
}

pub(crate) fn validate_path(relative: &str) -> Result<()> {
    if relative.is_empty()
        || relative.starts_with(['/', '\\'])
        || relative.contains([':', '\0', '\\'])
    {
        bail!("Invalid install path: {relative}");
    }
    for (index, part) in relative.split('/').enumerate() {
        if part.is_empty()
            || matches!(part, "." | "..")
            || (index == 0 && part.to_ascii_lowercase().starts_with(".drop-cas-"))
            || part.ends_with(['.', ' '])
            || part
                .chars()
                .any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
        {
            bail!("Invalid or reserved install path: {relative}");
        }
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && matches!(stem.as_bytes()[3], b'1'..=b'9'))
        {
            bail!("Reserved Windows device path: {relative}");
        }
    }
    Ok(())
}

pub fn validate_tree(tree: &TreeManifest) -> Result<()> {
    let mut paths = HashSet::new();
    for file in &tree.files {
        validate_path(&file.path)?;
        #[cfg(any(windows, target_os = "macos"))]
        let key = file.path.to_lowercase();
        #[cfg(not(any(windows, target_os = "macos")))]
        let key = file.path.clone();
        if !paths.insert(key) {
            bail!("Duplicate install path: {}", file.path);
        }
    }
    Ok(())
}

pub fn load_installed_tree(root: &Root) -> Result<Option<TreeManifest>> {
    let data = match root.read(&root.path().join(INSTALLED_TREE)) {
        Ok(data) => data,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let tree: TreeManifest = serde_json::from_slice(&data)
        .context("Cannot read the installed snapshot; refusing to replace installation state")?;
    if tree.format != CAS_TREE_FORMAT {
        bail!("Unsupported installed CAS snapshot format");
    }
    validate_tree(&tree)?;
    Ok(Some(tree))
}

fn hash_reader(mut file: impl Read) -> Result<String> {
    let mut hasher = blake3::Hasher::new();
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// Back up locally changed or unowned data before replacing it. The content hash
/// makes backups immutable and deduplicated across retries and track changes.
pub fn replace_file(
    root: &Root,
    relative: &str,
    staged: &Path,
    previous: Option<&TreeManifest>,
) -> Result<bool> {
    validate_path(relative)?;
    let target = root.path().join(relative);
    let mut backed_up = false;
    match root.metadata(&target) {
        Ok(metadata) => {
            if !metadata.is_file() {
                bail!("Refusing to replace non-regular install path: {relative}");
            }
            let current = root.hash_file(&target)?;
            let owned = previous
                .and_then(|tree| tree.files.iter().find(|f| f.path == relative))
                .is_some_and(|file| file.file_hash == current);
            if !owned {
                let backup = root.path().join(BACKUPS).join(&current).join(relative);
                let parent = backup.parent().context("Invalid backup path")?;
                root.create_dir_all(parent)?;
                if root.is_file(&backup) {
                    if root.hash_file(&backup)? != current {
                        bail!("Existing player-data backup failed verification: {relative}");
                    }
                } else {
                    let temporary =
                        backup.with_file_name(format!(".pending-{}.tmp", uuid::Uuid::new_v4()));
                    let saved = (|| -> Result<()> {
                        let mut temp = root.create_new(&temporary)?;
                        let mut original = root.open_file(&target)?;
                        std::io::copy(&mut original, &mut temp)?;
                        temp.flush()?;
                        temp.set_permissions(metadata.permissions())?;
                        temp.sync_all()?;
                        drop(temp);
                        drop(original);
                        if root.hash_file(&temporary)? != current {
                            bail!("Player file changed while being backed up: {relative}");
                        }
                        root.rename(&temporary, &backup)?;
                        Ok(())
                    })();
                    if saved.is_err() {
                        let _ = root.remove_file(&temporary);
                    }
                    saved?;
                }
                #[cfg(unix)]
                {
                    // Persist the file's directory entry and newly created backup
                    // ancestors before replacing the only original copy.
                    let mut directory = Some(parent);
                    while let Some(dir) = directory {
                        root.sync_directory(dir)?;
                        if dir == root.path() {
                            break;
                        }
                        directory = dir.parent();
                    }
                }
                // Never remove a player file if the backup failed or it changed.
                if root.hash_file(&target)? != current {
                    bail!("Player file changed during update: {relative}");
                }
                backed_up = true;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if let Some(parent) = target.parent() {
        root.create_dir_all(parent)?;
    }
    // Rust rename replaces a regular destination atomically on supported platforms.
    root.rename(staged, &target)
        .with_context(|| format!("Cannot install {relative}"))?;
    Ok(backed_up)
}

pub(crate) fn prune_empty_ancestors(
    root: &Root,
    directories: &HashSet<PathBuf>,
) -> Result<()> {
    let mut sorted: Vec<&PathBuf> = directories
        .iter()
        .filter(|dir| *dir != root.path() && dir.starts_with(root.path()))
        .collect();
    sorted.sort_by(|a, b| {
        b.components()
            .count()
            .cmp(&a.components().count())
            .then_with(|| a.cmp(b))
    });
    for dir in sorted {
        let mut cursor = dir.as_path();
        while cursor != root.path() && cursor.starts_with(root.path()) {
            match root.remove_dir(cursor) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) if error.kind() == std::io::ErrorKind::DirectoryNotEmpty => break,
                Err(error) => return Err(error.into()),
            }
            let Some(parent) = cursor.parent() else {
                break;
            };
            cursor = parent;
        }
    }
    Ok(())
}

pub fn remove_obsolete(
    root: &Root,
    previous: Option<&TreeManifest>,
    target: &TreeManifest,
) -> Result<usize> {
    validate_tree(target)?;
    let paths: HashSet<_> = target.files.iter().map(|file| file.path.as_str()).collect();
    let mut removed = 0;
    let mut empty_parents = HashSet::new();
    if let Some(previous) = previous {
        for file in &previous.files {
            validate_path(&file.path)?;
            if paths.contains(file.path.as_str()) {
                continue;
            }
            let path = root.path().join(&file.path);
            let metadata = match root.symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            if metadata.is_file()
                && metadata.len() == file.size
                && root.hash_file(&path)? == file.file_hash
            {
                root.remove_file(&path)?;
                removed += 1;
                if let Some(parent) = path.parent() {
                    empty_parents.insert(parent.to_path_buf());
                }
            }
        }
    }
    prune_empty_ancestors(root, &empty_parents)?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use droplet_types::TreeFileEntry;
    use std::fs;
    fn tree(path: &str, data: &[u8]) -> TreeManifest {
        TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: data.len() as u64,
            files: vec![TreeFileEntry {
                path: path.into(),
                size: data.len() as u64,
                executable: false,
                file_hash: blake3::hash(data).to_hex().to_string(),
            }],
        }
    }

    #[test]
    fn paths_reject_escape_device_and_internal_names_before_installing() {
        for bad in [
            "/absolute",
            "\\\\server\\file",
            "C:/outside",
            "../outside",
            "a/../outside",
            "a:stream",
            "NUL.txt",
            "COM1",
            "a/file.",
            "a/file ",
            ".DROP-CAS-backups/player",
            ".drop-cas-staging/file",
            ".drop-cas-tree.json",
        ] {
            assert!(normalize_relative_path(bad).is_err(), "accepted {bad}");
        }
        assert_eq!(normalize_relative_path("./a\\b//file").unwrap(), "a/b/file");
        let mut duplicate = tree("config.ini", b"data");
        duplicate.files.push(duplicate.files[0].clone());
        assert!(validate_tree(&duplicate).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_substituted_backup_directory_does_not_change_player_or_external_files() {
        let install = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), install.path().join(BACKUPS)).unwrap();
        fs::write(install.path().join("config.ini"), b"player data").unwrap();
        let staged = install.path().join("staged");
        fs::write(&staged, b"new default").unwrap();
        assert!(
            replace_file(
                &Root::open(install.path()).unwrap(),
                "config.ini",
                &staged,
                None
            )
            .is_err()
        );
        assert_eq!(
            fs::read(install.path().join("config.ini")).unwrap(),
            b"player data"
        );
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }
    #[test]
    fn modified_managed_files_and_first_install_collisions_are_backed_up() {
        let root = tempfile::tempdir().unwrap();
        let previous = tree("config.ini", b"defaults");
        fs::write(root.path().join("config.ini"), b"player settings").unwrap();
        let staged = root.path().join("staged");
        fs::write(&staged, b"new defaults").unwrap();
        assert!(
            replace_file(
                &Root::open(root.path()).unwrap(),
                "config.ini",
                &staged,
                Some(&previous)
            )
            .unwrap()
        );
        let backup = root
            .path()
            .join(BACKUPS)
            .join(blake3::hash(b"player settings").to_hex().as_str())
            .join("config.ini");
        assert_eq!(fs::read(&backup).unwrap(), b"player settings");
        fs::write(&staged, b"next version").unwrap();
        assert!(
            replace_file(
                &Root::open(root.path()).unwrap(),
                "config.ini",
                &staged,
                None
            )
            .unwrap()
        );
        assert_eq!(fs::read(&backup).unwrap(), b"player settings");
    }
    #[test]
    fn unchanged_owned_files_do_not_need_backups_and_bad_state_is_not_reset() {
        let root = tempfile::tempdir().unwrap();
        let previous = tree("game.bin", b"old");
        fs::write(root.path().join("game.bin"), b"old").unwrap();
        let staged = root.path().join("staged");
        fs::write(&staged, b"new").unwrap();
        assert!(
            !replace_file(
                &Root::open(root.path()).unwrap(),
                "game.bin",
                &staged,
                Some(&previous)
            )
            .unwrap()
        );
        assert!(!root.path().join(BACKUPS).exists());
        fs::write(root.path().join(INSTALLED_TREE), b"broken").unwrap();
        assert!(load_installed_tree(&Root::open(root.path()).unwrap()).is_err());
        assert_eq!(
            fs::read(root.path().join(INSTALLED_TREE)).unwrap(),
            b"broken"
        );
    }

    #[test]
    fn a_failed_backup_never_replaces_the_original_file() {
        let root = tempfile::tempdir().unwrap();
        let original = root.path().join("config.ini");
        fs::write(&original, b"player settings").unwrap();
        let backup = root
            .path()
            .join(BACKUPS)
            .join(blake3::hash(b"player settings").to_hex().as_str())
            .join("config.ini");
        fs::create_dir_all(backup.parent().unwrap()).unwrap();
        fs::write(&backup, b"corrupt backup").unwrap();
        let staged = root.path().join("staged");
        fs::write(&staged, b"new defaults").unwrap();
        assert!(
            replace_file(
                &Root::open(root.path()).unwrap(),
                "config.ini",
                &staged,
                None
            )
            .is_err()
        );
        assert_eq!(fs::read(original).unwrap(), b"player settings");
        assert!(staged.exists());
    }

    #[test]
    fn updates_and_rollbacks_retain_backups_and_preserve_unmanaged_files() {
        let root = tempfile::tempdir().unwrap();
        let first = tree("config.ini", b"first defaults");
        let second = tree("config.ini", b"second defaults");
        fs::write(root.path().join("save.dat"), b"progress").unwrap();
        fs::write(root.path().join("config.ini"), b"player configuration").unwrap();
        let stage = root.path().join("stage");
        fs::write(&stage, b"second defaults").unwrap();
        replace_file(
            &Root::open(root.path()).unwrap(),
            "config.ini",
            &stage,
            Some(&first),
        )
        .unwrap();
        remove_obsolete(&Root::open(root.path()).unwrap(), Some(&first), &second).unwrap();
        fs::write(&stage, b"first defaults").unwrap();
        assert!(
            !replace_file(
                &Root::open(root.path()).unwrap(),
                "config.ini",
                &stage,
                Some(&second)
            )
            .unwrap()
        );
        remove_obsolete(&Root::open(root.path()).unwrap(), Some(&second), &first).unwrap();
        assert_eq!(fs::read(root.path().join("save.dat")).unwrap(), b"progress");
        let backup = root
            .path()
            .join(BACKUPS)
            .join(blake3::hash(b"player configuration").to_hex().as_str())
            .join("config.ini");
        assert_eq!(fs::read(backup).unwrap(), b"player configuration");
    }

    #[test]
    fn remove_obsolete_prunes_empty_subdirectories_only() {
        let root = tempfile::tempdir().unwrap();
        let data_a = b"old-a";
        let data_b = b"old-b";
        let data_keep = b"stay";
        let prev_dir = root.path().join("empty_sub/nested");
        let user_dir = root.path().join("with_user");
        fs::create_dir_all(&prev_dir).unwrap();
        fs::create_dir_all(&user_dir).unwrap();
        fs::write(prev_dir.join("obsolete.bin"), data_a).unwrap();
        fs::write(user_dir.join("obsolete.bin"), data_b).unwrap();
        fs::write(user_dir.join("player_save.dat"), b"save").unwrap();
        fs::write(root.path().join("keep.bin"), data_keep).unwrap();

        let previous = TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: (data_a.len() + data_b.len() + data_keep.len()) as u64,
            files: vec![
                TreeFileEntry {
                    path: "empty_sub/nested/obsolete.bin".into(),
                    size: data_a.len() as u64,
                    executable: false,
                    file_hash: blake3::hash(data_a).to_hex().to_string(),
                },
                TreeFileEntry {
                    path: "with_user/obsolete.bin".into(),
                    size: data_b.len() as u64,
                    executable: false,
                    file_hash: blake3::hash(data_b).to_hex().to_string(),
                },
                TreeFileEntry {
                    path: "keep.bin".into(),
                    size: data_keep.len() as u64,
                    executable: false,
                    file_hash: blake3::hash(data_keep).to_hex().to_string(),
                },
            ],
        };
        let target = tree("keep.bin", data_keep);

        let removed =
            remove_obsolete(&Root::open(root.path()).unwrap(), Some(&previous), &target).unwrap();
        assert_eq!(removed, 2);
        assert!(!root.path().join("empty_sub").exists());
        assert_eq!(
            fs::read(user_dir.join("player_save.dat")).unwrap(),
            b"save"
        );
    }
}
