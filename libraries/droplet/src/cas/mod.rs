mod archive;
mod archive_scratch;
pub mod delta;
pub mod ingest;
pub mod maintenance;
pub mod patch;
pub mod similarity;
pub mod store;
mod volumes;

#[cfg(test)]
mod tests;

pub use delta::{apply_delta, decode_zstd_patch, encode_zstd_patch, reconstruct_file_bytes};
pub use ingest::{
    IngestConfig, IngestStats, ingest_snapshot, ingest_snapshot_with_password,
    ingest_snapshot_with_volumes, normalize_rel_path,
};
pub use maintenance::{
    CasStats, FsckReport, GcReport, RepackConfig, RepackReport, cas_stats, fsck,
    fsck_with_progress, gc, rebuild_refs_from_trees, repack, repack_with_progress,
};
pub use patch::{PatchStats, checkout_or_patch, hash_file_streaming};
pub use similarity::{CompressionProbe, SketchIndex, compute_sketch, probe_compression};
pub use store::{CasFileIndex, LocalCasStore, StoredObject, blake3_hex, validate_hash};
