use super::volumes::ArchiveVolumes;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use droplet_types::{
    CAS_TREE_FORMAT, ChunkRef, DeltaAlgo, FileRecipe, FileRecipeRecord, TreeFileEntry, TreeManifest,
};
use fastcdc::v2020::{FastCDC, StreamCDC};
#[cfg(target_os = "linux")]
use libarchive_drop::{
    archive::{
        Entry as LibArchiveEntry, FileType as LibArchiveFileType, ReadCompression, ReadFormat,
    },
    reader::{
        Builder as LibArchiveBuilder, FileReader as LibArchiveFileReader,
        Reader as LibArchiveReader,
    },
};
use walkdir::WalkDir;

use crate::cas::delta::{decode_zstd_patch, encode_zstd_patch, reconstruct_file_bytes};
use crate::cas::similarity::{compute_sketch, probe_compression};
use crate::cas::store::{
    CasFileIndex, LocalCasStore, available_disk_space, blake3_hex, recipe_depth,
};

/// Configuration for adaptive CAS ingestion.
#[derive(Debug, Clone)]
pub struct IngestConfig {
    /// Files smaller than this are stored as `Whole` without chunking.
    pub whole_threshold_bytes: u64,
    /// FastCDC minimum chunk size in bytes.
    pub cdc_min_size: u32,
    /// FastCDC average chunk size in bytes.
    pub cdc_avg_size: u32,
    /// FastCDC maximum chunk size in bytes.
    pub cdc_max_size: u32,
    /// Maximum delta chain depth before forcing a fresh keyframe.
    pub max_delta_depth: u8,
    /// Maximum file size eligible for in-memory binary delta encoding (bytes).
    pub max_delta_file_size: u64,
    /// Zstd compression level for `zstd-patch` delta encoding.
    pub delta_zstd_level: i32,
    /// Minimum chunk reuse ratio (0.0..=1.0) below which binary delta is attempted.
    pub delta_trigger_reuse_ratio: f64,
    /// Maximum ratio of `delta_size / min(standalone_compressed, new_cdc_bytes)`
    /// required to accept a `Delta` recipe.
    pub delta_accept_ratio: f64,
    /// Minimum MinHash sketch feature overlap (out of 8) to consider a renamed
    /// file as a candidate delta base.
    pub min_sketch_matches: usize,
    /// Perform a pre-flight free disk space check on the CAS filesystem before ingesting.
    pub check_disk_space: bool,
    /// Minimum free headroom (in bytes) required on the CAS filesystem.
    pub min_free_headroom_bytes: u64,
}

impl Default for IngestConfig {
    fn default() -> Self {
        Self {
            whole_threshold_bytes: 64 * 1024,
            cdc_min_size: 16 * 1024,
            cdc_avg_size: 64 * 1024,
            cdc_max_size: 256 * 1024,
            max_delta_depth: 6,
            max_delta_file_size: 1024 * 1024 * 1024, // 1 GiB
            delta_zstd_level: 3,
            delta_trigger_reuse_ratio: 0.50,
            delta_accept_ratio: 0.70,
            min_sketch_matches: 2,
            check_disk_space: true,
            min_free_headroom_bytes: 512 * 1024 * 1024, // 512 MiB
        }
    }
}

/// Detailed statistics returned after ingesting a snapshot.
#[derive(Debug, Clone, Default)]
pub struct IngestStats {
    pub tree_hash: String,
    pub total_files: usize,
    pub total_raw_bytes: u64,
    pub exact_reused_files: usize,
    pub exact_reused_bytes: u64,
    pub whole_files: usize,
    pub whole_new_stored_bytes: u64,
    pub chunked_files: usize,
    pub chunked_reused_raw_bytes: u64,
    pub chunked_new_stored_bytes: u64,
    pub delta_files: usize,
    pub delta_renamed_matches: usize,
    pub delta_raw_bytes: u64,
    pub delta_stored_bytes: u64,
    pub total_new_stored_bytes: u64,
}

