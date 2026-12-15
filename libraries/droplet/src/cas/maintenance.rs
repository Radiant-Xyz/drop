use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use anyhow::{bail, Result};
use droplet_types::{CasRefs, DeltaAlgo, FileRecipe, FileRecipeRecord, SnapshotMeta};

use crate::cas::delta::{
    decode_zstd_patch, encode_zstd_patch, reconstruct_file_bytes, MAX_RECONSTRUCT_DEPTH,
};
use crate::cas::store::{blake3_hex, CasFileIndex, LocalCasStore};

/// Integrity verification report returned by [`fsck`].
#[derive(Debug, Clone, Default)]
pub struct FsckReport {
    pub trees_checked: usize,
    pub recipes_checked: usize,
    pub objects_checked: usize,
    pub delta_chains_checked: usize,
    pub deltas_reconstructed: usize,
    pub errors: Vec<String>,
}

impl FsckReport {
    pub fn is_ok(&self) -> bool {
        self.errors.is_empty()
    }
}

/// Garbage collection summary returned by [`gc`].
#[derive(Debug, Clone, Default)]
pub struct GcReport {
    pub live_trees: usize,
    pub live_recipes: usize,
    pub live_objects: usize,
    pub removed_recipes: usize,
    pub removed_objects: usize,
    pub reclaimed_bytes: u64,
}

/// Overall CAS repository statistics returned by [`cas_stats`].
#[derive(Debug, Clone, Default)]
pub struct CasStats {
    pub snapshot_count: usize,
    pub track_count: usize,
    pub tag_count: usize,
    pub total_logical_raw_bytes: u64,
    pub recipe_count: usize,
    pub object_count: usize,
    pub total_stored_object_bytes: u64,
    pub whole_recipes: usize,
    pub chunked_recipes: usize,
    pub delta_recipes: usize,
}

/// Verify every tree, every recipe, every reachable/stored object (BLAKE3 integrity),
/// and every delta chain in the CAS without mutating anything.
///
/// When `deep` is `true`, every `Delta` file is additionally reconstructed end-to-end
/// and verified against its ground-truth `file_hash` and `size`.
pub fn fsck(store: &LocalCasStore, deep: bool) -> Result<FsckReport> {
    fsck_with_progress(store, deep, |_, _, _| {})
}

/// Same as [`fsck`], with parallel object verification and a live progress callback
/// `on_progress(phase_label, completed, total)` suitable for CLI bars or WebSocket UIs.
pub fn fsck_with_progress<F>(
    store: &LocalCasStore,
    deep: bool,
    on_progress: F,
) -> Result<FsckReport>
where
    F: FnMut(&str, usize, usize) + Send,
{
    fsck_selected_with_progress(store, deep, None, on_progress)
}

/// Verify only the selected snapshot closure, including all transitive delta bases.
/// Unrelated trees, recipes and unreferenced objects are deliberately excluded.
/// During recipe discovery, a zero total means that the total is not yet known.
pub fn fsck_snapshots_with_progress<F>(
    store: &LocalCasStore,
    deep: bool,
    snapshots: &[String],
    on_progress: F,
) -> Result<FsckReport>
where
    F: FnMut(&str, usize, usize) + Send,
{
    fsck_selected_with_progress(store, deep, Some(snapshots), on_progress)
}

