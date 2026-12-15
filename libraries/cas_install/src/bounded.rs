use std::io::Read;

pub fn validate_recipe(
    record: &droplet_types::FileRecipeRecord,
    expected_size: u64,
) -> anyhow::Result<()> {
    if record.size != expected_size {
        anyhow::bail!("Recipe size does not match the snapshot");
    }
    if let droplet_types::FileRecipe::Chunked { chunks } = &record.recipe {
        let total = chunks
            .iter()
            .try_fold(0u64, |sum, chunk| {
                sum.checked_add(u64::from(chunk.raw_size))
            })
            .ok_or_else(|| anyhow::anyhow!("Recipe chunk sizes overflow"))?;
        if total != record.size {
            anyhow::bail!("Recipe chunk sizes do not match file size");
        }
    }
    Ok(())
}

/// Group work by bytes and count. A single larger item gets its own batch so
/// existing large files remain supported without multiplying their memory use.
pub fn byte_batches<'a, T>(
    items: &'a [T],
    maximum_count: usize,
    maximum_bytes: u64,
    size: impl Fn(&T) -> u64 + 'a,
) -> impl Iterator<Item = &'a [T]> + 'a {
    let mut offset = 0;
    std::iter::from_fn(move || {
        if offset == items.len() {
            return None;
        }
        let start = offset;
        let mut bytes = 0u64;
        while offset < items.len() && offset - start < maximum_count.max(1) {
            let next = size(&items[offset]);
            if offset > start && next > maximum_bytes.saturating_sub(bytes) {
                break;
            }
            bytes = bytes.saturating_add(next);
            offset += 1;
        }
        Some(&items[start..offset])
    })
}

/// Bound decoded input before extending a buffer, and surface allocation errors.
pub fn read_bounded(mut reader: impl Read, maximum: u64) -> anyhow::Result<Vec<u8>> {
    let mut output = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        let count = reader.read(&mut chunk)?;
        if count == 0 {
            return Ok(output);
        }
        if (count as u64) > maximum.saturating_sub(output.len() as u64) {
            anyhow::bail!("Decoded input exceeds its declared size limit ({maximum} bytes)");
        }
        output.try_reserve(count)?;
        output.extend_from_slice(&chunk[..count]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_decoded_input_without_trusting_an_allocation_hint() {
        assert_eq!(read_bounded(&b"abc"[..], 3).unwrap(), b"abc");
        assert!(read_bounded(&b"abcd"[..], 3).is_err());
        assert!(read_bounded(&b"a"[..], 0).is_err());
        assert!(read_bounded(&b""[..], 0).unwrap().is_empty());
        assert_eq!(read_bounded(&b"small"[..], u64::MAX).unwrap(), b"small");
    }

    #[test]
    fn batches_by_bytes_without_rejecting_a_single_large_legacy_file() {
        let sizes = [4, 4, 20, 1, 2];
        let batches: Vec<_> = byte_batches(&sizes, 3, 8, |n| *n).collect();
        assert_eq!(batches, vec![&sizes[0..2], &sizes[2..3], &sizes[3..5]]);
    }
}