/// Normalize a relative path to forward slashes and reject traversal attempts.
pub fn normalize_rel_path(raw: &str) -> Result<String> {
    let replaced = raw.replace('\\', "/");
    let trimmed = replaced.trim_start_matches('/');
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        match part {
            "" | "." => continue,
            ".." => bail!("invalid relative path containing '..': {raw}"),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        bail!("empty relative path: {raw}");
    }
    Ok(parts.join("/"))
}

/// Ingest a directory or `.zip` archive into the CAS as an immutable `TreeManifest`
/// (with separate upgradeable `FileRecipeRecord`s), optionally updating a release
/// track and attaching tags.
pub fn ingest_snapshot<F>(
    store: &LocalCasStore,
    source: &Path,
    config: &IngestConfig,
    track: Option<&str>,
    tags: &[String],
    on_progress: F,
) -> Result<(TreeManifest, IngestStats)>
where
    F: FnMut(usize, usize, &str),
{
    ingest_snapshot_with_volumes(store, source, &[], config, track, tags, on_progress)
}

pub fn ingest_snapshot_with_volumes<F>(
    store: &LocalCasStore,
    source: &Path,
    additional_volumes: &[PathBuf],
    config: &IngestConfig,
    track: Option<&str>,
    tags: &[String],
    on_progress: F,
) -> Result<(TreeManifest, IngestStats)>
where
    F: FnMut(usize, usize, &str),
{
    ingest_snapshot_with_password(
        store,
        source,
        additional_volumes,
        None,
        config,
        track,
        tags,
        on_progress,
    )
}

