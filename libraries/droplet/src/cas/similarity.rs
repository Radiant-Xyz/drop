/// Shift-invariant 8-feature MinHash similarity sketching and stratified
/// multi-level compression probing.
use std::collections::HashMap;

const SKETCH_LEN: usize = 8;
const WINDOW_LEN: usize = 32;
const ANCHOR_MASK: u64 = 0xFF; // ~1 content-defined anchor every 256 bytes

/// Result of stratified compression probing across a file.
#[derive(Debug, Clone, Copy)]
pub struct CompressionProbe {
    /// Recommended zstd level (`None` if the file is incompressible).
    pub zstd_level: Option<i32>,
    /// Estimated compressed/raw ratio from the stratified sample.
    pub estimated_ratio: f64,
}

fn make_gear_table() -> [u64; 256] {
    let mut table = [0u64; 256];
    let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
    for slot in &mut table {
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        *slot = x.wrapping_mul(0x2545_f491_4f6c_dd1d);
    }
    table
}

fn mix64(mut x: u64) -> u64 {
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

fn hash_window(slice: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut i = 0;
    while i + 8 <= slice.len() {
        let v = u64::from_le_bytes([
            slice[i],
            slice[i + 1],
            slice[i + 2],
            slice[i + 3],
            slice[i + 4],
            slice[i + 5],
            slice[i + 6],
            slice[i + 7],
        ]);
        h = (h ^ v).wrapping_mul(0x1000_0000_01b3);
        i += 8;
    }
    for &b in &slice[i..] {
        h = (h ^ u64::from(b)).wrapping_mul(0x1000_0000_01b3);
    }
    mix64(h)
}

/// Compute an 8-feature shift-invariant MinHash sketch of `data`.
///
/// Uses content-defined Gear-hash anchors (~every 256 bytes) so insertions,
/// deletions, and offset shifts preserve the vast majority of features.
/// Returns `None` for tiny files (< 4 KiB).
pub fn compute_sketch(data: &[u8]) -> Option<[u64; SKETCH_LEN]> {
    if data.len() < 4096 {
        return None;
    }

    let gear = make_gear_table();
    let mut mins = [u64::MAX; SKETCH_LEN];
    let mut found_any = false;

    // For files <= 32 MiB scan the entire file; for larger files scan 32 evenly-spaced
    // 1 MiB stripes across 0%..100% so even 500 MB+ files finish in milliseconds.
    let mut scan_region = |region: &[u8]| {
        if region.len() < WINDOW_LEN {
            return;
        }
        let mut fp: u64 = 0;
        let limit = region.len() - WINDOW_LEN;
        for i in 0..limit {
            fp = (fp << 1).wrapping_add(gear[region[i] as usize]);
            if (fp & ANCHOR_MASK) == 0 {
                let h = hash_window(&region[i..i + WINDOW_LEN]);
                let bucket = (h & 7) as usize;
                let feature = mix64(h ^ (bucket as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15));
                if feature < mins[bucket] {
                    mins[bucket] = feature;
                    found_any = true;
                }
            }
        }
    };

    const MAX_FULL_SCAN: usize = 32 * 1024 * 1024;
    if data.len() <= MAX_FULL_SCAN {
        scan_region(data);
    } else {
        let stripes = 32usize;
        let stripe_len = 1024 * 1024;
        let step = (data.len() - stripe_len) / (stripes - 1);
        for s in 0..stripes {
            let start = s * step;
            scan_region(&data[start..start + stripe_len]);
        }
    }

    if found_any {
        Some(mins)
    } else {
        None
    }
}

/// Inverted index mapping `(bucket, feature_hash)` -> list of candidate `file_hash`es.
#[derive(Debug, Default)]
pub struct SketchIndex {
    buckets: [HashMap<u64, Vec<String>>; SKETCH_LEN],
}

impl SketchIndex {
    pub fn insert(&mut self, file_hash: &str, sketch: &[u64; SKETCH_LEN]) {
        for (b, &feat) in sketch.iter().enumerate() {
            if feat == u64::MAX {
                continue;
            }
            let entry = self.buckets[b].entry(feat).or_default();
            if !entry.iter().any(|h| h == file_hash) {
                entry.push(file_hash.to_string());
            }
        }
    }

    /// Return the top `max_results` candidate `file_hash`es sharing at least `min_matches`
    /// sketch features with `sketch`, sorted by descending overlap count.
    pub fn query(
        &self,
        sketch: &[u64; SKETCH_LEN],
        min_matches: usize,
        max_results: usize,
    ) -> Vec<(String, usize)> {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for (b, &feat) in sketch.iter().enumerate() {
            if feat == u64::MAX {
                continue;
            }
            if let Some(hashes) = self.buckets[b].get(&feat) {
                for h in hashes {
                    *counts.entry(h.as_str()).or_insert(0) += 1;
                }
            }
        }
        let mut matches: Vec<(String, usize)> = counts
            .into_iter()
            .filter(|&(_, c)| c >= min_matches)
            .map(|(h, c)| (h.to_string(), c))
            .collect();
        matches.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        matches.truncate(max_results);
        matches
    }
}

/// Stratified multi-stripe compression probe (up to 16 evenly spaced 64 KiB stripes
/// across 0%..100% of the file = up to 1 MiB total).
///
/// Compares `raw` vs `zstd-1` vs `zstd-6` on the exact same stratified slice so
/// mixed files (e.g., uncompressed header + compressed body) cannot fool it.
pub fn probe_compression(data: &[u8]) -> CompressionProbe {
    if data.len() < 128 {
        return CompressionProbe {
            zstd_level: None,
            estimated_ratio: 1.0,
        };
    }

    const STRIPE_COUNT: usize = 16;
    const STRIPE_SIZE: usize = 64 * 1024;
    const MAX_SAMPLE: usize = STRIPE_COUNT * STRIPE_SIZE;

    let sample: Vec<u8> = if data.len() <= MAX_SAMPLE {
        data.to_vec()
    } else {
        let mut buf = Vec::with_capacity(MAX_SAMPLE);
        let step = (data.len() - STRIPE_SIZE) / (STRIPE_COUNT - 1);
        for s in 0..STRIPE_COUNT {
            let start = s * step;
            buf.extend_from_slice(&data[start..start + STRIPE_SIZE]);
        }
        buf
    };

    let raw_len = sample.len() as f64;
    let l1_len = match zstd::bulk::compress(&sample, 1) {
        Ok(c) => c.len(),
        Err(_) => {
            return CompressionProbe {
                zstd_level: Some(3),
                estimated_ratio: 1.0,
            };
        }
    };

    let ratio_l1 = l1_len as f64 / raw_len;
    if ratio_l1 >= 0.97 {
        // Incompressible (< 3% savings even at fast level 1).
        return CompressionProbe {
            zstd_level: None,
            estimated_ratio: ratio_l1,
        };
    }

    // Compare against zstd level 6 on the exact same stratified slice.
    if let Ok(c6) = zstd::bulk::compress(&sample, 6) {
        let ratio_l6 = c6.len() as f64 / raw_len;
        if ratio_l1 - ratio_l6 >= 0.03 {
            return CompressionProbe {
                zstd_level: Some(6),
                estimated_ratio: ratio_l6,
            };
        }
    }

    CompressionProbe {
        zstd_level: Some(3),
        estimated_ratio: ratio_l1,
    }
}