fn fsck_selected_with_progress<F>(
    store: &LocalCasStore,
    deep: bool,
    snapshots: Option<&[String]>,
    on_progress: F,
) -> Result<FsckReport>
where
    F: FnMut(&str, usize, usize) + Send,
{
    let progress_cb = Mutex::new(on_progress);
    let mut report = FsckReport::default();
    let mut required_file_hashes: HashSet<String> = HashSet::new();
    let mut required_objects: HashSet<String> = HashSet::new();
    let mut recipes_by_hash: HashMap<String, FileRecipeRecord> = HashMap::new();

    let tree_hashes = match snapshots {
        Some(selected) => {
            for hash in selected {
                crate::cas::store::validate_hash(hash)?;
            }
            selected
                .iter()
                .cloned()
                .collect::<HashSet<_>>()
                .into_iter()
                .collect()
        }
        None => store.list_tree_hashes()?,
    };
    let tree_total = tree_hashes.len();
    if let Ok(mut cb) = progress_cb.lock() {
        cb("trees", 0, tree_total);
    }
    for (idx, thash) in tree_hashes.into_iter().enumerate() {
        report.trees_checked += 1;
        match store.get_tree(&thash) {
            Ok(tree) => {
                for entry in tree.files {
                    required_file_hashes.insert(entry.file_hash);
                }
            }
            Err(err) => {
                report.errors.push(format!("tree {thash}: {err}"));
            }
        }
        if let Ok(mut cb) = progress_cb.lock() {
            cb("trees", idx + 1, tree_total);
        }
    }

    // Whole-store verification discovers every recipe; scoped verification follows
    // only tree file references and delta bases, without scanning the pool.
    let mut recipe_hashes: Vec<String> = if snapshots.is_some() {
        required_file_hashes.iter().cloned().collect()
    } else {
        if let Ok(mut cb) = progress_cb.lock() {
            cb("scan recipes", 0, 0);
        }
        store
            .list_recipe_hashes_with_progress(|done| {
                if let Ok(mut cb) = progress_cb.lock() {
                    cb("scan recipes", done, 0);
                }
            })?
            .into_iter()
            .map(|(hash, _, _)| hash)
            .collect()
    };
    let mut queued: HashSet<String> = recipe_hashes.iter().cloned().collect();
    let recipe_total = if snapshots.is_some() {
        0
    } else {
        recipe_hashes.len()
    };
    if let Ok(mut cb) = progress_cb.lock() {
        cb("recipes", 0, recipe_total);
    }
    let mut idx = 0;
    while idx < recipe_hashes.len() {
        let rhash = recipe_hashes[idx].clone();
        report.recipes_checked += 1;
        match store.get_recipe(&rhash) {
            Ok(rec) => {
                match &rec.recipe {
                    FileRecipe::Whole { object, .. } => {
                        required_objects.insert(object.clone());
                    }
                    FileRecipe::Chunked { chunks } => {
                        for c in chunks {
                            required_objects.insert(c.object.clone());
                        }
                    }
                    FileRecipe::Delta {
                        delta_object,
                        base_file_hash,
                        ..
                    } => {
                        required_objects.insert(delta_object.clone());
                        if snapshots.is_some() && queued.insert(base_file_hash.clone()) {
                            recipe_hashes.push(base_file_hash.clone());
                        }
                    }
                }
                recipes_by_hash.insert(rec.file_hash.clone(), rec);
            }
            Err(err) => {
                report.errors.push(format!("recipe {rhash}: {err}"));
            }
        }
        idx += 1;
        if idx % 256 == 0 {
            if let Ok(mut cb) = progress_cb.lock() {
                cb("recipes", idx, recipe_total);
            }
        }
    }
    if let Ok(mut cb) = progress_cb.lock() {
        cb("recipes", idx, idx);
    }

    // Ensure every file referenced by any tree has a recipe.
    for fhash in &required_file_hashes {
        if !recipes_by_hash.contains_key(fhash) {
            report
                .errors
                .push(format!("missing recipe for tree file {fhash}"));
        }
    }

    // Verify all delta chains (existence, no cycles, bounded depth).
    let chain_total = recipes_by_hash.len();
    if let Ok(mut cb) = progress_cb.lock() {
        cb("chains", 0, chain_total);
    }
    for (idx, rec) in recipes_by_hash.values().enumerate() {
        if let FileRecipe::Delta { .. } = &rec.recipe {
            report.delta_chains_checked += 1;
            let mut cur = rec;
            let mut seen = HashSet::new();
            let mut depth = 0u8;
            while let FileRecipe::Delta { base_file_hash, .. } = &cur.recipe {
                if !seen.insert(cur.file_hash.clone()) {
                    report
                        .errors
                        .push(format!("delta cycle detected involving {}", cur.file_hash));
                    break;
                }
                depth += 1;
                if depth > MAX_RECONSTRUCT_DEPTH {
                    report.errors.push(format!(
                        "delta chain too deep (>{MAX_RECONSTRUCT_DEPTH}) for {}",
                        rec.file_hash
                    ));
                    break;
                }
                match recipes_by_hash.get(base_file_hash) {
                    Some(base) => cur = base,
                    None => {
                        report.errors.push(format!(
                            "missing delta base {base_file_hash} required by {}",
                            rec.file_hash
                        ));
                        break;
                    }
                }
            }
        }
        if (idx + 1) % 256 == 0 || idx + 1 == chain_total {
            if let Ok(mut cb) = progress_cb.lock() {
                cb("chains", idx + 1, chain_total);
            }
        }
    }

    // Collect all objects to verify (both required by recipes and any unreferenced objects on disk).
    let mut all_objects: Vec<(String, bool)> =
        required_objects.iter().map(|h| (h.clone(), true)).collect();
    if snapshots.is_none() {
        if let Ok(mut cb) = progress_cb.lock() {
            cb("scan objects", 0, 0);
        }
        for (obj_hash, _, _) in store.list_object_hashes_with_progress(|done| {
            if let Ok(mut cb) = progress_cb.lock() {
                cb("scan objects", done, 0);
            }
        })? {
            if !required_objects.contains(&obj_hash) {
                all_objects.push((obj_hash, false));
            }
        }
    }
    let obj_total = all_objects.len();
    report.objects_checked = obj_total;
    if let Ok(mut cb) = progress_cb.lock() {
        cb("objects", 0, obj_total);
    }

    // Parallel BLAKE3 verification of all objects across CPU cores.
    if obj_total > 0 {
        let next_idx = AtomicUsize::new(0);
        let done_count = AtomicUsize::new(0);
        let err_mu: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(16)
            .min(obj_total);

        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| {
                    let mut local_errs = Vec::new();
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= obj_total {
                            break;
                        }
                        let (ref obj_hash, is_required) = all_objects[idx];
                        if let Err(err) = store.verify_object(obj_hash) {
                            let prefix = if is_required {
                                "object"
                            } else {
                                "unreferenced object"
                            };
                            local_errs.push(format!("{prefix} {obj_hash}: {err}"));
                        }
                        let done = done_count.fetch_add(1, Ordering::Relaxed) + 1;
                        if done % 1024 == 0 || done == obj_total {
                            if let Ok(mut cb) = progress_cb.lock() {
                                cb("objects", done, obj_total);
                            }
                        }
                    }
                    if !local_errs.is_empty() {
                        if let Ok(mut g) = err_mu.lock() {
                            g.extend(local_errs);
                        }
                    }
                });
            }
        });
        report.errors.extend(err_mu.into_inner().unwrap());
    }

    // Deep scrub: reconstruct every Delta file end-to-end and verify its final BLAKE3.
    if deep {
        let index = CasFileIndex {
            by_file_hash: recipes_by_hash,
            ..Default::default()
        };
        let deltas: Vec<&FileRecipeRecord> = index
            .by_file_hash
            .values()
            .filter(|r| matches!(r.recipe, FileRecipe::Delta { .. }))
            .collect();
        let delta_total = deltas.len();
        if let Ok(mut cb) = progress_cb.lock() {
            cb("deep deltas", 0, delta_total);
        }
        for (idx, rec) in deltas.into_iter().enumerate() {
            report.deltas_reconstructed += 1;
            if let Err(err) = reconstruct_file_bytes(store, &index, rec) {
                report.errors.push(format!(
                    "deep reconstruction failed for {}: {err}",
                    rec.file_hash
                ));
            }
            if let Ok(mut cb) = progress_cb.lock() {
                cb("deep deltas", idx + 1, delta_total);
            }
        }
    }

    Ok(report)
}

