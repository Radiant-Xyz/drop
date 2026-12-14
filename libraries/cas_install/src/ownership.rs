use super::{Root, load_installed_tree};
use anyhow::{Context, Result, bail};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

const OWNER: &str = ".drop-cas-owner.json";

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

    pub fn remove(self) -> Result<super::FileLock> {
        let Self { root, _lock } = self;
        let path = root.path().to_path_buf();
        let parent = path.parent().context("Cannot remove a filesystem root")?;
        let parent_root = Root::open(parent)?;
        root.remove_owned()?;
        parent_root.sync_directory(parent)?;
        Ok(_lock)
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
        let removal = lease.remove().unwrap();
        assert!(!path.exists());
        assert!(InstallationLease::acquire(&path, "new-game", None, false).is_err());
        drop(removal);
        assert!(InstallationLease::acquire(&path, "new-game", None, false).is_ok());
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
        let _ = lease.remove();
        assert_eq!(fs::read(path.join("keep")).unwrap(), b"unowned player data");
    }
}
