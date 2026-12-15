use super::{delta::decode_zstd_patch, store::LocalCasStore};
use std::io::Write;

#[test]
fn object_decompression_is_bounded_before_accepting_a_valid_hash() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCasStore::open(dir.path()).unwrap();
    let raw = vec![0; 1024 * 1024];
    let object = store.put_object(&raw, Some(3)).unwrap();
    assert!(store.get_object_limited(&object.hash, 100).is_err());
    assert_eq!(
        store
            .get_object_limited(&object.hash, raw.len() as u64)
            .unwrap(),
        raw
    );
    store.verify_object(&object.hash).unwrap();
    let object = store.put_object(b"raw", None).unwrap();
    assert!(store.get_object_limited(&object.hash, 2).is_err());
}

#[test]
fn delta_bounds_support_legacy_frames_without_a_pledged_output_size() {
    let base = vec![3; 32768];
    let mut target = base.clone();
    target[8000..8100].fill(5);
    let mut encoder = zstd::stream::write::Encoder::with_dictionary(Vec::new(), 3, &base).unwrap();
    encoder.long_distance_matching(true).unwrap();
    encoder.window_log(30).unwrap();
    encoder.write_all(&target).unwrap();
    let delta = encoder.finish().unwrap();
    assert_eq!(
        decode_zstd_patch(&base, &delta, target.len() as u64).unwrap(),
        target
    );
    assert!(decode_zstd_patch(&base, &delta, 100).is_err());
    assert!(decode_zstd_patch(&base, &delta[..delta.len() - 1], target.len() as u64).is_err());
}