/// Rebuild `refs.json` snapshot entries from the immutable trees on disk
/// (database-independent disaster recovery). Preserves any valid existing tracks/tags.
pub fn rebuild_refs_from_trees(store: &LocalCasStore) -> Result<CasRefs> {
    let mut refs = store.load_refs().unwrap_or_default();
    for thash in store.list_tree_hashes()? {
        if let Ok(tree) = store.get_tree(&thash) {
            let mtime_ms = store
                .tree_path(&thash)
                .ok()
                .and_then(|p| fs::metadata(p).ok())
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            refs.snapshots.entry(thash.clone()).or_insert(SnapshotMeta {
                tree_hash: thash,
                created_at: mtime_ms,
                source_name: None,
                total_size: tree.total_size,
                file_count: tree.files.len(),
            });
        }
    }
    store.save_refs(&refs)?;
    Ok(refs)
}

/// Safe reference-counted garbage collection: deletes only recipes and objects
/// unreachable from any live snapshot/track/tag in `refs.json`, while recursively
/// protecting all `Delta` base recipes & objects so no surviving snapshot can ever break.
pub fn gc(store: &LocalCasStore) -> Result<GcReport> {
    gc_with_progress(store, |_, _, _| {})
}

/// Report measured phase counts. `None` means discovery has no known total yet.
/// The callback must not mutate the store. Deletion and liveness rules match [`gc`].
pub fn gc_with_progress<F>(store: &LocalCasStore, mut on_progress: F) -> Result<GcReport>
where
    F: FnMut(&str, usize, Option<usize>),
{
    let refs = store.load_refs()?;
    let mut live_trees: HashSet<String> = HashSet::new();
    live_trees.extend(refs.snapshots.keys().cloned());
    live_trees.extend(refs.tracks.values().cloned());
    live_trees.extend(refs.tags.values().cloned());

    let full_index = store.build_file_index_with_progress(&mut on_progress)?;
    let mut live_recipes: HashSet<String> = HashSet::new();
    let mut live_objects: HashSet<String> = HashSet::new();

    fn mark_recipe_live(
        file_hash: &str,
        full_index: &CasFileIndex,
        live_recipes: &mut HashSet<String>,
        live_objects: &mut HashSet<String>,
    ) -> Result<()> {
        if !live_recipes.insert(file_hash.to_string()) {
            return Ok(());
        }
        if let Some(rec) = full_index.by_file_hash.get(file_hash) {
            match &rec.recipe {
                FileRecipe::Whole { object, .. } => {
                    live_objects.insert(object.clone());
                }
                FileRecipe::Chunked { chunks } => {
                    for c in chunks {
                        live_objects.insert(c.object.clone());
                    }
                }
                FileRecipe::Delta {
                    base_file_hash,
                    delta_object,
                    ..
                } => {
                    live_objects.insert(delta_object.clone());
                    mark_recipe_live(base_file_hash, full_index, live_recipes, live_objects)?;
                }
            }
        } else {
            bail!("Cannot collect: missing or unreadable live recipe {file_hash}");
        }
        Ok(())
    }

    let total = live_trees.len();
    on_progress("mark_trees", 0, Some(total));
    for (index, thash) in live_trees.iter().enumerate() {
        let tree = store.get_tree(thash)?;
        for entry in &tree.files {
            mark_recipe_live(
                &entry.file_hash,
                &full_index,
                &mut live_recipes,
                &mut live_objects,
            )?;
        }
        on_progress("mark_trees", index + 1, Some(total));
    }

    on_progress("mark_trees", total, Some(total));
    let mut report = GcReport {
        live_trees: live_trees.len(),
        live_recipes: live_recipes.len(),
        live_objects: live_objects.len(),
        ..Default::default()
    };

    on_progress("scan_recipe_sweep", 0, None);
    let recipes = store
        .list_recipe_hashes_with_progress(|done| on_progress("scan_recipe_sweep", done, None))?;
    let total = recipes.len();
    on_progress("sweep_recipes", 0, Some(total));
    for (index, (rhash, path, size)) in recipes.into_iter().enumerate() {
        if !live_recipes.contains(&rhash) {
            fs::remove_file(&path)?;
            report.removed_recipes += 1;
            report.reclaimed_bytes += size;
        }
        on_progress("sweep_recipes", index + 1, Some(total));
    }

    on_progress("scan_objects", 0, None);
    let objects =
        store.list_object_hashes_with_progress(|done| on_progress("scan_objects", done, None))?;
    let total = objects.len();
    on_progress("sweep_objects", 0, Some(total));
    for (index, (obj_hash, path, size)) in objects.into_iter().enumerate() {
        if !live_objects.contains(&obj_hash) {
            fs::remove_file(&path)?;
            report.removed_objects += 1;
            report.reclaimed_bytes += size;
        }
        on_progress("sweep_objects", index + 1, Some(total));
    }

    // Also sweep any leftover `.tmp*` files left behind by a crashed ingest.
    let mut visited = 0;
    on_progress("clean_temporary", visited, None);
    for sub in ["objects", "recipes", "trees"] {
        let dir = store.root().join(sub);
        if !dir.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(dir)
            .into_iter()
            .filter_map(std::result::Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            visited += 1;
            on_progress("clean_temporary", visited, None);
            if let Some(name) = entry.file_name().to_str() {
                if name.starts_with(".tmp") {
                    let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    if fs::remove_file(entry.path()).is_ok() {
                        report.reclaimed_bytes += sz;
                    }
                }
            }
        }
    }

    on_progress("complete", 1, Some(1));
    Ok(report)
}

