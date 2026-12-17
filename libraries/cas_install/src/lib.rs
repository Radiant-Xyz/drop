//! File ownership and player-data preservation shared by CAS installers.
use anyhow::{Context, Result, bail};
use droplet_types::{CAS_TREE_FORMAT, TreeFileEntry, TreeManifest};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::{SystemTime, UNIX_EPOCH},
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
mod mtimes;
pub use mtimes::{
    FileStamp, InstalledMtimes, load_installed_mtimes, verify_file_unmodified,
    write_installed_mtimes,
};
mod ownership;
pub use ownership::{InstallationLease, UninstallOutcome, install_directory_name};

pub const BACKUPS: &str = ".drop-cas-backups";
pub const INSTALLED_MTIMES: &str = ".drop-cas-mtimes.json";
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    Modified,
    Unowned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConflict {
    pub path: String,
    pub kind: ConflictKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictPolicy {
    #[default]
    Backup,
    Rename,
    Overwrite,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplaceOutcome {
    Replaced,
    BackedUp(PathBuf),
    Renamed(PathBuf),
    Overwritten,
}

fn format_utc_yyyymmdd(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Howard Hinnant's civil-from-days algorithm in UTC.
    let z = secs.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}{m:02}{d:02}")
}

fn sanitize_date_stamp(date_stamp: Option<&str>) -> String {
    if let Some(raw) = date_stamp
        && !raw.is_empty()
        && raw.len() <= 32
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return raw.to_string();
    }
    format_utc_yyyymmdd(SystemTime::now())
}

/// Detect files on disk inside `root` that would be overwritten by `target` and
/// do not match either `target` itself or an unmodified file from `previous`.
/// Uses `.drop-cas-mtimes.json` when available and falls back to parallel BLAKE3.
pub fn detect_update_conflicts(
    root: &Root,
    previous: Option<&TreeManifest>,
    target: &TreeManifest,
    mtimes: Option<&InstalledMtimes>,
) -> Result<Vec<UpdateConflict>> {
    validate_tree(target)?;
    let prev_by_path: HashMap<&str, &TreeFileEntry> = previous
        .map(|tree| tree.files.iter().map(|f| (f.path.as_str(), f)).collect())
        .unwrap_or_default();

    let mut conflicts = Vec::new();
    let mut needs_hash: Vec<(&TreeFileEntry, Option<&TreeFileEntry>, PathBuf)> = Vec::new();

    for target_file in &target.files {
        let file_path = root.path().join(&target_file.path);
        let meta = match root.symlink_metadata(&file_path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !meta.is_file() {
            continue;
        }
        if mtimes.is_some_and(|m| {
            m.matches_cap_metadata(
                &target_file.path,
                target_file.size,
                &target_file.file_hash,
                &meta,
            )
        }) {
            continue;
        }
        let prev = prev_by_path.get(target_file.path.as_str()).copied();
        if prev.is_some_and(|p| {
            mtimes.is_some_and(|m| m.matches_cap_metadata(&p.path, p.size, &p.file_hash, &meta))
        }) {
            continue;
        }
        if meta.len() != target_file.size && prev.is_none_or(|p| meta.len() != p.size) {
            conflicts.push(UpdateConflict {
                path: target_file.path.clone(),
                kind: if prev.is_some() {
                    ConflictKind::Modified
                } else {
                    ConflictKind::Unowned
                },
            });
            continue;
        }
        needs_hash.push((target_file, prev, file_path));
    }

    if !needs_hash.is_empty() {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8)
            .min(needs_hash.len());
        let next_index = AtomicUsize::new(0);
        let failed = AtomicBool::new(false);

        let hashed_conflicts = std::thread::scope(|scope| -> Result<Vec<UpdateConflict>> {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                handles.push(scope.spawn(|| -> Result<Vec<UpdateConflict>> {
                    let mut local = Vec::new();
                    while !failed.load(Ordering::Relaxed) {
                        let idx = next_index.fetch_add(1, Ordering::Relaxed);
                        if idx >= needs_hash.len() {
                            break;
                        }
                        let (target_file, prev, file_path) = &needs_hash[idx];
                        match root.hash_file(file_path) {
                            Ok(hash) => {
                                let matches_target = hash == target_file.file_hash;
                                let matches_prev = prev.is_some_and(|p| hash == p.file_hash);
                                if !matches_target && !matches_prev {
                                    local.push(UpdateConflict {
                                        path: target_file.path.clone(),
                                        kind: if prev.is_some() {
                                            ConflictKind::Modified
                                        } else {
                                            ConflictKind::Unowned
                                        },
                                    });
                                }
                            }
                            Err(error) => {
                                failed.store(true, Ordering::Relaxed);
                                return Err(error);
                            }
                        }
                    }
                    Ok(local)
                }));
            }

            let mut merged = Vec::new();
            for handle in handles {
                let chunk = handle
                    .join()
                    .map_err(|_| anyhow::anyhow!("Worker thread panicked scanning conflicts"))??;
                merged.extend(chunk);
            }
            Ok(merged)
        })?;
        conflicts.extend(hashed_conflicts);
    }

    conflicts.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(conflicts)
}