/// Passwords are used only while reading ZIP entries and are never stored in CAS metadata.
pub fn ingest_snapshot_with_password<F>(
    store: &LocalCasStore,
    source: &Path,
    additional_volumes: &[PathBuf],
    password: Option<&[u8]>,
    config: &IngestConfig,
    track: Option<&str>,
    tags: &[String],
    mut on_progress: F,
) -> Result<(TreeManifest, IngestStats)>
where
    F: FnMut(usize, usize, &str),
{
    let volumes: Vec<PathBuf> = std::iter::once(source.to_path_buf())
        .chain(additional_volumes.iter().cloned())
        .collect();
    if source.is_dir() && !additional_volumes.is_empty() {
        bail!("Archive volumes cannot be used with a directory");
    }
    let is_zip = source
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
        || (source
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.len() >= 3 && ext.bytes().all(|c| c.is_ascii_digit()))
            && source
                .file_stem()
                .and_then(|stem| Path::new(stem).extension())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("zip")));
    if password.is_some() && (source.is_dir() || !is_zip) {
        bail!("Archive passwords are currently supported only for ZIP archives");
    }
    super::rar_volumes::validate_rar_volumes(&volumes)?;
    let mut index = store.build_file_index()?;
    let mut stats = IngestStats::default();
    let mut files = Vec::new();

    if source.is_dir() {
        let mut entries: Vec<(String, std::path::PathBuf, u64, bool)> = Vec::new();
        for entry in WalkDir::new(source).follow_links(false) {
            let entry = entry?;
            if !entry.file_type().is_file() {
                continue;
            }
            let rel = entry
                .path()
                .strip_prefix(source)
                .context("failed to strip source prefix")?;
            let norm = normalize_rel_path(&rel.to_string_lossy())?;
            let meta = entry.metadata()?;
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                (meta.permissions().mode() & 0o111) != 0
            };
            #[cfg(not(unix))]
            let executable = false;
            entries.push((norm, entry.into_path(), meta.len(), executable));
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        let incoming_bytes: u64 = entries.iter().map(|e| e.2).sum();
        preflight_disk_check(store, &index, incoming_bytes, config)?;

        let total = entries.len();
        for (idx, (rel_path, full_path, size, executable)) in entries.into_iter().enumerate() {
            on_progress(idx + 1, total, &rel_path);
            let tree_entry = if size <= config.max_delta_file_size {
                let data = fs::read(&full_path)
                    .with_context(|| format!("failed to read {}", full_path.display()))?;
                ingest_file_bytes(
                    store, &mut index, &rel_path, executable, &data, config, &mut stats,
                )?
            } else {
                let file = File::open(&full_path)
                    .with_context(|| format!("failed to open {}", full_path.display()))?;
                ingest_large_stream(
                    store, &mut index, &rel_path, size, executable, file, config, &mut stats,
                )?
            };
            files.push(tree_entry);
        }
    } else if source
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
        || (source
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.len() >= 3 && e.bytes().all(|c| c.is_ascii_digit()))
            && source
                .file_stem()
                .and_then(|s| Path::new(s).extension())
                .is_some_and(|e| e.eq_ignore_ascii_case("zip")))
    {
        let file = ArchiveVolumes::open(&volumes).with_context(|| {
            format!(
                "failed to open zip archive volumes for {}",
                source.display()
            )
        })?;
        let mut archive = zip::ZipArchive::new(file)
            .with_context(|| format!("failed to parse zip archive {}", source.display()))?;

        let mut zip_entries: Vec<(String, usize, u64, bool)> = Vec::new();
        for i in 0..archive.len() {
            let entry = archive.by_index_raw(i)?;
            if entry.is_dir() {
                continue;
            }
            let norm = normalize_rel_path(entry.name())?;
            let executable = entry.unix_mode().is_some_and(|m| (m & 0o111) != 0);
            zip_entries.push((norm, i, entry.size(), executable));
        }
        zip_entries.sort_by(|a, b| a.0.cmp(&b.0));

        let incoming_bytes: u64 = zip_entries.iter().map(|e| e.2).sum();
        preflight_disk_check(store, &index, incoming_bytes, config)?;

        let total = zip_entries.len();
        for (idx, (rel_path, zip_idx, size, executable)) in zip_entries.into_iter().enumerate() {
            on_progress(idx + 1, total, &rel_path);
            let mut entry = match password {
                Some(key) => archive.by_index_decrypt(zip_idx, key),
                None => archive.by_index(zip_idx),
            }
            .context("Cannot open ZIP entry: a password may be required or incorrect")?;
            let tree_entry = if size <= config.max_delta_file_size {
                let mut data = Vec::with_capacity(size as usize);
                entry.read_to_end(&mut data).context("ZIP integrity check failed: the password may be incorrect or the archive damaged")?;
                if data.len() as u64 != size {
                    bail!("ZIP entry is truncated");
                }
                ingest_file_bytes(
                    store, &mut index, &rel_path, executable, &data, config, &mut stats,
                )?
            } else {
                ingest_large_stream(
                    store, &mut index, &rel_path, size, executable, entry, config, &mut stats,
                )?
            };
            files.push(tree_entry);
        }
    } else if is_supported_libarchive_file(source)
        || !additional_volumes.is_empty()
        || source
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|e| e.len() >= 3 && e.bytes().all(|c| c.is_ascii_digit()))
    {
        ingest_libarchive_file(
            &volumes,
            store,
            &mut index,
            config,
            &mut stats,
            &mut files,
            &mut on_progress,
        )?;
        files.sort_by(|a, b| a.path.cmp(&b.path));
    } else {
        bail!(
            "unsupported snapshot source '{}': expected a directory or supported archive (.zip, .7z, .rar, .tar.*)",
            source.display()
        );
    }

    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let total_size = files.iter().map(|f| f.size).sum();

    let tree = TreeManifest {
        format: CAS_TREE_FORMAT.to_string(),
        total_size,
        files,
    };

    let tree_hash = store.put_tree(&tree)?;
    let source_name = source.file_name().map(|n| n.to_string_lossy().to_string());
    store.register_snapshot(&tree_hash, &tree, created_at, source_name, track, tags)?;

    stats.tree_hash = tree_hash;
    stats.total_files = tree.files.len();
    stats.total_raw_bytes = total_size;
    stats.total_new_stored_bytes =
        stats.whole_new_stored_bytes + stats.chunked_new_stored_bytes + stats.delta_stored_bytes;

    Ok((tree, stats))
}