/// Compute summary statistics for a CAS store.
pub fn cas_stats(store: &LocalCasStore) -> Result<CasStats> {
    let refs = store.load_refs()?;
    let mut stats = CasStats {
        snapshot_count: refs.snapshots.len(),
        track_count: refs.tracks.len(),
        tag_count: refs.tags.len(),
        ..Default::default()
    };

    for thash in refs.snapshots.keys() {
        if let Ok(tree) = store.get_tree(thash) {
            stats.total_logical_raw_bytes += tree.total_size;
        }
    }

    for (rhash, _, _) in store.list_recipe_hashes()? {
        stats.recipe_count += 1;
        if let Ok(rec) = store.get_recipe(&rhash) {
            match &rec.recipe {
                FileRecipe::Whole { .. } => stats.whole_recipes += 1,
                FileRecipe::Chunked { .. } => stats.chunked_recipes += 1,
                FileRecipe::Delta { .. } => stats.delta_recipes += 1,
            }
        }
    }

    for (_, _, size) in store.list_object_hashes()? {
        stats.object_count += 1;
        stats.total_stored_object_bytes += size;
    }

    Ok(stats)
}

/// Configuration for [`repack`] / [`repack_with_progress`].
#[derive(Debug, Clone)]
pub struct RepackConfig {
    /// Maximum allowed delta chain depth; chains deeper than this are flattened.
    pub max_delta_depth: u8,
    /// Zstandard compression level used when encoding/re-encoding deltas.
    pub zstd_level: i32,
    /// Minimum file size (bytes) eligible for retroactive delta packing.
    pub min_delta_file_size: u64,
    /// Maximum file size (bytes) eligible for single-file zstd dictionary delta packing.
    pub max_delta_file_size: u64,
    /// Require new delta object to be strictly smaller than `current_stored * min_savings_ratio`.
    pub min_savings_ratio: f64,
    /// Minimum absolute byte savings required before replacing a recipe.
    pub min_savings_bytes: u64,
    /// Compute potential savings without modifying recipes or objects.
    pub dry_run: bool,
    /// Run garbage collection after repacking to reclaim superseded objects.
    pub run_gc: bool,
}