fn copy_verified_atomic(
    root: &Root,
    source: &Path,
    dest: &Path,
    permissions: fs::Permissions,
    expected_hash: &str,
    relative: &str,
) -> Result<()> {
    let temporary = dest.with_file_name(format!(".pending-{}.tmp", uuid::Uuid::new_v4()));
    let saved = (|| -> Result<()> {
        let mut temp = root.create_new(&temporary)?;
        let mut original = root.open_file(source)?;
        io::copy(&mut original, &mut temp)?;
        temp.flush()?;
        temp.set_permissions(permissions)?;
        temp.sync_all()?;
        drop(temp);
        drop(original);
        if root.hash_file(&temporary)? != expected_hash {
            bail!("Player file changed while being preserved: {relative}");
        }
        root.rename(&temporary, dest)?;
        Ok(())
    })();
    if saved.is_err() {
        let _ = root.remove_file(&temporary);
    }
    saved
}

#[cfg(unix)]
fn sync_ancestors_to_root(root: &Root, start: &Path) -> Result<()> {
    let mut directory = Some(start);
    while let Some(dir) = directory {
        root.sync_directory(dir)?;
        if dir == root.path() {
            break;
        }
        directory = dir.parent();
    }
    Ok(())
}

/// Replace `relative` with `staged`, preserving any locally modified or unowned
/// original according to `policy` (`Backup` in `.drop-cas-backups/`, sibling
/// `.modified.<date>` via `Rename`, or `Overwrite`).
pub fn replace_file_with_policy(
    root: &Root,
    relative: &str,
    staged: &Path,
    previous: Option<&TreeManifest>,
    policy: ConflictPolicy,
    date_stamp: Option<&str>,
) -> Result<ReplaceOutcome> {
    validate_path(relative)?;
    let target = root.path().join(relative);
    let outcome = match root.metadata(&target) {
        Ok(metadata) => {
            if !metadata.is_file() {
                bail!("Refusing to replace non-regular install path: {relative}");
            }
            let current = root.hash_file(&target)?;
            let owned = previous
                .and_then(|tree| tree.files.iter().find(|f| f.path == relative))
                .is_some_and(|file| file.file_hash == current);
            if owned {
                ReplaceOutcome::Replaced
            } else {
                match policy {
                    ConflictPolicy::Overwrite => ReplaceOutcome::Overwritten,
                    ConflictPolicy::Backup => {
                        let backup = root.path().join(BACKUPS).join(&current).join(relative);
                        let parent = backup.parent().context("Invalid backup path")?;
                        root.create_dir_all(parent)?;
                        if root.is_file(&backup) {
                            if root.hash_file(&backup)? != current {
                                bail!(
                                    "Existing player-data backup failed verification: {relative}"
                                );
                            }
                        } else {
                            copy_verified_atomic(
                                root,
                                &target,
                                &backup,
                                metadata.permissions(),
                                &current,
                                relative,
                            )?;
                        }
                        #[cfg(unix)]
                        sync_ancestors_to_root(root, parent)?;
                        if root.hash_file(&target)? != current {
                            bail!("Player file changed during update: {relative}");
                        }
                        ReplaceOutcome::BackedUp(backup)
                    }
                    ConflictPolicy::Rename => {
                        let parent = target.parent().context("Invalid install parent path")?;
                        let file_name = target
                            .file_name()
                            .and_then(|n| n.to_str())
                            .context("Invalid install filename")?;
                        let stamp = sanitize_date_stamp(date_stamp);
                        let mut chosen = None;
                        for attempt in 0..=1000usize {
                            let candidate_name = match attempt {
                                0 => format!("{file_name}.modified.{stamp}"),
                                1..=999 => {
                                    format!("{file_name}.modified.{stamp}.{}", attempt + 1)
                                }
                                _ => format!(
                                    "{file_name}.modified.{stamp}.{}",
                                    uuid::Uuid::new_v4()
                                ),
                            };
                            let sibling = parent.join(candidate_name);
                            match root.symlink_metadata(&sibling) {
                                Ok(existing_meta) => {
                                    if existing_meta.is_file()
                                        && existing_meta.len() == metadata.len()
                                        && root.hash_file(&sibling)? == current
                                    {
                                        chosen = Some(sibling);
                                        break;
                                    }
                                    continue;
                                }
                                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                                    match root.hard_link(&target, &sibling) {
                                        Ok(()) => {
                                            chosen = Some(sibling);
                                            break;
                                        }
                                        Err(error)
                                            if error.kind() == io::ErrorKind::AlreadyExists =>
                                        {
                                            continue;
                                        }
                                        Err(_) => {
                                            copy_verified_atomic(
                                                root,
                                                &target,
                                                &sibling,
                                                metadata.permissions(),
                                                &current,
                                                relative,
                                            )?;
                                            chosen = Some(sibling);
                                            break;
                                        }
                                    }
                                }
                                Err(error) => return Err(error.into()),
                            }
                        }
                        let sibling = chosen.context("Could not allocate .modified filename")?;
                        #[cfg(unix)]
                        root.sync_directory(parent)?;
                        if root.hash_file(&target)? != current {
                            bail!("Player file changed during update: {relative}");
                        }
                        ReplaceOutcome::Renamed(sibling)
                    }
                }
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => ReplaceOutcome::Replaced,
        Err(error) => return Err(error.into()),
    };
    if let Some(parent) = target.parent() {
        root.create_dir_all(parent)?;
    }
    // Rust rename replaces a regular destination atomically on supported platforms.
    root.rename(staged, &target)
        .with_context(|| format!("Cannot install {relative}"))?;
    Ok(outcome)
}

/// Back up locally changed or unowned data before replacing it. The content hash
/// makes backups immutable and deduplicated across retries and track changes.
pub fn replace_file(
    root: &Root,
    relative: &str,
    staged: &Path,
    previous: Option<&TreeManifest>,
) -> Result<bool> {
    Ok(matches!(
        replace_file_with_policy(root, relative, staged, previous, ConflictPolicy::Backup, None)?,
        ReplaceOutcome::BackedUp(_)
    ))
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
        let mut obsolete = Vec::new();
        for file in &previous.files {
            validate_path(&file.path)?;
            if !paths.contains(file.path.as_str()) {
                obsolete.push(file);
            }
        }
        let mtimes = load_installed_mtimes(root);
        for file in mtimes::verify_unmodified_batch(root, &obsolete, mtimes.as_ref())? {
            let path = root.path().join(&file.path);
            root.remove_file(&path)?;
            removed += 1;
            if let Some(parent) = path.parent() {
                empty_parents.insert(parent.to_path_buf());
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
            ".drop-cas-mtimes.json",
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

    #[test]
    fn detect_update_conflicts_distinguishes_unchanged_modified_and_unowned() {
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();

        let prev_a = b"shipped-a";
        let prev_b = b"cfg-old";
        let prev_same_size = b"opt-aaa";
        let new_b = b"cfg-new-v2";
        let target_only = b"extra-default";

        let entry = |path: &str, data: &[u8]| TreeFileEntry {
            path: path.into(),
            size: data.len() as u64,
            executable: false,
            file_hash: blake3::hash(data).to_hex().to_string(),
        };

        let previous = TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: (prev_a.len() + prev_b.len() + prev_same_size.len()) as u64,
            files: vec![
                entry("a.bin", prev_a),
                entry("b.cfg", prev_b),
                entry("same_size.cfg", prev_same_size),
            ],
        };
        let target = TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: (prev_a.len() + new_b.len() + prev_same_size.len() + target_only.len())
                as u64,
            files: vec![
                entry("a.bin", prev_a),
                entry("b.cfg", new_b),
                entry("same_size.cfg", prev_same_size),
                entry("unowned.ini", target_only),
                entry("fresh.bin", b"brand-new"),
            ],
        };

        let old_time = SystemTime::now() - Duration::from_secs(120);
        let newer_time = SystemTime::now() - Duration::from_secs(10);
        fs::write(dir.path().join("a.bin"), prev_a).unwrap();
        fs::write(dir.path().join("b.cfg"), prev_b).unwrap();
        fs::write(dir.path().join("same_size.cfg"), prev_same_size).unwrap();
        for f in ["a.bin", "b.cfg", "same_size.cfg"] {
            let file = fs::OpenOptions::new()
                .write(true)
                .open(dir.path().join(f))
                .unwrap();
            file.set_modified(old_time).unwrap();
        }
        write_installed_mtimes(&root, &previous).unwrap();

        // Simulate a same-size local edit and an unowned colliding file on disk.
        fs::write(dir.path().join("same_size.cfg"), b"opt-zzz").unwrap();
        let edited_file = fs::OpenOptions::new()
            .write(true)
            .open(dir.path().join("same_size.cfg"))
            .unwrap();
        edited_file.set_modified(newer_time).unwrap();
        fs::write(dir.path().join("unowned.ini"), b"player custom unowned").unwrap();

        let mtimes = load_installed_mtimes(&root);
        let conflicts =
            detect_update_conflicts(&root, Some(&previous), &target, mtimes.as_ref()).unwrap();
        assert_eq!(
            conflicts,
            vec![
                UpdateConflict {
                    path: "same_size.cfg".into(),
                    kind: ConflictKind::Modified,
                },
                UpdateConflict {
                    path: "unowned.ini".into(),
                    kind: ConflictKind::Unowned,
                },
            ]
        );
    }

    #[test]
    fn replace_file_rename_policy_creates_sibling_deduplicates_and_increments_on_collision() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();
        let previous = tree("sub/config.ini", b"shipped-v1");
        fs::create_dir_all(dir.path().join("sub")).unwrap();

        // 1st edit -> sub/config.ini.modified.20261217
        fs::write(dir.path().join("sub/config.ini"), b"player-edit-1").unwrap();
        let staged = dir.path().join("staged");
        fs::write(&staged, b"shipped-v2").unwrap();
        let out1 = replace_file_with_policy(
            &root,
            "sub/config.ini",
            &staged,
            Some(&previous),
            ConflictPolicy::Rename,
            Some("20261217"),
        )
        .unwrap();
        let first_sibling = dir.path().join("sub/config.ini.modified.20261217");
        assert_eq!(out1, ReplaceOutcome::Renamed(first_sibling.clone()));
        assert_eq!(fs::read(&first_sibling).unwrap(), b"player-edit-1");
        assert_eq!(
            fs::read(dir.path().join("sub/config.ini")).unwrap(),
            b"shipped-v2"
        );

        // Retrying with identical content reuses (deduplicates) the existing sibling
        fs::write(dir.path().join("sub/config.ini"), b"player-edit-1").unwrap();
        fs::write(&staged, b"shipped-v2b").unwrap();
        let out2 = replace_file_with_policy(
            &root,
            "sub/config.ini",
            &staged,
            Some(&previous),
            ConflictPolicy::Rename,
            Some("20261217"),
        )
        .unwrap();
        assert_eq!(out2, ReplaceOutcome::Renamed(first_sibling.clone()));
        assert!(!dir.path().join("sub/config.ini.modified.20261217.2").exists());

        // Different edit on the same day -> sub/config.ini.modified.20261217.2
        fs::write(dir.path().join("sub/config.ini"), b"player-edit-2").unwrap();
        fs::write(&staged, b"shipped-v3").unwrap();
        let out3 = replace_file_with_policy(
            &root,
            "sub/config.ini",
            &staged,
            Some(&previous),
            ConflictPolicy::Rename,
            Some("20261217"),
        )
        .unwrap();
        let second_sibling = dir.path().join("sub/config.ini.modified.20261217.2");
        assert_eq!(out3, ReplaceOutcome::Renamed(second_sibling.clone()));
        assert_eq!(fs::read(&first_sibling).unwrap(), b"player-edit-1");
        assert_eq!(fs::read(&second_sibling).unwrap(), b"player-edit-2");
        assert_eq!(
            fs::read(dir.path().join("sub/config.ini")).unwrap(),
            b"shipped-v3"
        );
    }

    #[test]
    fn replace_file_overwrite_policy_replaces_without_backup_or_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();
        let previous = tree("config.ini", b"shipped-v1");
        fs::write(dir.path().join("config.ini"), b"player-edit").unwrap();
        let staged = dir.path().join("staged");
        fs::write(&staged, b"shipped-v2").unwrap();

        let outcome = replace_file_with_policy(
            &root,
            "config.ini",
            &staged,
            Some(&previous),
            ConflictPolicy::Overwrite,
            Some("20261217"),
        )
        .unwrap();
        assert_eq!(outcome, ReplaceOutcome::Overwritten);
        assert_eq!(
            fs::read(dir.path().join("config.ini")).unwrap(),
            b"shipped-v2"
        );
        assert!(!dir.path().join(BACKUPS).exists());
        assert!(!dir.path().join("config.ini.modified.20261217").exists());
    }

    #[test]
    fn format_utc_yyyymmdd_handles_epoch_and_leap_day() {
        use std::time::Duration;
        assert_eq!(format_utc_yyyymmdd(UNIX_EPOCH), "19700101");
        // 2024-02-29T12:00:00Z = 19782 days * 86400 + 43200
        let leap = UNIX_EPOCH + Duration::from_secs(19_782 * 86_400 + 43_200);
        assert_eq!(format_utc_yyyymmdd(leap), "20240229");
    }
}
