//! Stat-based (`size`, `mtime`) fast-path verification with a Git-style
//! racy-clean guard and parallel BLAKE3 fallback.
use super::{INSTALLED_MTIMES, Root, validate_path};
use anyhow::Result;
use droplet_types::{TreeFileEntry, TreeManifest};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    io::{self, Write},
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

const MTIMES_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_secs: i64,
    pub mtime_nanos: u32,
    pub file_hash: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InstalledMtimes {
    pub version: u32,
    pub files: BTreeMap<String, FileStamp>,
    #[serde(skip)]
    sidecar_mtime: Option<(i64, u32)>,
}

fn system_time_to_unix(time: SystemTime) -> Option<(i64, u32)> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => {
            let secs = i64::try_from(duration.as_secs()).ok()?;
            Some((secs, duration.subsec_nanos()))
        }
        Err(error) => {
            let duration = error.duration();
            let raw_secs = i64::try_from(duration.as_secs()).ok()?;
            let subsec = duration.subsec_nanos();
            if subsec == 0 {
                Some((-raw_secs, 0))
            } else {
                let secs = raw_secs.checked_neg()?.checked_sub(1)?;
                Some((secs, 1_000_000_000 - subsec))
            }
        }
    }
}

fn cap_mtime_to_unix(metadata: &cap_std::fs::Metadata) -> Option<(i64, u32)> {
    metadata
        .modified()
        .ok()
        .and_then(|t| system_time_to_unix(t.into_std()))
}

impl InstalledMtimes {
    /// Returns `true` only when the on-disk regular file's size, mtime, and expected
    /// identity match the recorded stamp, and the recorded file mtime strictly
    /// predates `.drop-cas-mtimes.json` (Git's racy-clean guard).
    pub fn matches_cap_metadata(
        &self,
        relative: &str,
        expected_size: u64,
        expected_hash: &str,
        metadata: &cap_std::fs::Metadata,
    ) -> bool {
        if !metadata.is_file() || metadata.len() != expected_size {
            return false;
        }
        let Some(stamp) = self.files.get(relative) else {
            return false;
        };
        if stamp.size != expected_size || stamp.file_hash != expected_hash {
            return false;
        }
        let Some(sidecar_mtime) = self.sidecar_mtime else {
            return false;
        };
        let Some(actual_mtime) = cap_mtime_to_unix(metadata) else {
            return false;
        };
        let recorded = (stamp.mtime_secs, stamp.mtime_nanos);
        recorded < sidecar_mtime && actual_mtime == recorded
    }
}

