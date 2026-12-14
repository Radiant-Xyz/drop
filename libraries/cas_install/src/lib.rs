//! File ownership and player-data preservation shared by CAS installers.
use anyhow::{Context, Result, bail};
use droplet_types::{CAS_TREE_FORMAT, TreeManifest};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    path::Path,
};

pub const BACKUPS: &str = ".drop-cas-backups";
pub const INSTALLED_TREE: &str = ".drop-cas-tree.json";

fn validate_path(relative: &str) -> Result<()> {
    if relative.is_empty()
        || relative.starts_with(['/', '\\'])
        || relative.contains([':', '\0', '\\'])
    {
        bail!("Invalid install path: {relative}");
    }
    for (index, part) in relative.split('/').enumerate() {
        if part.is_empty()
            || matches!(part, "." | "..")
            || (index == 0 && part.starts_with(".drop-cas-"))
        {
            bail!("Invalid or reserved install path: {relative}");
        }
    }
    Ok(())
}

pub fn validate_tree(tree: &TreeManifest) -> Result<()> {
    let mut paths = HashSet::new();
    for file in &tree.files {
        validate_path(&file.path)?;
        if !paths.insert(&file.path) {
            bail!("Duplicate install path: {}", file.path);
        }
    }
    Ok(())
}

pub fn load_installed_tree(root: &Path) -> Result<Option<TreeManifest>> {
    let data = match fs::read(root.join(INSTALLED_TREE)) {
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

pub fn hash_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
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
    root: &Path,
    relative: &str,
    staged: &Path,
    previous: Option<&TreeManifest>,
) -> Result<bool> {
    validate_path(relative)?;
    let target = root.join(relative);
    let mut backed_up = false;
    match fs::symlink_metadata(&target) {
        Ok(metadata) => {
            if !metadata.is_file() {
                bail!("Refusing to replace non-regular install path: {relative}");
            }
            let current = hash_file(&target)?;
            let owned = previous
                .and_then(|tree| tree.files.iter().find(|f| f.path == relative))
                .is_some_and(|file| file.file_hash == current);
            if !owned {
                let backup = root.join(BACKUPS).join(&current).join(relative);
                let parent = backup.parent().context("Invalid backup path")?;
                fs::create_dir_all(parent)?;
                if backup.exists() {
                    if hash_file(&backup)? != current {
                        bail!("Existing player-data backup failed verification: {relative}");
                    }
                } else {
                    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
                    let mut original = fs::File::open(&target)?;
                    std::io::copy(&mut original, &mut temp)?;
                    temp.flush()?;
                    temp.as_file().set_permissions(metadata.permissions())?;
                    temp.as_file().sync_all()?;
                    if hash_file(temp.path())? != current {
                        bail!("Player file changed while being backed up: {relative}");
                    }
                    temp.persist_noclobber(&backup)
                        .map_err(|error| error.error)?;
                }
                #[cfg(unix)]
                {
                    // Persist the file's directory entry and newly created backup
                    // ancestors before replacing the only original copy.
                    let mut directory = Some(parent);
                    while let Some(dir) = directory {
                        fs::File::open(dir)?.sync_all()?;
                        if dir == root {
                            break;
                        }
                        directory = dir.parent();
                    }
                }
                // Never remove a player file if the backup failed or it changed.
                if hash_file(&target)? != current {
                    bail!("Player file changed during update: {relative}");
                }
                backed_up = true;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    // Rust rename replaces a regular destination atomically on supported platforms.
    fs::rename(staged, &target).with_context(|| format!("Cannot install {relative}"))?;
    Ok(backed_up)
}

pub fn remove_obsolete(
    root: &Path,
    previous: Option<&TreeManifest>,
    target: &TreeManifest,
) -> Result<usize> {
    validate_tree(target)?;
    let paths: HashSet<_> = target.files.iter().map(|file| file.path.as_str()).collect();
    let mut removed = 0;
    if let Some(previous) = previous {
        for file in &previous.files {
            validate_path(&file.path)?;
            if paths.contains(file.path.as_str()) {
                continue;
            }
            let path = root.join(&file.path);
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            if metadata.is_file()
                && metadata.len() == file.size
                && hash_file(&path)? == file.file_hash
            {
                fs::remove_file(path)?;
                removed += 1;
            }
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use droplet_types::TreeFileEntry;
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
    fn modified_managed_files_and_first_install_collisions_are_backed_up() {
        let root = tempfile::tempdir().unwrap();
        let previous = tree("config.ini", b"defaults");
        fs::write(root.path().join("config.ini"), b"player settings").unwrap();
        let staged = root.path().join("staged");
        fs::write(&staged, b"new defaults").unwrap();
        assert!(replace_file(root.path(), "config.ini", &staged, Some(&previous)).unwrap());
        let backup = root
            .path()
            .join(BACKUPS)
            .join(blake3::hash(b"player settings").to_hex().as_str())
            .join("config.ini");
        assert_eq!(fs::read(&backup).unwrap(), b"player settings");
        fs::write(&staged, b"next version").unwrap();
        assert!(replace_file(root.path(), "config.ini", &staged, None).unwrap());
        assert_eq!(fs::read(&backup).unwrap(), b"player settings");
    }
    #[test]
    fn unchanged_owned_files_do_not_need_backups_and_bad_state_is_not_reset() {
        let root = tempfile::tempdir().unwrap();
        let previous = tree("game.bin", b"old");
        fs::write(root.path().join("game.bin"), b"old").unwrap();
        let staged = root.path().join("staged");
        fs::write(&staged, b"new").unwrap();
        assert!(!replace_file(root.path(), "game.bin", &staged, Some(&previous)).unwrap());
        assert!(!root.path().join(BACKUPS).exists());
        fs::write(root.path().join(INSTALLED_TREE), b"broken").unwrap();
        assert!(load_installed_tree(root.path()).is_err());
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
        assert!(replace_file(root.path(), "config.ini", &staged, None).is_err());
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
        replace_file(root.path(), "config.ini", &stage, Some(&first)).unwrap();
        remove_obsolete(root.path(), Some(&first), &second).unwrap();
        fs::write(&stage, b"first defaults").unwrap();
        assert!(!replace_file(root.path(), "config.ini", &stage, Some(&second)).unwrap());
        remove_obsolete(root.path(), Some(&second), &first).unwrap();
        assert_eq!(fs::read(root.path().join("save.dat")).unwrap(), b"progress");
        let backup = root
            .path()
            .join(BACKUPS)
            .join(blake3::hash(b"player configuration").to_hex().as_str())
            .join("config.ini");
        assert_eq!(fs::read(backup).unwrap(), b"player configuration");
    }
}
