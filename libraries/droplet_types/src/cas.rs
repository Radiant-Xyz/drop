use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const CAS_TREE_FORMAT: &str = "drop-cas/1";

/// Supported binary delta algorithms for [`FileRecipe::Delta`].
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DeltaAlgo {
    /// Zstandard dictionary/patch mode (`zstd --long=30 --patch-from`).
    ZstdPatch,
    /// HDiffPatch (`hdiffz`/`hpatchz`), reserved for future high-ratio binary diffing.
    Hdiff,
}

/// Reference to a single content-defined chunk stored in the CAS.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ChunkRef {
    /// Lowercase 64-char hex BLAKE3 hash of the raw (uncompressed) chunk bytes.
    pub object: String,
    /// Uncompressed chunk length in bytes.
    pub raw_size: u32,
    /// Stored object size on disk (including CAS framing header).
    pub stored_size: u32,
    /// Whether the object payload is zstd-compressed.
    pub compressed: bool,
}

/// Self-describing storage recipe for reconstructing a file from the CAS.
///
/// Stored separately from [`TreeManifest`] so repacking a file with a newer
/// compression or diff algorithm never changes any snapshot's `tree_hash`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FileRecipe {
    /// File is stored as a single immutable CAS object.
    Whole {
        object: String,
        stored_size: u64,
        compressed: bool,
    },
    /// File is split via FastCDC into content-addressed chunks.
    Chunked { chunks: Vec<ChunkRef> },
    /// File is stored as a binary delta against a prior base file.
    Delta {
        algo: DeltaAlgo,
        /// Whole-file BLAKE3 hash of the exact base file required to apply this delta.
        base_file_hash: String,
        /// CAS object hash of the delta blob itself.
        delta_object: String,
        /// Stored size of the delta object in bytes.
        delta_stored_size: u64,
        /// Number of delta hops from a full keyframe (`Whole` or `Chunked`).
        chain_depth: u8,
    },
}

/// Stored recipe record keyed by `file_hash` in `recipes/<h0h1>/<file_hash>.json.zst`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct FileRecipeRecord {
    /// Lowercase 64-char hex BLAKE3 hash of the full uncompressed file (ground truth).
    pub file_hash: String,
    /// Uncompressed file size in bytes.
    pub size: u64,
    /// Storage recipe used to reconstruct this file.
    pub recipe: FileRecipe,
    /// Optional 8-feature shift-invariant MinHash sketch for path-independent similarity matching.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sketch: Option<[u64; 8]>,
}

/// A single logical file entry inside an immutable [`TreeManifest`].
///
/// Deliberately excludes timestamps, raw umask bits, and storage/compression recipes
/// so `tree_hash` is 100% deterministic across hosts, archives, and future repacks.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TreeFileEntry {
    /// Normalized forward-slash relative path (no leading `/`, no `..`).
    pub path: String,
    /// Uncompressed file size in bytes.
    pub size: u64,
    /// Executable bit (Git-style `0o755` vs `0o644` normalization for cross-OS determinism).
    pub executable: bool,
    /// Lowercase 64-char hex BLAKE3 hash of the full uncompressed file (ground truth).
    pub file_hash: String,
}

/// Immutable, deterministic logical snapshot tree describing a complete game directory.
///
/// Its BLAKE3 hash (`tree_hash`) is a universal, permanent snapshot ID: two independent
/// Drop servers ingesting the same game files (from any archive or directory) always
/// produce the exact same `tree_hash`, regardless of timestamp or compression recipe.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TreeManifest {
    /// Namespaced format identifier (e.g. `"drop-cas/1"`), decoupled from upstream Drop's manifest versions.
    pub format: String,
    pub total_size: u64,
    pub files: Vec<TreeFileEntry>,
}

/// Summary metadata for a stored snapshot in the local CAS refs file.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct SnapshotMeta {
    pub tree_hash: String,
    pub created_at: i64,
    pub source_name: Option<String>,
    pub total_size: u64,
    pub file_count: usize,
}

/// Lightweight refs database stored inside a CAS root (`refs.json`) mapping
/// mutable release tracks (branches) and arbitrary tags to immutable trees.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct CasRefs {
    /// Release track / branch name -> head tree hash.
    pub tracks: BTreeMap<String, String>,
    /// Arbitrary tag / version string -> tree hash.
    pub tags: BTreeMap<String, String>,
    /// All known snapshots keyed by permanent tree hash.
    pub snapshots: BTreeMap<String, SnapshotMeta>,
}
