use super::{Root, load_installed_tree};
use anyhow::{Context, Result, bail};
use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

const OWNER: &str = ".drop-cas-owner.json";
const STAGING: &str = ".drop-cas-staging";

/// A friendly name plus a complete identity hash remains distinct even on a
/// case-insensitive filesystem and after punctuation is sanitized.
pub fn install_directory_name(name: &str, game_id: &str) -> String {
    let name: String = name
        .chars()
        .take(80)
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let name = name.trim().trim_matches('.');
    format!(
        "{}--{}",
        if name.is_empty() { "game" } else { name },
        blake3::hash(game_id.as_bytes()).to_hex()
    )
}

pub struct InstallationLease {
    pub root: Root,
    _lock: super::FileLock,
}

pub struct UninstallOutcome {
    pub lock: super::FileLock,
    pub removed_files: usize,
    pub directory_removed: bool,
    pub remaining_entries: Vec<String>,
}

impl InstallationLease {
    pub fn acquire(
        path: &Path,
        game_id: &str,
        legacy_tree_hash: Option<&str>,
        allow_staging: bool,
    ) -> Result<Self> {
        if legacy_tree_hash.is_some() && !path.is_dir() {
            bail!("The existing installation directory is unavailable");
        }
        fs::create_dir_all(path)?;
        let root = Root::open(path)?;
        let lock = root.lock_install()?;
        match root.read(&path.join(OWNER)) {
            Ok(bytes) => {
                let owner: serde_json::Value = serde_json::from_slice(&bytes)
                    .context("Cannot read install ownership; existing files were preserved")?;
                if owner["version"] != 1 || owner["gameId"] != game_id {
                    bail!(
                        "This installation directory belongs to another game or has unsupported ownership metadata"
                    );
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if let Some(expected) = legacy_tree_hash {
                    let tree = load_installed_tree(&root)?.context(
                        "Cannot establish ownership without the previous installed snapshot",
                    )?;
                    if blake3::hash(&serde_json::to_vec(&tree)?).to_hex().as_str() != expected {
                        bail!(
                            "The installed snapshot does not match this game's saved installation"
                        );
                    }
                } else {
                    for entry in root.entries()? {
                        if !(allow_staging && entry == ".drop-cas-staging") {
                            bail!(
                                "Cannot claim a nonempty directory without matching install ownership"
                            );
                        }
                    }
                }
                let temporary = path.join(format!(".drop-cas-owner-{}.tmp", uuid::Uuid::new_v4()));
                let saved = (|| -> Result<()> {
                    let mut file = root.create_new(&temporary)?;
                    file.write_all(&serde_json::to_vec(
                        &serde_json::json!({"version":1,"gameId":game_id}),
                    )?)?;
                    file.sync_all()?;
                    drop(file);
                    root.rename(&temporary, &path.join(OWNER))?;
                    root.sync_directory(path)?;
                    Ok(())
                })();
                if saved.is_err() {
                    let _ = root.remove_file(&temporary);
                }
                saved?;
            }
            Err(error) => return Err(error.into()),
        }
        Ok(Self { root, _lock: lock })
    }

    /// Remove only unmodified tracked CAS game files, `.drop-cas-staging/`,
    /// and `.drop-cas-tree.json`. Prunes empty subdirectories bottom-up and
    /// keeps any untracked user files, modified files, or `.drop-cas-backups/`,
    /// along with `.drop-cas-owner.json` when user data remains so the same
    /// game can cleanly reinstall over them later.
    pub fn uninstall(self) -> Result<UninstallOutcome> {
        let Self { root, _lock } = self;
        let path = root.path().to_path_buf();
        let installed_tree = load_installed_tree(&root)?;

        let mut removed_files = 0usize;
        let mut empty_candidates: HashSet<PathBuf> = HashSet::new();
        if let Some(tree) = installed_tree {
            for file in &tree.files {
                super::validate_path(&file.path)?;
                let file_path = path.join(&file.path);
                let metadata = match root.symlink_metadata(&file_path) {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error.into()),
                };
                if metadata.is_file()
                    && metadata.len() == file.size
                    && root.hash_file(&file_path)? == file.file_hash
                {
                    root.remove_file(&file_path)?;
                    removed_files += 1;
                    if let Some(parent) = file_path.parent()
                        && parent != path
                    {
                        empty_candidates.insert(parent.to_path_buf());
                    }
                }
            }
            super::prune_empty_ancestors(&root, &empty_candidates)?;
        }

        match root.remove_dir_all(&path.join(STAGING)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        match root.remove_file(&path.join(super::INSTALLED_TREE)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let mut remaining_entries: Vec<String> = root
            .entries()?
            .into_iter()
            .filter(|name| name != OWNER)
            .map(|name| name.to_string_lossy().into_owned())
            .collect();
        remaining_entries.sort();

        if remaining_entries.is_empty() {
            match root.remove_file(&path.join(OWNER)) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let parent = path.parent().context("Cannot remove a filesystem root")?;
            let parent_root = Root::open(parent)?;
            root.remove_owned_if_empty()?;
            parent_root.sync_directory(parent)?;
            Ok(UninstallOutcome {
                lock: _lock,
                removed_files,
                directory_removed: true,
                remaining_entries,
            })
        } else {
            root.sync_directory(&path)?;
            Ok(UninstallOutcome {
                lock: _lock,
                removed_files,
                directory_removed: false,
                remaining_entries,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_keeps_same_named_and_sanitized_games_separate() {
        assert_ne!(
            install_directory_name("Game", "id-a"),
            install_directory_name("Game", "id-b")
        );
        assert_ne!(
            install_directory_name("A/B", "id-a"),
            install_directory_name("A?B", "id-b")
        );
        assert_eq!(
            install_directory_name("Game", "id-a"),
            install_directory_name("Game", "id-a")
        );
    }

    #[test]
    fn ownership_survives_restart_and_excludes_other_games_and_writers() {
        let parent = tempfile::tempdir().unwrap();
        let dir = parent.path().join("install");
        fs::create_dir(&dir).unwrap();
        let first = InstallationLease::acquire(dir.as_path(), "first", None, false).unwrap();
        assert!(InstallationLease::acquire(dir.as_path(), "first", None, false).is_err());
        drop(first);
        assert!(InstallationLease::acquire(dir.as_path(), "second", None, false).is_err());
        assert!(InstallationLease::acquire(dir.as_path(), "first", None, false).is_ok());
    }

    #[test]
    fn unknown_user_directories_are_not_adopted_or_cleared() {
        let parent = tempfile::tempdir().unwrap();
        let dir = parent.path().join("install");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.as_path().join("save.dat"), b"player progress").unwrap();
        assert!(InstallationLease::acquire(dir.as_path(), "game", None, false).is_err());
        assert_eq!(
            fs::read(dir.as_path().join("save.dat")).unwrap(),
            b"player progress"
        );
        assert!(!dir.as_path().join(OWNER).exists());
    }

    #[test]
    fn legacy_adoption_requires_the_matching_manifest_and_removal_stays_owned() {
        use droplet_types::{CAS_TREE_FORMAT, TreeManifest};
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("legacy");
        fs::create_dir(&path).unwrap();
        let tree = TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: 0,
            files: vec![],
        };
        let bytes = serde_json::to_vec(&tree).unwrap();
        fs::write(path.join(super::super::INSTALLED_TREE), &bytes).unwrap();
        fs::write(path.join("save.dat"), b"player progress").unwrap();
        assert!(InstallationLease::acquire(&path, "game", Some("wrong"), false).is_err());
        assert!(!path.join(OWNER).exists());
        let hash = blake3::hash(&bytes).to_hex().to_string();
        let lease = InstallationLease::acquire(&path, "game", Some(&hash), false).unwrap();
        assert_eq!(fs::read(path.join("save.dat")).unwrap(), b"player progress");
        let outcome = lease.uninstall().unwrap();
        assert!(!outcome.directory_removed);
        assert_eq!(outcome.remaining_entries, vec!["save.dat".to_string()]);
        assert_eq!(fs::read(path.join("save.dat")).unwrap(), b"player progress");
        assert!(path.join(OWNER).exists());
        assert!(InstallationLease::acquire(&path, "game", None, false).is_err());
        drop(outcome.lock);
        assert!(InstallationLease::acquire(&path, "new-game", None, false).is_err());
        assert!(InstallationLease::acquire(&path, "game", None, false).is_ok());
    }

    #[test]
    fn clean_uninstall_removes_tracked_files_and_empty_directory() {
        use droplet_types::{CAS_TREE_FORMAT, TreeFileEntry, TreeManifest};
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("clean-game");
        let lease = InstallationLease::acquire(&path, "game", None, false).unwrap();
        let bin = b"binary-bytes";
        fs::create_dir_all(path.join("bin/sub")).unwrap();
        fs::create_dir_all(path.join(STAGING)).unwrap();
        fs::write(path.join(STAGING).join("part.tmp"), b"temp").unwrap();
        fs::write(path.join("bin/sub/game.exe"), bin).unwrap();
        let tree = TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: bin.len() as u64,
            files: vec![TreeFileEntry {
                path: "bin/sub/game.exe".into(),
                size: bin.len() as u64,
                executable: true,
                file_hash: blake3::hash(bin).to_hex().to_string(),
            }],
        };
        fs::write(
            path.join(super::super::INSTALLED_TREE),
            serde_json::to_vec(&tree).unwrap(),
        )
        .unwrap();

        let outcome = lease.uninstall().unwrap();
        assert!(outcome.directory_removed);
        assert_eq!(outcome.removed_files, 1);
        assert!(outcome.remaining_entries.is_empty());
        assert!(!path.exists());
        drop(outcome.lock);
    }

    #[test]
    fn uninstall_preserves_untracked_modified_and_backup_files_for_reinstall() {
        use droplet_types::{CAS_TREE_FORMAT, TreeFileEntry, TreeManifest};
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("user-data-game");
        let lease = InstallationLease::acquire(&path, "game", None, false).unwrap();
        let asset = b"asset-v1";
        let config_default = b"default-ini";
        fs::create_dir_all(path.join("assets/empty_dir")).unwrap();
        fs::create_dir_all(path.join("Saves")).unwrap();
        fs::create_dir_all(path.join(super::super::BACKUPS).join("abc")).unwrap();
        fs::write(path.join("assets/empty_dir/pak.bin"), asset).unwrap();
        fs::write(path.join("config.ini"), b"player-edited-ini").unwrap();
        fs::write(path.join("Saves/slot1.sav"), b"save-bytes").unwrap();
        fs::write(
            path.join(super::super::BACKUPS).join("abc/config.ini"),
            b"backup-copy",
        )
        .unwrap();
        let tree = TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: (asset.len() + config_default.len()) as u64,
            files: vec![
                TreeFileEntry {
                    path: "assets/empty_dir/pak.bin".into(),
                    size: asset.len() as u64,
                    executable: false,
                    file_hash: blake3::hash(asset).to_hex().to_string(),
                },
                TreeFileEntry {
                    path: "config.ini".into(),
                    size: config_default.len() as u64,
                    executable: false,
                    file_hash: blake3::hash(config_default).to_hex().to_string(),
                },
            ],
        };
        fs::write(
            path.join(super::super::INSTALLED_TREE),
            serde_json::to_vec(&tree).unwrap(),
        )
        .unwrap();

        let outcome = lease.uninstall().unwrap();
        assert!(!outcome.directory_removed);
        assert_eq!(outcome.removed_files, 1);
        assert_eq!(
            outcome.remaining_entries,
            vec![
                super::super::BACKUPS.to_string(),
                "Saves".to_string(),
                "config.ini".to_string()
            ]
        );
        assert!(!path.join("assets").exists());
        assert!(!path.join(super::super::INSTALLED_TREE).exists());
        assert_eq!(
            fs::read(path.join("Saves/slot1.sav")).unwrap(),
            b"save-bytes"
        );
        assert_eq!(
            fs::read(path.join("config.ini")).unwrap(),
            b"player-edited-ini"
        );
        assert!(path.join(OWNER).exists());
        drop(outcome.lock);
        assert!(InstallationLease::acquire(&path, "other-game", None, false).is_err());
        assert!(InstallationLease::acquire(&path, "game", None, false).is_ok());
    }

    #[test]
    fn corrupt_manifest_aborts_uninstall_without_deleting_files() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("corrupt");
        let lease = InstallationLease::acquire(&path, "game", None, false).unwrap();
        fs::write(path.join(super::super::INSTALLED_TREE), b"not-json").unwrap();
        fs::write(path.join("save.dat"), b"player").unwrap();
        assert!(lease.uninstall().is_err());
        assert_eq!(fs::read(path.join("save.dat")).unwrap(), b"player");
    }

    #[cfg(unix)]
    #[test]
    fn removal_never_uses_an_unowned_replacement_at_the_original_path() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("game");
        let moved = parent.path().join("moved-owned-game");
        let lease = InstallationLease::acquire(&path, "game", None, false).unwrap();
        fs::rename(&path, &moved).unwrap();
        fs::create_dir(&path).unwrap();
        fs::write(path.join("keep"), b"unowned player data").unwrap();
        let _ = lease.uninstall();
        assert_eq!(fs::read(path.join("keep")).unwrap(), b"unowned player data");
    }
}