/// Best-effort loader for `.drop-cas-mtimes.json`. Missing or malformed caches
/// return `None` so callers safely fall back to BLAKE3 hashing.
pub fn load_installed_mtimes(root: &Root) -> Option<InstalledMtimes> {
    let path = root.path().join(INSTALLED_MTIMES);
    let metadata = root.symlink_metadata(&path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let sidecar_mtime = cap_mtime_to_unix(&metadata)?;
    let bytes = root.read(&path).ok()?;
    let mut mtimes: InstalledMtimes = serde_json::from_slice(&bytes).ok()?;
    if mtimes.version != MTIMES_VERSION {
        return None;
    }
    mtimes.sidecar_mtime = Some(sidecar_mtime);
    Some(mtimes)
}

/// Snapshot current `(size, mtime, file_hash)` stamps for all tracked files
/// and persist `.drop-cas-mtimes.json` atomically inside `root`.
pub fn write_installed_mtimes(root: &Root, tree: &TreeManifest) -> Result<()> {
    let mut files = BTreeMap::new();
    for file in &tree.files {
        validate_path(&file.path)?;
        let file_path = root.path().join(&file.path);
        let Ok(metadata) = root.symlink_metadata(&file_path) else {
            continue;
        };
        if metadata.is_file()
            && metadata.len() == file.size
            && let Some((mtime_secs, mtime_nanos)) = cap_mtime_to_unix(&metadata)
        {
            files.insert(
                file.path.clone(),
                FileStamp {
                    size: file.size,
                    mtime_secs,
                    mtime_nanos,
                    file_hash: file.file_hash.clone(),
                },
            );
        }
    }

    let payload = serde_json::to_vec(&InstalledMtimes {
        version: MTIMES_VERSION,
        files,
        sidecar_mtime: None,
    })?;
    let temporary = root
        .path()
        .join(format!(".drop-cas-mtimes-{}.tmp", uuid::Uuid::new_v4()));
    let saved = (|| -> Result<()> {
        let mut file = root.create_new(&temporary)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        drop(file);
        root.rename(&temporary, &root.path().join(INSTALLED_MTIMES))?;
        root.sync_directory(root.path())?;
        Ok(())
    })();
    if saved.is_err() {
        let _ = root.remove_file(&temporary);
    }
    saved
}

/// Returns `true` if `relative` exists on disk as a regular file matching the
/// expected size and content hash, using `.drop-cas-mtimes.json` when valid
/// and falling back to BLAKE3 otherwise.
pub fn verify_file_unmodified(
    root: &Root,
    relative: &str,
    expected_size: u64,
    expected_hash: &str,
    mtimes: Option<&InstalledMtimes>,
) -> Result<bool> {
    validate_path(relative)?;
    let file_path = root.path().join(relative);
    let metadata = match root.symlink_metadata(&file_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.len() != expected_size {
        return Ok(false);
    }
    if mtimes
        .is_some_and(|m| m.matches_cap_metadata(relative, expected_size, expected_hash, &metadata))
    {
        return Ok(true);
    }
    Ok(root.hash_file(&file_path)? == expected_hash)
}

pub(crate) fn verify_unmodified_batch<'a>(
    root: &Root,
    files: &[&'a TreeFileEntry],
    mtimes: Option<&InstalledMtimes>,
) -> Result<Vec<&'a TreeFileEntry>> {
    let mut unmodified = Vec::new();
    let mut needs_hash: Vec<(&'a TreeFileEntry, PathBuf)> = Vec::new();

    for &file in files {
        validate_path(&file.path)?;
        let file_path = root.path().join(&file.path);
        let metadata = match root.symlink_metadata(&file_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_file() || metadata.len() != file.size {
            continue;
        }
        if mtimes.is_some_and(|m| {
            m.matches_cap_metadata(&file.path, file.size, &file.file_hash, &metadata)
        }) {
            unmodified.push(file);
        } else {
            needs_hash.push((file, file_path));
        }
    }

    if needs_hash.is_empty() {
        return Ok(unmodified);
    }

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(8)
        .min(needs_hash.len());
    let next_index = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);

    let batch_matches = std::thread::scope(|scope| -> Result<Vec<&'a TreeFileEntry>> {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            handles.push(scope.spawn(|| -> Result<Vec<&'a TreeFileEntry>> {
                let mut local = Vec::new();
                while !failed.load(Ordering::Relaxed) {
                    let idx = next_index.fetch_add(1, Ordering::Relaxed);
                    if idx >= needs_hash.len() {
                        break;
                    }
                    let (file, file_path) = &needs_hash[idx];
                    match root.hash_file(file_path) {
                        Ok(hash) => {
                            if hash == file.file_hash {
                                local.push(*file);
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
                .map_err(|_| anyhow::anyhow!("Worker thread panicked verifying CAS files"))??;
            merged.extend(chunk);
        }
        Ok(merged)
    })?;

    unmodified.extend(batch_matches);
    Ok(unmodified)
}

#[cfg(test)]
mod tests {
    use super::*;
    use droplet_types::CAS_TREE_FORMAT;
    use std::{fs, time::Duration};

    fn make_tree(entries: &[(&str, &[u8])]) -> TreeManifest {
        let total_size = entries.iter().map(|(_, data)| data.len() as u64).sum();
        let files = entries
            .iter()
            .map(|(path, data)| TreeFileEntry {
                path: (*path).into(),
                size: data.len() as u64,
                executable: false,
                file_hash: blake3::hash(data).to_hex().to_string(),
            })
            .collect();
        TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size,
            files,
        }
    }

    fn set_file_mtime(path: &std::path::Path, time: SystemTime) {
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(time).unwrap();
    }

    #[test]
    fn fast_path_skips_hashing_when_stamp_matches_and_predates_sidecar() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();
        let file_path = dir.path().join("asset.bin");
        let original = b"original-bytes";
        fs::write(&file_path, original).unwrap();
        set_file_mtime(&file_path, SystemTime::now() - Duration::from_secs(60));

        let tree = make_tree(&[("asset.bin", original)]);
        write_installed_mtimes(&root, &tree).unwrap();

        let mtimes = load_installed_mtimes(&root).expect("sidecar should load");
        let meta = root.symlink_metadata(&file_path).unwrap();
        assert!(mtimes.matches_cap_metadata(
            "asset.bin",
            original.len() as u64,
            &tree.files[0].file_hash,
            &meta,
        ));

        // Prove verify_file_unmodified actually skips hashing on the fast path by
        // substituting a synthetic hash in both the expected hash and the cached stamp
        // while keeping the file's real size and pre-sidecar mtime intact.
        let mut synthetic = mtimes.clone();
        let synthetic_hash = "synthetic-hash".to_string();
        synthetic.files.get_mut("asset.bin").unwrap().file_hash = synthetic_hash.clone();

        assert!(
            verify_file_unmodified(
                &root,
                "asset.bin",
                original.len() as u64,
                &synthetic_hash,
                Some(&synthetic),
            )
            .unwrap()
        );
        assert!(
            !verify_file_unmodified(
                &root,
                "asset.bin",
                original.len() as u64,
                &synthetic_hash,
                None,
            )
            .unwrap()
        );
    }

    #[test]
    fn racy_same_tick_file_falls_back_to_blake3_and_catches_same_size_edit() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();
        let file_path = dir.path().join("racy.bin");
        let original = b"same-size-01";
        let edited = b"same-size-99";
        let fixed_tick = SystemTime::now();

        fs::write(&file_path, original).unwrap();
        set_file_mtime(&file_path, fixed_tick);

        let tree = make_tree(&[("racy.bin", original)]);
        write_installed_mtimes(&root, &tree).unwrap();

        // Force both the sidecar and the file onto the exact same timestamp tick.
        set_file_mtime(&dir.path().join(INSTALLED_MTIMES), fixed_tick);
        fs::write(&file_path, edited).unwrap();
        set_file_mtime(&file_path, fixed_tick);

        let mtimes = load_installed_mtimes(&root).unwrap();
        let meta = root.symlink_metadata(&file_path).unwrap();
        assert!(!mtimes.matches_cap_metadata(
            "racy.bin",
            original.len() as u64,
            &tree.files[0].file_hash,
            &meta,
        ));
        assert!(
            !verify_file_unmodified(
                &root,
                "racy.bin",
                original.len() as u64,
                &tree.files[0].file_hash,
                Some(&mtimes),
            )
            .unwrap()
        );
    }

    #[test]
    fn mtime_change_falls_back_to_blake3_for_edits_and_touched_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();
        let edited_path = dir.path().join("edited.bin");
        let touched_path = dir.path().join("touched.bin");

        let original_a = b"config-aaaa";
        let modified_a = b"config-bbbb";
        let original_b = b"asset-bytes";
        fs::write(&edited_path, original_a).unwrap();
        fs::write(&touched_path, original_b).unwrap();
        let old_time = SystemTime::now() - Duration::from_secs(120);
        set_file_mtime(&edited_path, old_time);
        set_file_mtime(&touched_path, old_time);

        let tree = make_tree(&[("edited.bin", original_a), ("touched.bin", original_b)]);
        write_installed_mtimes(&root, &tree).unwrap();

        let newer_time = SystemTime::now() - Duration::from_secs(10);
        fs::write(&edited_path, modified_a).unwrap();
        set_file_mtime(&edited_path, newer_time);
        set_file_mtime(&touched_path, newer_time);

        let mtimes = load_installed_mtimes(&root).unwrap();
        assert!(
            !verify_file_unmodified(
                &root,
                "edited.bin",
                original_a.len() as u64,
                &tree.files[0].file_hash,
                Some(&mtimes),
            )
            .unwrap()
        );
        assert!(
            verify_file_unmodified(
                &root,
                "touched.bin",
                original_b.len() as u64,
                &tree.files[1].file_hash,
                Some(&mtimes),
            )
            .unwrap()
        );
    }

    #[test]
    fn corrupt_or_wrong_version_sidecar_returns_none() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::open(dir.path()).unwrap();
        let sidecar = dir.path().join(INSTALLED_MTIMES);

        assert!(load_installed_mtimes(&root).is_none());

        fs::write(&sidecar, b"not-valid-json").unwrap();
        assert!(load_installed_mtimes(&root).is_none());

        fs::write(&sidecar, br#"{"version":99,"files":{}}"#).unwrap();
        assert!(load_installed_mtimes(&root).is_none());
    }
}
