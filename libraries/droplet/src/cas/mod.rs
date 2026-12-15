mod archive;
mod archive_scratch;
mod durability;
pub mod delta;
pub mod ingest;
pub mod maintenance;
pub mod patch;
pub mod similarity;
pub mod store;
mod volumes;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod resource_limits_tests;

pub use delta::{apply_delta, decode_zstd_patch, encode_zstd_patch, reconstruct_file_bytes};
pub use ingest::{
    ingest_snapshot, ingest_snapshot_with_password, ingest_snapshot_with_volumes,
    normalize_rel_path, IngestConfig, IngestStats,
};
pub use maintenance::{
    cas_stats, fsck, fsck_snapshots_with_progress, fsck_with_progress, gc, gc_with_progress,
    rebuild_refs_from_trees, repack, repack_snapshots_with_progress, repack_with_progress,
    CasStats, FsckReport, GcReport, RepackConfig, RepackReport,
};
pub use patch::{checkout_or_patch, hash_file_streaming, PatchStats};
pub use similarity::{compute_sketch, probe_compression, CompressionProbe, SketchIndex};
pub use store::{blake3_hex, validate_hash, CasFileIndex, LocalCasStore, StoredObject};
