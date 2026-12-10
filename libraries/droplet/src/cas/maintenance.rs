use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use anyhow::Result;
use droplet_types::{CasRefs, FileRecipe, FileRecipeRecord, SnapshotMeta};

use crate::cas::delta::{MAX_RECONSTRUCT_DEPTH, reconstruct_file_bytes};
use crate::cas::store::{CasFileIndex, LocalCasStore};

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
    let progress_cb = Mutex::new(on_progress);
    let mut report = FsckReport::default();
    let mut required_file_hashes: HashSet<String> = HashSet::new();
    let mut required_objects: HashSet<String> = HashSet::new();
    let mut recipes_by_hash: HashMap<String, FileRecipeRecord> = HashMap::new();

    let tree_hashes = store.list_tree_hashes()?;
    let tree_total = tree_hashes.len();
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

    // Load and verify all recipes on disk.
    let recipe_entries = store.list_recipe_hashes()?;
    let recipe_total = recipe_entries.len();
    for (idx, (rhash, _, _)) in recipe_entries.into_iter().enumerate() {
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
                    FileRecipe::Delta { delta_object, .. } => {
                        required_objects.insert(delta_object.clone());
                    }
                }
                recipes_by_hash.insert(rec.file_hash.clone(), rec);
            }
            Err(err) => {
                report.errors.push(format!("recipe {rhash}: {err}"));
            }
        }
        if (idx + 1) % 256 == 0 || idx + 1 == recipe_total {
            if let Ok(mut cb) = progress_cb.lock() {
                cb("recipes", idx + 1, recipe_total);
            }
        }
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
    for rec in recipes_by_hash.values() {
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
    }

    // Collect all objects to verify (both required by recipes and any unreferenced objects on disk).
    let mut all_objects: Vec<(String, bool)> = required_objects
        .iter()
        .map(|h| (h.clone(), true))
        .collect();
    for (obj_hash, _, _) in store.list_object_hashes()? {
        if !required_objects.contains(&obj_hash) {
            all_objects.push((obj_hash, false));
        }
    }
    let obj_total = all_objects.len();
    report.objects_checked = obj_total;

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
                        if let Err(err) = store.get_object(obj_hash) {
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
    let refs = store.load_refs()?;
    let mut live_trees: HashSet<String> = HashSet::new();
    live_trees.extend(refs.snapshots.keys().cloned());
    live_trees.extend(refs.tracks.values().cloned());
    live_trees.extend(refs.tags.values().cloned());

    let full_index = store.build_file_index()?;
    let mut live_recipes: HashSet<String> = HashSet::new();
    let mut live_objects: HashSet<String> = HashSet::new();

    fn mark_recipe_live(
        file_hash: &str,
        full_index: &CasFileIndex,
        live_recipes: &mut HashSet<String>,
        live_objects: &mut HashSet<String>,
    ) {
        if !live_recipes.insert(file_hash.to_string()) {
            return;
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
                    mark_recipe_live(base_file_hash, full_index, live_recipes, live_objects);
                }
            }
        }
    }

    for thash in &live_trees {
        let tree = store.get_tree(thash)?;
        for entry in &tree.files {
            mark_recipe_live(
                &entry.file_hash,
                &full_index,
                &mut live_recipes,
                &mut live_objects,
            );
        }
    }

    let mut report = GcReport {
        live_trees: live_trees.len(),
        live_recipes: live_recipes.len(),
        live_objects: live_objects.len(),
        ..Default::default()
    };

    for (rhash, path, size) in store.list_recipe_hashes()? {
        if !live_recipes.contains(&rhash) {
            fs::remove_file(&path)?;
            report.removed_recipes += 1;
            report.reclaimed_bytes += size;
        }
    }

    for (obj_hash, path, size) in store.list_object_hashes()? {
        if !live_objects.contains(&obj_hash) {
            fs::remove_file(&path)?;
            report.removed_objects += 1;
            report.reclaimed_bytes += size;
        }
    }

    // Also sweep any leftover `.tmp*` files left behind by a crashed ingest.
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
