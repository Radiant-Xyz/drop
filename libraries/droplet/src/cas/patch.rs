use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use anyhow::{anyhow, bail, Context, Result};
use droplet_types::{FileRecipe, TreeManifest};
use walkdir::WalkDir;

use crate::cas::delta::{apply_delta, reconstruct_file_bytes};
use crate::cas::ingest::normalize_rel_path;
use crate::cas::store::{blake3_hex, LocalCasStore};

const STAGING_DIR_NAME: &str = ".drop-cas-staging";
const INSTALLED_TREE_FILE: &str = ".drop-cas-tree.json";

/// Transfer and reuse statistics for a checkout or cross-version patch.
#[derive(Debug, Clone, Default)]
pub struct PatchStats {
    pub files_total: usize,
    pub files_unchanged: usize,
    pub files_moved_or_copied_locally: usize,
    pub files_patched_or_written: usize,
    pub files_removed: usize,
    pub files_backed_up: usize,
    pub unchanged_bytes: u64,
    pub reused_local_bytes: u64,
    pub transferred_stored_bytes: u64,
}

#[derive(Debug, Clone)]
struct LocalChunkLoc {
    path: PathBuf,
    offset: u64,
    length: u32,
}

/// Checkout a snapshot into an empty directory OR cross-patch an existing game
/// installation from *any* version to `target_tree`, transferring only what
/// is missing from local disk.
pub fn checkout_or_patch<F>(
    store: &LocalCasStore,
    target_tree: &TreeManifest,
    dest_dir: &Path,
    on_progress: F,
) -> Result<PatchStats>
where
    F: FnMut(usize, usize, &str) + Send,
{
    cas_install::validate_tree(target_tree)?;
    fs::create_dir_all(dest_dir)
        .with_context(|| format!("failed to create destination dir {}", dest_dir.display()))?;

    let filesys = cas_install::Root::open(dest_dir)?;
    let _lease = filesys.lock_install()?;
    let staging_dir = dest_dir.join(STAGING_DIR_NAME);
    if staging_dir.exists() {
        filesys.remove_dir_all(&staging_dir)?;
    }
    filesys.create_dir_all(&staging_dir)?;

    let cas_index = store.build_file_index()?;

    // Load previously installed tree marker if present (enables instant local chunk & hash lookup).
    let installed_tree = cas_install::load_installed_tree(&filesys)?;
    let installed_mtimes = cas_install::load_installed_mtimes(&filesys);

    // Index existing local files (file_hash -> local path) and local chunks (chunk_hash -> loc).
    let mut local_by_hash: HashMap<String, PathBuf> = HashMap::new();
    let mut local_by_path_hash: HashMap<String, String> = HashMap::new();
    let mut local_chunks: HashMap<String, LocalChunkLoc> = HashMap::new();

    if let Some(prev) = &installed_tree {
        for prev_file in &prev.files {
            let full = dest_dir.join(&prev_file.path);
            if let Ok(meta) = filesys.symlink_metadata(&full) {
                if meta.is_file() && meta.len() == prev_file.size {
                    local_by_hash
                        .entry(prev_file.file_hash.clone())
                        .or_insert_with(|| full.clone());
                    local_by_path_hash.insert(prev_file.path.clone(), prev_file.file_hash.clone());
                    if let Some(rec) = cas_index.by_file_hash.get(&prev_file.file_hash) {
                        if let FileRecipe::Chunked { chunks } = &rec.recipe {
                            let mut offset: u64 = 0;
                            for c in chunks {
                                local_chunks.entry(c.object.clone()).or_insert_with(|| {
                                    LocalChunkLoc {
                                        path: full.clone(),
                                        offset,
                                        length: c.raw_size,
                                    }
                                });
                                offset += c.raw_size as u64;
                            }
                        }
                    }
                }
            }
        }
    } else {
        // No previous tree marker: hash existing files on disk so we still skip unchanged files.
        for entry in WalkDir::new(dest_dir).follow_links(false) {
            let entry = entry?;
            if !entry.file_type().is_file() {
                continue;
            }
            let rel = entry.path().strip_prefix(dest_dir)?;
            let rel_str = rel.to_string_lossy();
            if rel_str.starts_with(".drop-cas-") {
                continue;
            }
            if let Ok(norm) = normalize_rel_path(&rel_str) {
                if let Ok(hash) = filesys.hash_file(entry.path()) {
                    local_by_hash
                        .entry(hash.clone())
                        .or_insert_with(|| entry.path().to_path_buf());
                    local_by_path_hash.insert(norm, hash);
                }
            }
        }
    }

    let total = target_tree.files.len();
    let next_idx = AtomicUsize::new(0);
    let done_count = AtomicUsize::new(0);
    let progress_cb = Mutex::new(on_progress);
    let stats_mu = Mutex::new(PatchStats {
        files_total: total,
        ..Default::default()
    });
    let swaps_mu: Mutex<Vec<(PathBuf, PathBuf, bool)>> = Mutex::new(Vec::new());

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(8)
        .min(total.max(1));

    // Phase 1: Reconstruct & BLAKE3-verify files in parallel into staging_dir.
    std::thread::scope(|s| -> Result<()> {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            handles.push(s.spawn(|| -> Result<()> {
                let mut local_stats = PatchStats::default();
                let mut local_swaps: Vec<(PathBuf, PathBuf, bool)> = Vec::new();

                loop {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= total {
                        break;
                    }
                    let file = &target_tree.files[idx];
                    let norm_path = normalize_rel_path(&file.path)?;
                    let target_path = dest_dir.join(&norm_path);

                    // 1. Already present at target path with matching hash? Verify via sidecar or BLAKE3.
                    if local_by_path_hash.get(&norm_path) == Some(&file.file_hash)
                        && cas_install::verify_file_unmodified(
                            &filesys,
                            &norm_path,
                            file.size,
                            &file.file_hash,
                            installed_mtimes.as_ref(),
                        )?
                    {
                        local_stats.files_unchanged += 1;
                        local_stats.unchanged_bytes += file.size;
                    } else {
                        let staged_path = staging_dir.join(&norm_path);
                        if let Some(parent) = staged_path.parent() {
                            if !parent.is_dir() {
                                filesys.create_dir_all(parent)?;
                            }
                        }

                        // 2. Identical file exists elsewhere in dest_dir (moved/renamed/copied)?
                        let mut copied_locally = false;
                        if let Some(existing_path) = local_by_hash.get(&file.file_hash) {
                            if filesys.is_file(existing_path)
                                && filesys.hash_file(existing_path)? == file.file_hash
                            {
                                filesys.copy(existing_path, &staged_path)?;
                                local_stats.files_moved_or_copied_locally += 1;
                                local_stats.reused_local_bytes += file.size;
                                local_swaps.push((staged_path.clone(), target_path.clone(), file.executable));
                                copied_locally = true;
                            }
                        }

                        if !copied_locally {
                            // 3. Look up storage recipe for `file.file_hash` and reconstruct.
                            let rec = cas_index
                                .by_file_hash
                                .get(&file.file_hash)
                                .ok_or_else(|| {
                                    anyhow!(
                                        "missing CAS recipe for {} ({})",
                                        norm_path,
                                        file.file_hash
                                    )
                                })?;

                            cas_install::validate_recipe(rec, file.size)?;
                            match &rec.recipe {
                                FileRecipe::Whole {
                                    object,
                                    stored_size,
                                    ..
                                } => {
                                    let bytes = store.get_object_limited(object, file.size)?;
                                    write_and_verify(&filesys, &staged_path, &bytes, &file.file_hash, file.size)?;
                                    local_stats.transferred_stored_bytes += *stored_size;
                                }
                                FileRecipe::Chunked { chunks } => {
                                    let mut out = filesys.create_file(&staged_path)?;
                                    let mut hasher = blake3::Hasher::new();
                                    let mut written: u64 = 0;

                                    for chunk in chunks {
                                        let mut reused = false;
                                        if let Some(loc) = local_chunks.get(&chunk.object) {
                                            if let Ok(local_bytes) = read_local_slice(&filesys,
                                                &loc.path,
                                                loc.offset,
                                                loc.length as usize,
                                            ) {
                                                if blake3_hex(&local_bytes) == chunk.object {
                                                    out.write_all(&local_bytes)?;
                                                    hasher.update(&local_bytes);
                                                    written += local_bytes.len() as u64;
                                                    local_stats.reused_local_bytes +=
                                                        local_bytes.len() as u64;
                                                    reused = true;
                                                }
                                            }
                                        }
                                        if !reused {
                                            let data = store.get_object_limited(&chunk.object, u64::from(chunk.raw_size))?;
                                            if data.len() != chunk.raw_size as usize {
                                                bail!(
                                                    "chunk {} size mismatch while patching {}",
                                                    chunk.object,
                                                    norm_path
                                                );
                                            }
                                            out.write_all(&data)?;
                                            hasher.update(&data);
                                            written += data.len() as u64;
                                            local_stats.transferred_stored_bytes +=
                                                chunk.stored_size as u64;
                                        }
                                    }
                                    let actual_hash = hasher.finalize().to_hex().to_string();
                                    if written != file.size || actual_hash != file.file_hash {
                                        bail!(
                                            "staged chunked file verification failed for {norm_path}: expected {} ({} B), got {actual_hash} ({written} B)",
                                            file.file_hash,
                                            file.size
                                        );
                                    }
                                }
                                FileRecipe::Delta {
                                    algo,
                                    base_file_hash,
                                    delta_object,
                                    delta_stored_size,
                                    ..
                                } => {
                                    let mut patched_locally = false;
                                    if let Some(local_base_path) = local_by_hash.get(base_file_hash) {
                                        if filesys.is_file(local_base_path)
                                            && filesys.hash_file(local_base_path)?
                                                == *base_file_hash
                                        {
                                            let base_bytes = filesys.read(local_base_path)?;
                                            let delta_bytes = store.get_object_limited(delta_object, zstd::zstd_safe::compress_bound(usize::try_from(file.size)?) as u64)?;
                                            let target_bytes =
                                                apply_delta(*algo, &base_bytes, &delta_bytes, file.size)?;
                                            write_and_verify(&filesys,
                                                &staged_path,
                                                &target_bytes,
                                                &file.file_hash,
                                                file.size,
                                            )?;
                                            local_stats.reused_local_bytes +=
                                                base_bytes.len() as u64;
                                            local_stats.transferred_stored_bytes +=
                                                *delta_stored_size;
                                            patched_locally = true;
                                        }
                                    }

                                    if !patched_locally {
                                        let target_bytes =
                                            reconstruct_file_bytes(store, &cas_index, rec)?;
                                        write_and_verify(&filesys,
                                            &staged_path,
                                            &target_bytes,
                                            &file.file_hash,
                                            file.size,
                                        )?;
                                        local_stats.transferred_stored_bytes += file.size;
                                    }
                                }
                            }

                            local_stats.files_patched_or_written += 1;
                            local_swaps.push((staged_path, target_path, file.executable));
                        }
                    }

                    let done = done_count.fetch_add(1, Ordering::Relaxed) + 1;
                    if let Ok(mut cb) = progress_cb.lock() {
                        cb(done, total, &norm_path);
                    }
                }

                // Merge worker stats & swap list
                if let Ok(mut g) = stats_mu.lock() {
                    g.files_unchanged += local_stats.files_unchanged;
                    g.files_moved_or_copied_locally += local_stats.files_moved_or_copied_locally;
                    g.files_patched_or_written += local_stats.files_patched_or_written;
                    g.unchanged_bytes += local_stats.unchanged_bytes;
                    g.reused_local_bytes += local_stats.reused_local_bytes;
                    g.transferred_stored_bytes += local_stats.transferred_stored_bytes;
                }
                if let Ok(mut sw) = swaps_mu.lock() {
                    sw.extend(local_swaps);
                }
                Ok(())
            }));
        }

        for h in handles {
            h.join()
                .map_err(|_| anyhow!("worker thread panicked during checkout/patch"))??;
        }
        Ok(())
    })?;

    let mut stats = stats_mu.into_inner().unwrap();
    let staged_swaps = swaps_mu.into_inner().unwrap();

    // Phase 2: Atomically swap all verified staged files into place.
    for (staged_path, target_path, executable) in staged_swaps {
        if let Some(parent) = target_path.parent() {
            if !parent.is_dir() {
                filesys.create_dir_all(parent)?;
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if executable { 0o755 } else { 0o644 };
            let _ = filesys.set_permissions(&staged_path, fs::Permissions::from_mode(mode));
        }
        #[cfg(not(unix))]
        let _ = executable;

        let relative = target_path
            .strip_prefix(dest_dir)?
            .to_str()
            .context("Non-UTF-8 install path")?;
        if cas_install::replace_file(&filesys, relative, &staged_path, installed_tree.as_ref())? {
            stats.files_backed_up += 1;
        }
    }

    stats.files_removed =
        cas_install::remove_obsolete(&filesys, installed_tree.as_ref(), target_tree)?;

    // Persist installed tree marker atomically, refresh mtime cache, and clean up staging directory.
    let marker_bytes = serde_json::to_vec(target_tree)?;
    let marker_tmp = staging_dir.join(INSTALLED_TREE_FILE);
    let mut mf = filesys.create_file(&marker_tmp)?;
    mf.write_all(&marker_bytes)?;
    mf.sync_all()?;
    filesys.rename(&marker_tmp, &dest_dir.join(INSTALLED_TREE_FILE))?;
    if cas_install::write_installed_mtimes(&filesys, target_tree).is_err() {
        let _ = filesys.remove_file(&dest_dir.join(cas_install::INSTALLED_MTIMES));
    }
    let _ = filesys.remove_dir_all(&staging_dir);

    Ok(stats)
}

fn write_and_verify(
    filesys: &cas_install::Root,
    path: &Path,
    bytes: &[u8],
    expected_hash: &str,
    expected_size: u64,
) -> Result<()> {
    if bytes.len() as u64 != expected_size {
        bail!(
            "size mismatch writing {}: expected {expected_size}, got {}",
            path.display(),
            bytes.len()
        );
    }
    let actual = blake3_hex(bytes);
    if actual != expected_hash {
        bail!(
            "BLAKE3 mismatch writing {}: expected {expected_hash}, got {actual}",
            path.display()
        );
    }
    let mut f = filesys.create_file(path)?;
    f.write_all(bytes)?;
    Ok(())
}

fn read_local_slice(
    filesys: &cas_install::Root,
    path: &Path,
    offset: u64,
    length: usize,
) -> Result<Vec<u8>> {
    let mut f = filesys.open_file(path)?;
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; length];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

pub fn hash_file_streaming(path: &Path) -> Result<String> {
    let mut f = File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}
