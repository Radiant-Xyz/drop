use std::collections::HashSet;
use std::io::Write;

use anyhow::{Context, Result, anyhow, bail};
use droplet_types::{DeltaAlgo, FileRecipe, FileRecipeRecord};

use crate::cas::store::{CasFileIndex, LocalCasStore, blake3_hex};

/// Maximum delta chain depth allowed during reconstruction to guard against
/// malformed recipes or runaway chains.
pub const MAX_RECONSTRUCT_DEPTH: u8 = 16;

/// Encode a binary delta from `base` -> `target` using Zstandard dictionary
/// long-distance matching (`zstd --long=30 --patch-from`).
pub fn encode_zstd_patch(base: &[u8], target: &[u8], level: i32) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = zstd::stream::write::Encoder::with_dictionary(&mut out, level, base)
        .context("failed to create zstd patch encoder")?;
    encoder
        .long_distance_matching(true)
        .context("failed to enable zstd long distance matching")?;
    encoder
        .window_log(30)
        .context("failed to set zstd window log")?;
    encoder.set_pledged_src_size(Some(target.len() as u64))?;
    encoder.write_all(target)?;
    encoder.finish()?;
    Ok(out)
}

/// Apply a `zstd-patch` binary delta onto `base` to reconstruct the target bytes.
pub fn decode_zstd_patch(base: &[u8], delta: &[u8], expected: u64) -> Result<Vec<u8>> {
    let capacity = usize::try_from(expected).context("delta output does not fit address space")?;
    let mut out = Vec::new();
    out.try_reserve_exact(capacity)
        .context("not enough memory for delta output")?;
    // Bulk decoding uses the destination as history instead of allocating the
    // potentially enormous history window declared by an untrusted frame.
    let mut decoder = zstd::bulk::Decompressor::with_dictionary(base)?;
    decoder.decompress_to_buffer(delta, &mut out)?;
    if out.len() as u64 != expected {
        bail!("delta output size mismatch");
    }
    Ok(out)
}

/// Apply any supported [`DeltaAlgo`] onto `base`.
pub fn apply_delta(algo: DeltaAlgo, base: &[u8], delta: &[u8], expected: u64) -> Result<Vec<u8>> {
    match algo {
        DeltaAlgo::ZstdPatch => decode_zstd_patch(base, delta, expected),
        DeltaAlgo::Hdiff => bail!("HDiffPatch (hdiff) delta decoding is not yet enabled"),
    }
}

/// Reconstruct the complete verified bytes of a [`FileRecipeRecord`] from the CAS,
/// following bounded delta chains when needed.
pub fn reconstruct_file_bytes(
    store: &LocalCasStore,
    index: &CasFileIndex,
    record: &FileRecipeRecord,
) -> Result<Vec<u8>> {
    let mut visited = HashSet::new();
    reconstruct_inner(store, index, record, 0, &mut visited)
}

fn reconstruct_inner(
    store: &LocalCasStore,
    index: &CasFileIndex,
    record: &FileRecipeRecord,
    depth: u8,
    visited: &mut HashSet<String>,
) -> Result<Vec<u8>> {
    if depth > MAX_RECONSTRUCT_DEPTH {
        bail!(
            "delta chain exceeded maximum reconstruction depth ({MAX_RECONSTRUCT_DEPTH}) for {}",
            record.file_hash
        );
    }
    cas_install::validate_recipe(record, record.size)?;
    if !visited.insert(record.file_hash.clone()) {
        bail!("delta cycle detected at file hash {}", record.file_hash);
    }

    let bytes = match &record.recipe {
        FileRecipe::Whole { object, .. } => store.get_object_limited(object, record.size)?,
        FileRecipe::Chunked { chunks } => {
            let mut buf = Vec::new();
            for chunk in chunks {
                let data = store.get_object_limited(&chunk.object, u64::from(chunk.raw_size))?;
                if data.len() != chunk.raw_size as usize {
                    bail!(
                        "chunk {} length mismatch: expected {}, got {}",
                        chunk.object,
                        chunk.raw_size,
                        data.len()
                    );
                }
                if (buf.len() as u64).saturating_add(data.len() as u64) > record.size {
                    bail!("chunk sum exceeds file size");
                }
                buf.try_reserve(data.len())?;
                buf.extend_from_slice(&data);
            }
            buf
        }
        FileRecipe::Delta {
            algo,
            base_file_hash,
            delta_object,
            ..
        } => {
            let base_record = index.by_file_hash.get(base_file_hash).ok_or_else(|| {
                anyhow!(
                    "missing base file recipe {base_file_hash} required by delta for {}",
                    record.file_hash
                )
            })?;
            let base_bytes = reconstruct_inner(store, index, base_record, depth + 1, visited)?;
            let delta_bytes = store.get_object_limited(
                delta_object,
                zstd::zstd_safe::compress_bound(usize::try_from(record.size)?) as u64,
            )?;
            apply_delta(*algo, &base_bytes, &delta_bytes, record.size)?
        }
    };

    if bytes.len() as u64 != record.size {
        bail!(
            "reconstructed size mismatch for {}: expected {}, got {}",
            record.file_hash,
            record.size,
            bytes.len()
        );
    }
    let actual_hash = blake3_hex(&bytes);
    if actual_hash != record.file_hash {
        bail!(
            "reconstructed BLAKE3 mismatch for {}: expected {}, got {}",
            record.file_hash,
            record.file_hash,
            actual_hash
        );
    }

    Ok(bytes)
}