/// Adaptive per-file ingest for files that fit in memory (up to `max_delta_file_size`).
fn ingest_file_bytes(
    store: &LocalCasStore,
    index: &mut CasFileIndex,
    rel_path: &str,
    executable: bool,
    data: &[u8],
    config: &IngestConfig,
    stats: &mut IngestStats,
) -> Result<TreeFileEntry> {
    let size = data.len() as u64;
    let file_hash = blake3_hex(data);

    // Step 0: Exact content match in CAS -> zero storage, zero CPU.
    if index.by_file_hash.contains_key(&file_hash) {
        stats.exact_reused_files += 1;
        stats.exact_reused_bytes += size;
        index
            .by_path
            .insert(rel_path.to_string(), file_hash.clone());
        return Ok(TreeFileEntry {
            path: rel_path.to_string(),
            size,
            executable,
            file_hash,
        });
    }

    // Stratified 16-stripe multi-level compression probe across 0%..100% of the file.
    let probe = probe_compression(data);
    let sketch = compute_sketch(data);

    // Step 1: Tiny files (< whole_threshold_bytes) are stored directly as `Whole`.
    // Larger files participate in FastCDC (with per-chunk conditional compression) so that
    // incompressible containers like Wwise .pck or Unreal .pak still deduplicate on future updates.
    if size < config.whole_threshold_bytes {
        let stored = store.put_object_with_hash(&file_hash, data, probe.zstd_level)?;
        stats.whole_files += 1;
        if !stored.already_existed {
            stats.whole_new_stored_bytes += stored.stored_size;
        }
        let record = FileRecipeRecord {
            file_hash: file_hash.clone(),
            size,
            recipe: FileRecipe::Whole {
                object: stored.hash,
                stored_size: stored.stored_size,
                compressed: stored.compressed,
            },
            sketch,
        };
        store.put_recipe(&record)?;
        register_in_index(index, rel_path, record);
        return Ok(TreeFileEntry {
            path: rel_path.to_string(),
            size,
            executable,
            file_hash,
        });
    }

    // Step 2: FastCDC chunking + parallel BLAKE3 hashing & existence check.
    let raw_chunks: Vec<(usize, usize)> = FastCDC::new(
        data,
        config.cdc_min_size,
        config.cdc_avg_size,
        config.cdc_max_size,
    )
    .map(|c| (c.offset, c.length))
    .collect();

    let chunk_slices: Vec<(usize, usize, String, bool)> =
        parallel_map_chunks(&raw_chunks, |&(offset, length)| {
            let slice = &data[offset..offset + length];
            let chash = blake3_hex(slice);
            let exists = store.has_object(&chash)?;
            Ok((offset, length, chash, exists))
        })?;

    let mut reused_raw: u64 = 0;
    let mut new_raw: u64 = 0;
    for &(_, length, _, exists) in &chunk_slices {
        if exists {
            reused_raw += length as u64;
        } else {
            new_raw += length as u64;
        }
    }

    let reuse_ratio = if size > 0 {
        reused_raw as f64 / size as f64
    } else {
        1.0
    };

    // Step 3: If CDC reuse is low, look for candidate delta bases:
    //   1) Exact same relative path from an earlier snapshot
    //   2) Top path-independent MinHash sketch neighbors (handles renamed + modified files!)
    if reuse_ratio < config.delta_trigger_reuse_ratio {
        let mut candidates: Vec<(String, bool)> = Vec::new(); // (base_file_hash, is_renamed_match)
        let mut seen_cand: HashSet<String> = HashSet::new();

        if let Some(prev_hash) = index.by_path.get(rel_path) {
            if seen_cand.insert(prev_hash.clone()) {
                candidates.push((prev_hash.clone(), false));
            }
        }

        if let Some(sk) = &sketch {
            for (cand_hash, _overlap) in index.sketch_index.query(sk, config.min_sketch_matches, 3)
            {
                if seen_cand.insert(cand_hash.clone()) {
                    candidates.push((cand_hash, true));
                }
            }
        }

        // Estimate standalone compressed size once for fair threshold comparison.
        let standalone_est = if let Some(lvl) = probe.zstd_level {
            zstd::bulk::compress(data, lvl)
                .map(|c| c.len() as u64)
                .unwrap_or(size)
        } else {
            size
        };
        let baseline = standalone_est.min(new_raw.max(1));
        let threshold = (baseline as f64 * config.delta_accept_ratio) as u64;

        let mut best_delta: Option<(String, u8, Vec<u8>, bool)> = None;

        for (base_hash, is_renamed) in candidates {
            let base_rec = match index.by_file_hash.get(&base_hash) {
                Some(r) => r.clone(),
                None => continue,
            };
            if base_rec.size == 0 || base_rec.size > config.max_delta_file_size {
                continue;
            }
            // For renamed candidates, require plausible size proximity (0.25x .. 4.0x).
            if is_renamed && (base_rec.size * 4 < size || size * 4 < base_rec.size) {
                continue;
            }
            let base_depth = recipe_depth(&base_rec.recipe);
            if base_depth >= config.max_delta_depth {
                continue;
            }

            if let Ok(base_bytes) = reconstruct_file_bytes(store, index, &base_rec) {
                if let Ok(delta_bytes) =
                    encode_zstd_patch(&base_bytes, data, config.delta_zstd_level)
                {
                    let delta_len = delta_bytes.len() as u64;
                    if delta_len < threshold {
                        // Verify-before-commit failsafe: prove exact roundtrip before accepting!
                        if let Ok(rebuilt) = decode_zstd_patch(&base_bytes, &delta_bytes) {
                            if rebuilt.len() as u64 == size && blake3_hex(&rebuilt) == file_hash {
                                let is_better = match &best_delta {
                                    None => true,
                                    Some((_, _, prev_bytes, _)) => {
                                        delta_bytes.len() < prev_bytes.len()
                                    }
                                };
                                if is_better {
                                    best_delta = Some((
                                        base_rec.file_hash,
                                        base_depth + 1,
                                        delta_bytes,
                                        is_renamed,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some((base_file_hash, chain_depth, delta_bytes, is_renamed)) = best_delta {
            // Delta payload is already zstd-compressed, so store raw inside the CAS frame.
            let stored_delta = store.put_object(&delta_bytes, None)?;
            stats.delta_files += 1;
            if is_renamed {
                stats.delta_renamed_matches += 1;
            }
            stats.delta_raw_bytes += size;
            if !stored_delta.already_existed {
                stats.delta_stored_bytes += stored_delta.stored_size;
            }
            let record = FileRecipeRecord {
                file_hash: file_hash.clone(),
                size,
                recipe: FileRecipe::Delta {
                    algo: DeltaAlgo::ZstdPatch,
                    base_file_hash,
                    delta_object: stored_delta.hash,
                    delta_stored_size: stored_delta.stored_size,
                    chain_depth,
                },
                sketch,
            };
            store.put_recipe(&record)?;
            register_in_index(index, rel_path, record);
            return Ok(TreeFileEntry {
                path: rel_path.to_string(),
                size,
                executable,
                file_hash,
            });
        }
    }

    // Commit FastCDC chunks into CAS in parallel using the stratified probe's recommended zstd level.
    let stored_chunks: Vec<(ChunkRef, u64)> =
        parallel_map_chunks(&chunk_slices, |(offset, length, chash, _pre_existed)| {
            let slice = &data[*offset..*offset + *length];
            let stored = store.put_object_with_hash(chash, slice, probe.zstd_level)?;
            let added = if stored.already_existed {
                0
            } else {
                stored.stored_size
            };
            Ok((
                ChunkRef {
                    object: stored.hash,
                    raw_size: *length as u32,
                    stored_size: stored.stored_size as u32,
                    compressed: stored.compressed,
                },
                added,
            ))
        })?;

    let mut chunk_refs = Vec::with_capacity(stored_chunks.len());
    for (cref, added) in stored_chunks {
        stats.chunked_new_stored_bytes += added;
        chunk_refs.push(cref);
    }

    stats.chunked_files += 1;
    stats.chunked_reused_raw_bytes += reused_raw;

    let record = FileRecipeRecord {
        file_hash: file_hash.clone(),
        size,
        recipe: FileRecipe::Chunked { chunks: chunk_refs },
        sketch,
    };
    store.put_recipe(&record)?;
    register_in_index(index, rel_path, record);
    Ok(TreeFileEntry {
        path: rel_path.to_string(),
        size,
        executable,
        file_hash,
    })
}

fn register_in_index(index: &mut CasFileIndex, rel_path: &str, record: FileRecipeRecord) {
    if let Some(sk) = &record.sketch {
        index.sketch_index.insert(&record.file_hash, sk);
    }
    index
        .by_path
        .insert(rel_path.to_string(), record.file_hash.clone());
    index.by_file_hash.insert(record.file_hash.clone(), record);
}

/// Streaming FastCDC ingest for very large files (> `max_delta_file_size`) so RAM stays bounded.
#[allow(clippy::too_many_arguments)]
fn ingest_large_stream<R: Read>(
    store: &LocalCasStore,
    index: &mut CasFileIndex,
    rel_path: &str,
    expected_size: u64,
    executable: bool,
    reader: R,
    config: &IngestConfig,
    stats: &mut IngestStats,
) -> Result<TreeFileEntry> {
    let mut file_hasher = blake3::Hasher::new();
    let mut actual_size: u64 = 0;
    let mut chunk_refs = Vec::new();
    let mut reused_raw: u64 = 0;

    let stream = StreamCDC::new(
        reader,
        config.cdc_min_size,
        config.cdc_avg_size,
        config.cdc_max_size,
    );

    for chunk_res in stream {
        let chunk = chunk_res?;
        file_hasher.update(&chunk.data);
        actual_size += chunk.length as u64;

        let chash = blake3_hex(&chunk.data);
        let stored = store.put_object_with_hash(&chash, &chunk.data, Some(3))?;
        if stored.already_existed {
            reused_raw += chunk.length as u64;
        } else {
            stats.chunked_new_stored_bytes += stored.stored_size;
        }
        chunk_refs.push(ChunkRef {
            object: stored.hash,
            raw_size: chunk.length as u32,
            stored_size: stored.stored_size as u32,
            compressed: stored.compressed,
        });
    }

    if actual_size != expected_size {
        bail!("streamed size mismatch for {rel_path}: expected {expected_size}, got {actual_size}");
    }

    let file_hash = file_hasher.finalize().to_hex().to_string();
    stats.chunked_files += 1;
    stats.chunked_reused_raw_bytes += reused_raw;

    let record = FileRecipeRecord {
        file_hash: file_hash.clone(),
        size: actual_size,
        recipe: FileRecipe::Chunked { chunks: chunk_refs },
        sketch: None,
    };
    store.put_recipe(&record)?;
    register_in_index(index, rel_path, record);
    Ok(TreeFileEntry {
        path: rel_path.to_string(),
        size: actual_size,
        executable,
        file_hash,
    })
}

/// Pre-flight free disk space check on the CAS filesystem.
///
/// - On an **initial ingest** (empty CAS), requires `incoming_bytes + min_free_headroom_bytes`
///   so we fail fast before writing tens of gigabytes to a disk that cannot hold it.
/// - On an **incremental ingest**, requires at least `min_free_headroom_bytes` (dedup typically
///   shrinks incremental ingests dramatically, so we don't block when free space < full raw size).
fn preflight_disk_check(
    store: &LocalCasStore,
    index: &CasFileIndex,
    incoming_bytes: u64,
    config: &IngestConfig,
) -> Result<()> {
    if !config.check_disk_space {
        return Ok(());
    }
    let Some(avail) = available_disk_space(store.root()) else {
        return Ok(());
    };
    let is_initial = index.by_file_hash.is_empty();
    let required = if is_initial {
        incoming_bytes.saturating_add(config.min_free_headroom_bytes)
    } else {
        config.min_free_headroom_bytes
    };
    if avail < required {
        bail!(
            "insufficient disk space on CAS filesystem '{}': available {:.2} GiB, required at least {:.2} GiB ({})",
            store.root().display(),
            avail as f64 / (1024.0 * 1024.0 * 1024.0),
            required as f64 / (1024.0 * 1024.0 * 1024.0),
            if is_initial {
                "initial ingest needs space for full snapshot + headroom"
            } else {
                "below minimum free headroom"
            }
        );
    }
    Ok(())
}

/// Map `items` in parallel using `std::thread::scope` (preserving input order)
/// when there are enough items to amortize thread spawning; otherwise runs inline.
fn parallel_map_chunks<T, R, F>(items: &[T], f: F) -> Result<Vec<R>>
where
    T: Sync,
    R: Send,
    F: Fn(&T) -> Result<R> + Sync,
{
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(16);
    if workers <= 1 || items.len() < 8 {
        return items.iter().map(f).collect();
    }

    let chunk_len = items.len().div_ceil(workers);
    let results: Vec<Result<Vec<R>>> = std::thread::scope(|s| {
        let handles: Vec<_> = items
            .chunks(chunk_len)
            .map(|slice| {
                let f_ref = &f;
                s.spawn(move || slice.iter().map(f_ref).collect::<Result<Vec<R>>>())
            })
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join()
                    .map_err(|_| anyhow::anyhow!("worker thread panicked during CAS chunking"))?
            })
            .collect()
    });

    let mut out = Vec::with_capacity(items.len());
    for part in results {
        out.extend(part?);
    }
    Ok(out)
}

fn is_supported_libarchive_file(source: &Path) -> bool {
    let Some(name) = source.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".7z")
        || lower.ends_with(".rar")
        || lower.ends_with(".tar")
        || lower.ends_with(".tar.gz")
        || lower.ends_with(".tgz")
        || lower.ends_with(".tar.zst")
        || lower.ends_with(".tzst")
        || lower.ends_with(".tar.xz")
        || lower.ends_with(".txz")
        || lower.ends_with(".tar.bz2")
        || lower.ends_with(".tbz2")
}

#[cfg(target_os = "linux")]
struct LibArchiveEntryReader<'a> {
    archive: &'a mut LibArchiveFileReader,
    pending: Vec<u8>,
    offset: usize,
    eof: bool,
}

#[cfg(target_os = "linux")]
impl<'a> LibArchiveEntryReader<'a> {
    fn new(archive: &'a mut LibArchiveFileReader) -> Self {
        Self {
            archive,
            pending: Vec::new(),
            offset: 0,
            eof: false,
        }
    }
}

#[cfg(target_os = "linux")]
impl Read for LibArchiveEntryReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        while self.offset >= self.pending.len() {
            if self.eof {
                return Ok(0);
            }
            match self.archive.read_block() {
                Ok(Some(block)) if !block.is_empty() => {
                    self.pending.clear();
                    self.pending.extend_from_slice(block);
                    self.offset = 0;
                }
                Ok(Some(_)) => continue,
                Ok(None) => {
                    self.eof = true;
                    return Ok(0);
                }
                Err(err) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("libarchive read error: {err}"),
                    ));
                }
            }
        }
        let avail = &self.pending[self.offset..];
        let n = avail.len().min(buf.len());
        buf[..n].copy_from_slice(&avail[..n]);
        self.offset += n;
        Ok(n)
    }
}