impl Default for RepackConfig {
    fn default() -> Self {
        Self {
            max_delta_depth: 4,
            zstd_level: 9,
            min_delta_file_size: 16 * 1024,
            max_delta_file_size: 256 * 1024 * 1024,
            min_savings_ratio: 0.85,
            min_savings_bytes: 4096,
            dry_run: false,
            run_gc: true,
        }
    }
}

/// Summary returned by [`repack`] / [`repack_with_progress`].
#[derive(Debug, Clone, Default)]
pub struct RepackReport {
    pub recipes_inspected: usize,
    pub chains_flattened: usize,
    pub recipes_redeltaed: usize,
    pub recipes_promoted_to_whole: usize,
    pub estimated_bytes_saved: u64,
    pub gc_reclaimed_bytes: u64,
    pub dry_run: bool,
}

/// Walk a recipe's delta chain in `index`, returning `(depth, root_base_hash)`.
/// Returns `None` if a cycle or missing base is encountered.
fn resolve_chain_root(index: &CasFileIndex, start_hash: &str) -> Option<(u8, String)> {
    let mut cur_hash = start_hash;
    let mut depth = 0u8;
    let mut seen = HashSet::new();
    loop {
        if !seen.insert(cur_hash.to_string()) || depth > MAX_RECONSTRUCT_DEPTH {
            return None;
        }
        let rec = index.by_file_hash.get(cur_hash)?;
        match &rec.recipe {
            FileRecipe::Delta { base_file_hash, .. } => {
                depth = depth.saturating_add(1);
                cur_hash = base_file_hash.as_str();
            }
            _ => return Some((depth, cur_hash.to_string())),
        }
    }
}

/// Check whether setting `target_hash` -> `Delta(base = candidate_base)` would create
/// a cycle or exceed `max_depth`.
fn would_violate_chain(
    index: &CasFileIndex,
    target_hash: &str,
    candidate_base: &str,
    max_depth: u8,
) -> bool {
    if target_hash == candidate_base {
        return true;
    }
    let mut cur = candidate_base;
    let mut depth = 1u8;
    let mut seen = HashSet::new();
    seen.insert(target_hash.to_string());
    while depth <= max_depth {
        if !seen.insert(cur.to_string()) {
            return true;
        }
        let Some(rec) = index.by_file_hash.get(cur) else {
            return true;
        };
        match &rec.recipe {
            FileRecipe::Delta { base_file_hash, .. } => {
                depth = depth.saturating_add(1);
                cur = base_file_hash.as_str();
            }
            _ => return false,
        }
    }
    true
}

