use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use droplet_types::{
    CasRefs, FileRecipe, FileRecipeRecord, SnapshotMeta, TreeManifest, CAS_TREE_FORMAT,
};
use tempfile::NamedTempFile;

use crate::cas::similarity::SketchIndex;

const OBJECT_MAGIC: &[u8; 4] = b"DCAS";
const OBJECT_VERSION: u8 = 1;
const ENCODING_RAW: u8 = 0;
const ENCODING_ZSTD: u8 = 1;
const HEADER_LEN: usize = 8;

/// Validate that a hash string is a 64-char lowercase hex BLAKE3 digest.
pub fn validate_hash(hash: &str) -> Result<()> {
    if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        bail!("invalid BLAKE3 hex hash: {hash}");
    }
    Ok(())
}

/// Compute lowercase hex BLAKE3 hash of a byte slice.
pub fn blake3_hex(data: &[u8]) -> String {
    blake3::hash(data).to_hex().to_string()
}

/// Query available disk space (in bytes) on the filesystem containing `path`.
/// Returns `None` if unsupported on the current platform or if the syscall fails.
pub fn available_disk_space(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
        if rc == 0 {
            Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
        } else {
            None
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// Result of storing an object in the CAS.
#[derive(Debug, Clone)]
pub struct StoredObject {
    pub hash: String,
    pub stored_size: u64,
    pub compressed: bool,
    pub already_existed: bool,
}

/// Local filesystem Content-Addressed Store rooted at a directory.
///
/// Layout:
/// - `objects/<h0h1>/<h2h3>/<hash>` — immutable framed blobs (raw or zstd)
/// - `recipes/<h0h1>/<file_hash>.json.zst` — upgradeable per-file storage recipes + similarity sketches
/// - `trees/<h0h1>/<tree_hash>.json.zst` — immutable logical snapshot trees (permanent snapshot IDs)
/// - `refs.json` — mutable tracks, tags, and snapshot metadata
#[derive(Debug, Clone)]
pub struct LocalCasStore {
    root: PathBuf,
}

impl LocalCasStore {
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref().to_path_buf();
        for sub in ["objects", "recipes", "trees"] {
            super::durability::create_dir_all(&root.join(sub)).with_context(|| {
                format!("failed to create CAS {sub} dir under {}", root.display())
            })?;
        }
        Ok(Self { root })
    }

    /// Durable generation for physical-size caches, shared with the web server.
    /// A mutation marks active before touching data and writes a new idle generation
    /// afterward, including failure paths. Readers never cache an active generation.
    pub fn mark_storage_generation(&self, active: bool) -> Result<()> {
        self.mark_storage_generation_for(active, None)
    }

    pub fn mark_storage_generation_for(&self, active: bool, operation: Option<&str>) -> Result<()> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos();
        let value = serde_json::json!({"version":1,"generation":format!("{}-{nonce}", std::process::id()),"active":active,"operation":operation});
        let mut tmp = NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(&mut tmp, &value)?;
        let path = self.root.join(".storage-generation.json");
        super::durability::persist(tmp, &path, true)?;
        Ok(())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Advisory ownership shared by the managed server session and standalone CLI.
    /// Keep the returned file alive through filesystem and database publication.
    pub fn lock_writer(&self, wait: bool) -> Result<cas_install::FileLock> {
        cas_install::Root::open(&self.root)?.lock_store(wait)
    }

    pub fn object_path(&self, hash: &str) -> Result<PathBuf> {
        validate_hash(hash)?;
        Ok(self
            .root
            .join("objects")
            .join(&hash[0..2])
            .join(&hash[2..4])
            .join(hash))
    }

    pub fn recipe_path(&self, file_hash: &str) -> Result<PathBuf> {
        validate_hash(file_hash)?;
        Ok(self
            .root
            .join("recipes")
            .join(&file_hash[0..2])
            .join(format!("{file_hash}.json.zst")))
    }

    pub fn tree_path(&self, tree_hash: &str) -> Result<PathBuf> {
        validate_hash(tree_hash)?;
        Ok(self
            .root
            .join("trees")
            .join(&tree_hash[0..2])
            .join(format!("{tree_hash}.json.zst")))
    }

    pub fn refs_path(&self) -> PathBuf {
        self.root.join("refs.json")
    }

    pub fn has_object(&self, hash: &str) -> Result<bool> {
        Ok(self.object_path(hash)?.is_file())
    }

    /// Inspect stored object size and compression flag without reading the full payload.
    pub fn stat_object(&self, hash: &str) -> Result<Option<(u64, bool)>> {
        let path = self.object_path(hash)?;
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut f = File::open(&path)?;
        let mut hdr = [0u8; HEADER_LEN];
        f.read_exact(&mut hdr)?;
        if &hdr[0..4] != OBJECT_MAGIC || hdr[4] != OBJECT_VERSION {
            bail!("corrupt CAS object header at {}", path.display());
        }
        let compressed = match hdr[5] {
            ENCODING_RAW => false,
            ENCODING_ZSTD => true,
            other => bail!("unknown CAS encoding byte {other} at {}", path.display()),
        };
        Ok(Some((meta.len(), compressed)))
    }

    /// Store raw bytes as an immutable CAS object keyed by its BLAKE3 hash.
    ///
    /// If `zstd_level` is `Some(lvl)`, zstd is used only when it shrinks
    /// the payload by at least 5%; otherwise the bytes are stored raw.
    pub fn put_object(&self, raw: &[u8], zstd_level: Option<i32>) -> Result<StoredObject> {
        let hash = blake3_hex(raw);
        self.put_object_with_hash(&hash, raw, zstd_level)
    }

    /// Store raw bytes using a precomputed BLAKE3 hash (idempotent & crash-safe).
    pub fn put_object_with_hash(
        &self,
        hash: &str,
        raw: &[u8],
        zstd_level: Option<i32>,
    ) -> Result<StoredObject> {
        if let Some((stored_size, compressed)) = self.stat_object(hash)? {
            return Ok(StoredObject {
                hash: hash.to_string(),
                stored_size,
                compressed,
                already_existed: true,
            });
        }

        let (payload, compressed) = if let Some(level) = zstd_level {
            if raw.len() >= 128 {
                let z = zstd::bulk::compress(raw, level)?;
                if z.len() * 100 < raw.len() * 95 {
                    (z, true)
                } else {
                    (raw.to_vec(), false)
                }
            } else {
                (raw.to_vec(), false)
            }
        } else {
            (raw.to_vec(), false)
        };

        let path = self.object_path(hash)?;
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("object path missing parent"))?;
        if !parent.is_dir() {
            super::durability::create_dir_all(parent)?;
        }

        // Write to a sibling temp file and atomically rename (`persist_noclobber`).
        // Data and the directory entry must be durable before this hash becomes
        // reusable. Otherwise a failed ingest could reuse an unflushed object.
        let mut tmp = NamedTempFile::new_in(parent)?;
        let mut header = [0u8; HEADER_LEN];
        header[0..4].copy_from_slice(OBJECT_MAGIC);
        header[4] = OBJECT_VERSION;
        header[5] = if compressed {
            ENCODING_ZSTD
        } else {
            ENCODING_RAW
        };
        tmp.write_all(&header)?;
        tmp.write_all(&payload)?;

        let stored_size = (HEADER_LEN + payload.len()) as u64;
        match super::durability::persist(tmp, &path, false) {
            Ok(()) => Ok(StoredObject {
                hash: hash.to_string(),
                stored_size,
                compressed,
                already_existed: false,
            }),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                let (existing_size, existing_comp) = self
                    .stat_object(hash)?
                    .ok_or_else(|| anyhow!("object disappeared after AlreadyExists: {hash}"))?;
                Ok(StoredObject {
                    hash: hash.to_string(),
                    stored_size: existing_size,
                    compressed: existing_comp,
                    already_existed: true,
                })
            }
            Err(err) => Err(err.into()),
        }
    }

    /// Read and BLAKE3-verify a CAS object. Never returns corrupted bytes.
    pub fn get_object(&self, hash: &str) -> Result<Vec<u8>> {
        self.get_object_limited(hash, u64::MAX)
    }

    /// Decode within the recipe's declared size before verifying its hash.
    pub fn get_object_limited(&self, hash: &str, maximum: u64) -> Result<Vec<u8>> {
        let path = self.object_path(hash)?;
        let mut f = File::open(&path)
            .with_context(|| format!("missing CAS object {hash} at {}", path.display()))?;
        let mut hdr = [0u8; HEADER_LEN];
        f.read_exact(&mut hdr)
            .with_context(|| format!("truncated CAS object header for {hash}"))?;
        if &hdr[0..4] != OBJECT_MAGIC || hdr[4] != OBJECT_VERSION {
            bail!("invalid CAS object header for {hash}");
        }
        let raw = match hdr[5] {
            ENCODING_RAW => cas_install::read_bounded(f, maximum)?,
            ENCODING_ZSTD => {
                let mut decoder = zstd::stream::read::Decoder::new(f)?;
                decoder.window_log_max(
                    (64 - maximum.saturating_sub(1).leading_zeros()).clamp(10, 27),
                )?;
                cas_install::read_bounded(decoder, maximum)
                    .with_context(|| format!("zstd decompression failed for CAS object {hash}"))?
            }
            other => bail!("unknown CAS object encoding {other} for {hash}"),
        };

        let actual = blake3_hex(&raw);
        if actual != hash {
            bail!("CAS object corruption detected for {hash}: actual BLAKE3 is {actual}");
        }
        Ok(raw)
    }

    /// Verification hashes the decoded stream without retaining its bytes.
    pub fn verify_object(&self, hash: &str) -> Result<()> {
        let mut file = File::open(self.object_path(hash)?)?;
        let mut header = [0; HEADER_LEN];
        file.read_exact(&mut header)?;
        if &header[..4] != OBJECT_MAGIC || header[4] != OBJECT_VERSION {
            bail!("invalid CAS object header for {hash}");
        }
        let mut hasher = blake3::Hasher::new();
        match header[5] {
            ENCODING_RAW => {
                std::io::copy(&mut file, &mut hasher)?;
            }
            ENCODING_ZSTD => {
                let mut decoder = zstd::stream::read::Decoder::new(file)?;
                decoder.window_log_max(27)?;
                std::io::copy(&mut decoder, &mut hasher)?;
            }
            other => bail!("unknown CAS object encoding {other}"),
        }
        if hasher.finalize().to_hex().as_str() != hash {
            bail!("CAS object corruption detected for {hash}");
        }
        Ok(())
    }

    /// Atomically write or upgrade a [`FileRecipeRecord`] for `record.file_hash`.
    ///
    /// Because recipes live outside `TreeManifest`, upgrading a recipe (e.g. repacking
    /// with a newer diff/compression algorithm) never alters any snapshot's `tree_hash`.
    pub fn put_recipe(&self, record: &FileRecipeRecord) -> Result<()> {
        validate_hash(&record.file_hash)?;
        let path = self.recipe_path(&record.file_hash)?;
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("recipe path missing parent"))?;
        super::durability::create_dir_all(parent)?;

        let json = serde_json::to_vec(record)?;
        if json.len() as u64 > cas_install::TRANSFER_LIMITS.recipe_json_bytes {
            bail!("CAS recipe exceeds metadata size limit");
        }
        let compressed = zstd::bulk::compress(&json, 3)?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        tmp.write_all(&compressed)?;
        super::durability::persist(tmp, &path, true)?;
        Ok(())
    }

    /// Load a [`FileRecipeRecord`] for `file_hash`.
    pub fn get_recipe(&self, file_hash: &str) -> Result<FileRecipeRecord> {
        let path = self.recipe_path(file_hash)?;
        let compressed = File::open(&path)
            .with_context(|| format!("missing recipe for {file_hash} at {}", path.display()))?;
        let json = cas_install::read_bounded(
            zstd::stream::read::Decoder::new(compressed)?,
            cas_install::TRANSFER_LIMITS.recipe_json_bytes,
        )
        .with_context(|| format!("failed to decompress recipe for {file_hash}"))?;
        let record: FileRecipeRecord = serde_json::from_slice(&json)
            .with_context(|| format!("failed to deserialize recipe for {file_hash}"))?;
        if record.file_hash != file_hash {
            bail!(
                "recipe file_hash mismatch: expected {file_hash}, got {}",
                record.file_hash
            );
        }
        Ok(record)
    }

    /// Explicitly delete a snapshot from `refs.json` (plus any tracks/tags pointing
    /// to it) and remove its tree manifest file. Run [`gc`](crate::cas::gc) afterwards
    /// to reclaim any chunks/recipes no longer referenced by remaining snapshots.
    pub fn delete_snapshot(&self, tree_hash: &str) -> Result<bool> {
        validate_hash(tree_hash)?;
        let mut refs = self.load_refs()?;
        let removed_meta = refs.snapshots.remove(tree_hash).is_some();
        refs.tracks.retain(|_, v| v != tree_hash);
        refs.tags.retain(|_, v| v != tree_hash);
        self.save_refs(&refs)?;

        let tree_path = self.tree_path(tree_hash)?;
        let removed_tree = if tree_path.is_file() {
            fs::remove_file(&tree_path)?;
            true
        } else {
            false
        };
        Ok(removed_meta || removed_tree)
    }

    /// Store an immutable [`TreeManifest`] and return its permanent BLAKE3 `tree_hash`.
    pub fn put_tree(&self, tree: &TreeManifest) -> Result<String> {
        let json = serde_json::to_vec(tree)?;
        if json.len() as u64 > cas_install::TRANSFER_LIMITS.tree_json_bytes {
            bail!("CAS tree exceeds metadata size limit");
        }
        let hash = blake3_hex(&json);
        let path = self.tree_path(&hash)?;
        if path.is_file() {
            return Ok(hash);
        }
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("tree path missing parent"))?;
        super::durability::create_dir_all(parent)?;

        let compressed = zstd::bulk::compress(&json, 3)?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        tmp.write_all(&compressed)?;

        match super::durability::persist(tmp, &path, false) {
            Ok(()) => Ok(hash),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(hash),
            Err(err) => Err(err.into()),
        }
    }

    /// Load and BLAKE3-verify a [`TreeManifest`].
    pub fn get_tree(&self, tree_hash: &str) -> Result<TreeManifest> {
        let path = self.tree_path(tree_hash)?;
        let compressed = File::open(&path)
            .with_context(|| format!("missing tree {tree_hash} at {}", path.display()))?;
        let json = cas_install::read_bounded(
            zstd::stream::read::Decoder::new(compressed)?,
            cas_install::TRANSFER_LIMITS.tree_json_bytes,
        )
        .with_context(|| format!("failed to decompress tree {tree_hash}"))?;
        let actual = blake3_hex(&json);
        if actual != tree_hash {
            bail!("tree corruption detected for {tree_hash}: actual BLAKE3 is {actual}");
        }
        let tree: TreeManifest = serde_json::from_slice(&json)
            .with_context(|| format!("failed to deserialize tree {tree_hash}"))?;
        if tree.format != CAS_TREE_FORMAT {
            bail!(
                "unsupported CAS tree format '{}' in {tree_hash} (expected '{CAS_TREE_FORMAT}')",
                tree.format
            );
        }
        Ok(tree)
    }

    /// List all tree hashes present on disk under `trees/`.
    pub fn list_tree_hashes(&self) -> Result<Vec<String>> {
        let mut hashes = Vec::new();
        let trees_dir = self.root.join("trees");
        if !trees_dir.is_dir() {
            return Ok(hashes);
        }
        for entry in walkdir::WalkDir::new(trees_dir)
            .into_iter()
            .filter_map(std::result::Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                if let Some(stem) = name.strip_suffix(".json.zst") {
                    if validate_hash(stem).is_ok() {
                        hashes.push(stem.to_string());
                    }
                }
            }
        }
        hashes.sort();
        Ok(hashes)
    }

    /// List all recipe file hashes present on disk under `recipes/`.
    pub fn list_recipe_hashes(&self) -> Result<Vec<(String, PathBuf, u64)>> {
        self.list_recipe_hashes_with_progress(|_| {})
    }

    pub fn list_recipe_hashes_with_progress<F: FnMut(usize)>(
        &self,
        mut on_progress: F,
    ) -> Result<Vec<(String, PathBuf, u64)>> {
        let mut out = Vec::new();
        let recipes_dir = self.root.join("recipes");
        if !recipes_dir.is_dir() {
            return Ok(out);
        }
        for entry in walkdir::WalkDir::new(recipes_dir)
            .into_iter()
            .filter_map(std::result::Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                if let Some(stem) = name.strip_suffix(".json.zst") {
                    if validate_hash(stem).is_ok() {
                        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                        out.push((stem.to_string(), entry.into_path(), size));
                        on_progress(out.len());
                    }
                }
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(out)
    }

    /// List all object hashes present on disk under `objects/`.
    pub fn list_object_hashes(&self) -> Result<Vec<(String, PathBuf, u64)>> {
        self.list_object_hashes_with_progress(|_| {})
    }

    pub fn list_object_hashes_with_progress<F: FnMut(usize)>(
        &self,
        mut on_progress: F,
    ) -> Result<Vec<(String, PathBuf, u64)>> {
        let mut out = Vec::new();
        let objects_dir = self.root.join("objects");
        if !objects_dir.is_dir() {
            return Ok(out);
        }
        for entry in walkdir::WalkDir::new(objects_dir)
            .into_iter()
            .filter_map(std::result::Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                if validate_hash(name).is_ok() {
                    let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    out.push((name.to_string(), entry.into_path(), size));
                    on_progress(out.len());
                }
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(out)
    }

    /// Read `refs.json` (returns empty `CasRefs` if it does not exist yet).
    pub fn load_refs(&self) -> Result<CasRefs> {
        let path = self.refs_path();
        match fs::read(&path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(CasRefs::default()),
            Err(e) => Err(e.into()),
        }
    }

    /// Atomically persist `refs.json`.
    pub fn save_refs(&self, refs: &CasRefs) -> Result<()> {
        let path = self.refs_path();
        let bytes = serde_json::to_vec_pretty(refs)?;
        let mut tmp = NamedTempFile::new_in(&self.root)?;
        tmp.write_all(&bytes)?;
        super::durability::persist(tmp, &path, true)?;
        Ok(())
    }

    /// Resolve a user-supplied reference (tag name, track name, full tree hash,
    /// or unique hash prefix) to a permanent `tree_hash`.
    pub fn resolve_ref(&self, reference: &str) -> Result<String> {
        let refs = self.load_refs()?;
        if let Some(h) = refs.tags.get(reference) {
            return Ok(h.clone());
        }
        if let Some(h) = refs.tracks.get(reference) {
            return Ok(h.clone());
        }
        if validate_hash(reference).is_ok() && self.tree_path(reference)?.is_file() {
            return Ok(reference.to_string());
        }
        let mut candidates: HashSet<String> = refs
            .snapshots
            .keys()
            .filter(|h| h.starts_with(reference))
            .cloned()
            .collect();
        for h in self.list_tree_hashes()? {
            if h.starts_with(reference) {
                candidates.insert(h);
            }
        }
        match candidates.len() {
            0 => bail!("unknown snapshot ref, tag, track, or tree hash: '{reference}'"),
            1 => Ok(candidates.into_iter().next().unwrap()),
            n => bail!("ambiguous tree prefix '{reference}' ({n} matches)"),
        }
    }

    /// Record a newly ingested snapshot in `refs.json` with optional track and tags.
    pub fn register_snapshot(
        &self,
        tree_hash: &str,
        tree: &TreeManifest,
        created_at: i64,
        source_name: Option<String>,
        track: Option<&str>,
        tags: &[String],
    ) -> Result<()> {
        let mut refs = self.load_refs()?;
        refs.snapshots.insert(
            tree_hash.to_string(),
            SnapshotMeta {
                tree_hash: tree_hash.to_string(),
                created_at,
                source_name,
                total_size: tree.total_size,
                file_count: tree.files.len(),
            },
        );
        if let Some(t) = track {
            refs.tracks.insert(t.to_string(), tree_hash.to_string());
        }
        for tag in tags {
            refs.tags.insert(tag.clone(), tree_hash.to_string());
        }
        self.save_refs(&refs)
    }

    /// Build an in-memory lookup index of all known recipes, latest path mappings,
    /// and MinHash similarity sketches across the CAS.
    pub fn build_file_index(&self) -> Result<CasFileIndex> {
        self.build_file_index_with_progress(|_, _, _| {})
    }

    pub fn build_file_index_with_progress<F>(&self, mut on_progress: F) -> Result<CasFileIndex>
    where
        F: FnMut(&str, usize, Option<usize>),
    {
        let mut by_file_hash: HashMap<String, FileRecipeRecord> = HashMap::new();
        let mut sketch_index = SketchIndex::default();

        on_progress("scan_recipes", 0, None);
        let recipes =
            self.list_recipe_hashes_with_progress(|done| on_progress("scan_recipes", done, None))?;
        let total = recipes.len();
        on_progress("read_recipes", 0, Some(total));
        for (index, (file_hash, _, _)) in recipes.into_iter().enumerate() {
            if let Ok(rec) = self.get_recipe(&file_hash) {
                if let Some(sketch) = &rec.sketch {
                    sketch_index.insert(&rec.file_hash, sketch);
                }
                by_file_hash.insert(rec.file_hash.clone(), rec);
            }
            on_progress("read_recipes", index + 1, Some(total));
        }

        let refs = self.load_refs().unwrap_or_default();
        let mut by_path_ts: BTreeMap<String, (i64, String)> = BTreeMap::new();
        let trees = self.list_tree_hashes()?;
        let total = trees.len();
        on_progress("index_trees", 0, Some(total));
        for (index, thash) in trees.into_iter().enumerate() {
            if let Ok(tree) = self.get_tree(&thash) {
                let ts = refs
                    .snapshots
                    .get(&thash)
                    .map(|m| m.created_at)
                    .unwrap_or(0);
                for entry in tree.files {
                    let replace = match by_path_ts.get(&entry.path) {
                        None => true,
                        Some((prev_ts, _)) => ts >= *prev_ts,
                    };
                    if replace {
                        by_path_ts.insert(entry.path, (ts, entry.file_hash));
                    }
                }
            }
            on_progress("index_trees", index + 1, Some(total));
        }

        on_progress("index_trees", total, Some(total));
        Ok(CasFileIndex {
            by_file_hash,
            by_path: by_path_ts.into_iter().map(|(k, (_, h))| (k, h)).collect(),
            sketch_index,
        })
    }
}

pub fn recipe_depth(recipe: &FileRecipe) -> u8 {
    match recipe {
        FileRecipe::Whole { .. } | FileRecipe::Chunked { .. } => 0,
        FileRecipe::Delta { chain_depth, .. } => *chain_depth,
    }
}

/// In-memory index of existing recipes, path mappings, and similarity sketches.
#[derive(Debug, Default)]
pub struct CasFileIndex {
    pub by_file_hash: HashMap<String, FileRecipeRecord>,
    /// Most recent `file_hash` observed at each relative path.
    pub by_path: BTreeMap<String, String>,
    /// Inverted MinHash index for path-independent renamed-file similarity lookup.
    pub sketch_index: SketchIndex,
}