#[cfg(target_os = "linux")]
fn ingest_libarchive_file<F>(
    volumes: &[PathBuf],
    store: &LocalCasStore,
    index: &mut CasFileIndex,
    config: &IngestConfig,
    stats: &mut IngestStats,
    files: &mut Vec<TreeFileEntry>,
    on_progress: &mut F,
) -> Result<()>
where
    F: FnMut(usize, usize, &str),
{
    // Pass 1: count regular files & total uncompressed bytes for preflight disk check
    // and accurate progress reporting (fast header-only scan for non-solid archives;
    // falls back gracefully if size is unknown).
    let mut total_entries = 0usize;
    let mut incoming_bytes = 0u64;
    {
        let mut scan_builder = LibArchiveBuilder::new();
        scan_builder
            .support_format(ReadFormat::All)
            .map_err(|e| anyhow::anyhow!("libarchive format init failed: {e}"))?;
        scan_builder
            .support_compression(ReadCompression::All)
            .map_err(|e| anyhow::anyhow!("libarchive compression init failed: {e}"))?;
        let mut scan = scan_builder
            .open_files(volumes)
            .map_err(|e| anyhow::anyhow!("failed to open archive {}: {e}", volumes[0].display()))?;
        while let Some(header) = scan
            .try_next_header()
            .map_err(|e| anyhow::anyhow!("Archive header error: {e}"))?
        {
            if matches!(header.filetype(), LibArchiveFileType::RegularFile) {
                total_entries += 1;
                if header.size() > 0 {
                    incoming_bytes = incoming_bytes.saturating_add(header.size() as u64);
                }
            }
        }
    }

    preflight_disk_check(store, index, incoming_bytes, config)?;

    // Pass 2: stream every regular file sequentially (supports solid .7z and .rar archives).
    let mut builder = LibArchiveBuilder::new();
    builder
        .support_format(ReadFormat::All)
        .map_err(|e| anyhow::anyhow!("libarchive format init failed: {e}"))?;
    builder
        .support_compression(ReadCompression::All)
        .map_err(|e| anyhow::anyhow!("libarchive compression init failed: {e}"))?;
    let mut archive = builder
        .open_files(volumes)
        .map_err(|e| anyhow::anyhow!("failed to open archive {}: {e}", volumes[0].display()))?;

    let mut idx = 0usize;
    while let Some(header) = archive
        .try_next_header()
        .map_err(|e| anyhow::anyhow!("Archive header error: {e}"))?
    {
        if !matches!(header.filetype(), LibArchiveFileType::RegularFile) {
            continue;
        }
        let raw_name = header.pathname().to_string();
        let rel_path = normalize_rel_path(&raw_name)?;
        let size = header.size().max(0) as u64;
        idx += 1;
        on_progress(idx, total_entries.max(idx), &rel_path);

        let mut reader = LibArchiveEntryReader::new(&mut archive);
        let tree_entry = if size <= config.max_delta_file_size {
            let mut data = Vec::with_capacity(size as usize);
            reader
                .read_to_end(&mut data)
                .with_context(|| format!("failed to extract '{rel_path}' from archive"))?;
            if data.len() as u64 != size {
                bail!(
                    "Archive entry '{rel_path}' is truncated: expected {size} bytes, got {}",
                    data.len()
                );
            }
            ingest_file_bytes(store, index, &rel_path, false, &data, config, stats)?
        } else {
            ingest_large_stream(store, index, &rel_path, size, false, reader, config, stats)?
        };
        files.push(tree_entry);
    }

    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn ingest_libarchive_file<F>(
    volumes: &[PathBuf],
    _store: &LocalCasStore,
    _index: &mut CasFileIndex,
    _config: &IngestConfig,
    _stats: &mut IngestStats,
    _files: &mut Vec<TreeFileEntry>,
    _on_progress: &mut F,
) -> Result<()>
where
    F: FnMut(usize, usize, &str),
{
    bail!(
        "libarchive extraction for '{}' is currently only supported on Linux",
        volumes[0].display()
    );
}