/// Optimize delta chains and retroactively deduplicate `Whole` recipes across the CAS store.
///
/// Every replacement is round-trip verified against its ground-truth BLAKE3 hash before
/// atomically updating the recipe file. Snapshot `TreeManifest` hashes are never altered.
pub fn repack(store: &LocalCasStore, cfg: &RepackConfig) -> Result<RepackReport> {
    repack_with_progress(store, cfg, |_, _, _| {})
}

/// Same as [`repack`], with a progress callback `on_progress(phase, completed, total)`.
pub fn repack_with_progress<F>(
    store: &LocalCasStore,
    cfg: &RepackConfig,
    on_progress: F,
) -> Result<RepackReport>
where
    F: FnMut(&str, usize, usize),
{
    repack_selected_with_progress(store, cfg, None, on_progress)
}

/// Optimize only recipes appearing in the selected snapshots. Pool-wide indexing
/// protects shared delta bases; scoped optimization never performs collection.
pub fn repack_snapshots_with_progress<F>(
    store: &LocalCasStore,
    cfg: &RepackConfig,
    snapshots: &[String],
    on_progress: F,
) -> Result<RepackReport>
where
    F: FnMut(&str, usize, usize),
{
    repack_selected_with_progress(store, cfg, Some(snapshots), on_progress)
}
fn repack_selected_with_progress<F>(
    store: &LocalCasStore,
    cfg: &RepackConfig,
    snapshots: Option<&[String]>,
    mut on_progress: F,
) -> Result<RepackReport>
where
    F: FnMut(&str, usize, usize),
{
    let mut report = RepackReport {
        dry_run: cfg.dry_run,
        ..Default::default()
    };

    let mut recipe_count = 0;
    let mut index = store.build_file_index_with_progress(|phase, done, total| {
        if phase == "read_recipes" {
            recipe_count = total.unwrap_or(0);
        }
        on_progress(&format!("index.{phase}"), done, total.unwrap_or(0))
    })?;
    if index.by_file_hash.len() != recipe_count {
        bail!("Cannot optimize with unreadable recipe metadata; verify the store first");
    }
    let tree_hashes = match snapshots {
        Some(selected) => selected.to_vec(),
        None => store.list_tree_hashes()?,
    };
    let mut targets = HashSet::new();

    // Map each file_hash to the filenames it appears under across all trees on disk.
    let mut names_by_hash: HashMap<String, Vec<String>> = HashMap::new();
    for thash in tree_hashes {
        // Selected roots must be valid; silently dropping one would misrepresent scope.
        let tree = store.get_tree(&thash)?;
        for f in tree.files {
            targets.insert(f.file_hash.clone());
            let fname = f
                .path
                .rsplit('/')
                .next()
                .unwrap_or(&f.path)
                .to_ascii_lowercase();
            let list = names_by_hash.entry(f.file_hash).or_default();
            if !list.contains(&fname) {
                list.push(fname);
            }
        }
    }
    if snapshots.is_none() {
        targets.extend(index.by_file_hash.keys().cloned());
    }
    for hash in &targets {
        if !index.by_file_hash.contains_key(hash) {
            bail!("Missing recipe for selected snapshot file {hash}");
        }
    }
    // Rewriting a delta base changes dependent depths, including other games'.
    // Scoped repacking leaves these bases intact instead of editing out-of-scope recipes.
    let protected_bases: HashSet<String> = if snapshots.is_some() {
        index
            .by_file_hash
            .values()
            .filter_map(|record| match &record.recipe {
                FileRecipe::Delta { base_file_hash, .. } => Some(base_file_hash.clone()),
                _ => None,
            })
            .collect()
    } else {
        HashSet::new()
    };
    let all_hashes: Vec<String> = targets
        .iter()
        .filter(|hash| !protected_bases.contains(*hash))
        .cloned()
        .collect();
    report.recipes_inspected = targets.len();

    // Phase 1: Flatten delta chains deeper than `cfg.max_delta_depth`.
    let deep_deltas: Vec<(String, String)> = all_hashes
        .iter()
        .filter_map(|h| {
            let (depth, root) = resolve_chain_root(&index, h)?;
            if depth > cfg.max_delta_depth {
                Some((h.clone(), root))
            } else {
                None
            }
        })
        .collect();

    let flatten_total = deep_deltas.len();
    on_progress("flatten", 0, flatten_total);
    for (idx, (target_hash, root_hash)) in deep_deltas.into_iter().enumerate() {
        let Some(target_rec) = index.by_file_hash.get(&target_hash).cloned() else {
            continue;
        };
        let Some(root_rec) = index.by_file_hash.get(&root_hash).cloned() else {
            continue;
        };
        let target_bytes = reconstruct_file_bytes(store, &index, &target_rec)?;
        let root_bytes = reconstruct_file_bytes(store, &index, &root_rec)?;

        let old_delta_size = match &target_rec.recipe {
            FileRecipe::Delta {
                delta_stored_size, ..
            } => *delta_stored_size,
            _ => target_rec.size,
        };

        // Try direct depth-1 delta against root base; if not worthwhile, promote to Whole.
        let mut flattened_to_delta = false;
        if target_rec.size <= cfg.max_delta_file_size
            && root_rec.size <= cfg.max_delta_file_size
            && !would_violate_chain(&index, &target_hash, &root_hash, cfg.max_delta_depth)
        {
            if let Ok(delta_bytes) = encode_zstd_patch(&root_bytes, &target_bytes, cfg.zstd_level) {
                if (delta_bytes.len() as f64) < (target_bytes.len() as f64) * 0.75 {
                    let verified = decode_zstd_patch(&root_bytes, &delta_bytes, target_rec.size)?;
                    if verified.len() as u64 == target_rec.size
                        && blake3_hex(&verified) == target_rec.file_hash
                    {
                        let new_delta_size = delta_bytes.len() as u64;
                        if !cfg.dry_run {
                            // Delta bytes are already zstd-compressed, store raw.
                            let stored = store.put_object(&delta_bytes, None)?;
                            let updated = FileRecipeRecord {
                                file_hash: target_rec.file_hash.clone(),
                                size: target_rec.size,
                                sketch: target_rec.sketch.clone(),
                                recipe: FileRecipe::Delta {
                                    algo: DeltaAlgo::ZstdPatch,
                                    base_file_hash: root_hash.clone(),
                                    delta_object: stored.hash,
                                    delta_stored_size: stored.stored_size,
                                    chain_depth: 1,
                                },
                            };
                            store.put_recipe(&updated)?;
                            index.by_file_hash.insert(target_hash.clone(), updated);
                        }
                        if old_delta_size > new_delta_size {
                            report.estimated_bytes_saved += old_delta_size - new_delta_size;
                        }
                        report.chains_flattened += 1;
                        flattened_to_delta = true;
                    }
                }
            }
        }

        if !flattened_to_delta {
            if !cfg.dry_run {
                let stored = store.put_object(&target_bytes, Some(3))?;
                let updated = FileRecipeRecord {
                    file_hash: target_rec.file_hash.clone(),
                    size: target_rec.size,
                    sketch: target_rec.sketch.clone(),
                    recipe: FileRecipe::Whole {
                        object: stored.hash,
                        stored_size: stored.stored_size,
                        compressed: stored.compressed,
                    },
                };
                store.put_recipe(&updated)?;
                index.by_file_hash.insert(target_hash.clone(), updated);
            }
            report.chains_flattened += 1;
            report.recipes_promoted_to_whole += 1;
        }

        on_progress("flatten", idx + 1, flatten_total);
    }

    // Phase 2: Retroactive delta packing for `Whole` recipes sharing a filename.
    // Group eligible Whole recipes by filename; keep the largest (or first) as the Whole
    // anchor and try delta-encoding the others against it.
    let mut groups_by_name: HashMap<String, Vec<String>> = HashMap::new();
    for (fhash, rec) in &index.by_file_hash {
        if !targets.contains(fhash) {
            continue;
        }
        if let FileRecipe::Whole { .. } = &rec.recipe {
            if rec.size >= cfg.min_delta_file_size && rec.size <= cfg.max_delta_file_size {
                if let Some(names) = names_by_hash.get(fhash) {
                    for name in names {
                        groups_by_name
                            .entry(name.clone())
                            .or_default()
                            .push(fhash.clone());
                    }
                }
            }
        }
    }

    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut scheduled_targets: HashSet<String> = HashSet::new();
    for (_name, mut hashes) in groups_by_name {
        hashes.sort();
        hashes.dedup();
        if hashes.len() < 2 {
            continue;
        }
        // Choose the largest Whole file in the group as the anchor base (stable tie-break by hash).
        hashes.sort_by(|a, b| {
            let sa = index.by_file_hash.get(a).map(|r| r.size).unwrap_or(0);
            let sb = index.by_file_hash.get(b).map(|r| r.size).unwrap_or(0);
            sb.cmp(&sa).then_with(|| a.cmp(b))
        });
        let base_hash = hashes[0].clone();
        for target_hash in hashes.into_iter().skip(1) {
            if target_hash != base_hash
                && !protected_bases.contains(&target_hash)
                && scheduled_targets.insert(target_hash.clone())
            {
                pairs.push((target_hash, base_hash.clone()));
            }
        }
    }

    let pair_total = pairs.len();
    on_progress("redelta", 0, pair_total);
    for (idx, (target_hash, base_hash)) in pairs.into_iter().enumerate() {
        if would_violate_chain(&index, &target_hash, &base_hash, cfg.max_delta_depth) {
            on_progress("redelta", idx + 1, pair_total);
            continue;
        }
        let Some(target_rec) = index.by_file_hash.get(&target_hash).cloned() else {
            on_progress("redelta", idx + 1, pair_total);
            continue;
        };
        let Some(base_rec) = index.by_file_hash.get(&base_hash).cloned() else {
            on_progress("redelta", idx + 1, pair_total);
            continue;
        };
        let current_stored = match &target_rec.recipe {
            FileRecipe::Whole { stored_size, .. } => *stored_size,
            _ => {
                on_progress("redelta", idx + 1, pair_total);
                continue;
            }
        };

        let target_bytes = reconstruct_file_bytes(store, &index, &target_rec)?;
        let base_bytes = reconstruct_file_bytes(store, &index, &base_rec)?;

        if let Ok(delta_bytes) = encode_zstd_patch(&base_bytes, &target_bytes, cfg.zstd_level) {
            let new_size = delta_bytes.len() as u64;
            let savings = current_stored.saturating_sub(new_size);
            if savings >= cfg.min_savings_bytes
                && (new_size as f64) < (current_stored as f64) * cfg.min_savings_ratio
            {
                let verified = decode_zstd_patch(&base_bytes, &delta_bytes, target_rec.size)?;
                if verified.len() as u64 == target_rec.size
                    && blake3_hex(&verified) == target_rec.file_hash
                {
                    let base_depth = resolve_chain_root(&index, &base_hash)
                        .map(|(d, _)| d)
                        .unwrap_or(0);
                    if !cfg.dry_run {
                        let stored = store.put_object(&delta_bytes, None)?;
                        let updated = FileRecipeRecord {
                            file_hash: target_rec.file_hash.clone(),
                            size: target_rec.size,
                            sketch: target_rec.sketch.clone(),
                            recipe: FileRecipe::Delta {
                                algo: DeltaAlgo::ZstdPatch,
                                base_file_hash: base_hash.clone(),
                                delta_object: stored.hash,
                                delta_stored_size: stored.stored_size,
                                chain_depth: base_depth.saturating_add(1),
                            },
                        };
                        store.put_recipe(&updated)?;
                        index.by_file_hash.insert(target_hash.clone(), updated);
                    }
                    report.recipes_redeltaed += 1;
                    report.estimated_bytes_saved += savings;
                }
            }
        }

        on_progress("redelta", idx + 1, pair_total);
    }

    // Phase 3: Reclaim superseded objects via GC unless skipped or dry-run.
    if snapshots.is_none()
        && !cfg.dry_run
        && cfg.run_gc
        && (report.chains_flattened > 0 || report.recipes_redeltaed > 0)
    {
        on_progress("gc", 0, 1);
        let gc_report = gc_with_progress(store, |phase, done, total| {
            on_progress(&format!("gc.{phase}"), done, total.unwrap_or(0))
        })?;
        report.gc_reclaimed_bytes = gc_report.reclaimed_bytes;
        on_progress("gc", 1, 1);
    }

    Ok(report)
}
