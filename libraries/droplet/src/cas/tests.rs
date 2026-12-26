use std::fs;
use std::io::Write;
use std::path::Path;

use droplet_types::{DeltaAlgo, FileRecipe, FileRecipeRecord};
use tempfile::TempDir;

use crate::cas::{
    cas_stats, checkout_or_patch, fsck, gc, ingest_snapshot, normalize_rel_path, probe_compression,
    rebuild_refs_from_trees, IngestConfig, LocalCasStore,
};

#[test]
fn patch_preserves_user_files_and_modified_obsolete_files() {
    let temp = TempDir::new().unwrap();
    let store = LocalCasStore::open(temp.path().join("store")).unwrap();
    let source = temp.path().join("source");
    let install = temp.path().join("install");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("game.bin"), b"version one").unwrap();
    fs::write(source.join("obsolete.bin"), b"managed obsolete file").unwrap();
    fs::write(source.join("settings.ini"), b"default settings").unwrap();
    let config = IngestConfig::default();
    let (first, _) = ingest_snapshot(&store, &source, &config, None, &[], |_, _, _| {}).unwrap();
    fs::create_dir(&install).unwrap();
    fs::write(
        install.join("existing-save.sav"),
        b"existing player progress",
    )
    .unwrap();
    fs::create_dir(install.join("screenshots")).unwrap();
    checkout_or_patch(&store, &first, &install, |_, _, _| {}).unwrap();
    assert!(install.join("existing-save.sav").is_file());
    assert!(install.join("screenshots").is_dir());

    fs::write(install.join("new-save.sav"), b"new player progress").unwrap();
    fs::write(install.join("settings.ini"), b"player settings").unwrap();
    fs::remove_file(source.join("obsolete.bin")).unwrap();
    fs::remove_file(source.join("settings.ini")).unwrap();
    fs::write(source.join("game.bin"), b"version two").unwrap();
    let (second, _) = ingest_snapshot(&store, &source, &config, None, &[], |_, _, _| {}).unwrap();
    let report = checkout_or_patch(&store, &second, &install, |_, _, _| {}).unwrap();
    assert_eq!(report.files_removed, 1);
    assert!(!install.join("obsolete.bin").exists());
    assert_eq!(
        fs::read(install.join("settings.ini")).unwrap(),
        b"player settings"
    );
    assert_eq!(
        fs::read(install.join("new-save.sav")).unwrap(),
        b"new player progress"
    );
    assert_eq!(
        fs::read(install.join("existing-save.sav")).unwrap(),
        b"existing player progress"
    );
    assert!(install.join("screenshots").is_dir());

    checkout_or_patch(&store, &first, &install, |_, _, _| {}).unwrap();
    assert!(install.join("existing-save.sav").is_file());
    assert!(install.join("new-save.sav").is_file());
}

#[cfg(unix)]
#[test]
fn checkout_refuses_a_directory_symlink_without_modifying_external_data() {
    let temp = TempDir::new().unwrap();
    let store = LocalCasStore::open(temp.path().join("store")).unwrap();
    let source = temp.path().join("source");
    let install = temp.path().join("install");
    let outside = temp.path().join("outside");
    fs::create_dir_all(source.join("nested")).unwrap();
    fs::create_dir(&install).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(source.join("nested/config.ini"), b"new default").unwrap();
    fs::write(outside.join("config.ini"), b"external player data").unwrap();
    std::os::unix::fs::symlink(&outside, install.join("nested")).unwrap();
    let (tree, _) = ingest_snapshot(
        &store,
        &source,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    assert!(checkout_or_patch(&store, &tree, &install, |_, _, _| {}).is_err());
    assert_eq!(
        fs::read(outside.join("config.ini")).unwrap(),
        b"external player data"
    );
    assert!(!install.join(".drop-cas-tree.json").exists());
}

#[test]
fn zip_refuses_duplicate_normalized_paths_before_publishing() {
    let temp = TempDir::new().unwrap();
    let archive = temp.path().join("duplicate.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
    for name in ["game.bin", "./game.bin"] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"fixture").unwrap();
    }
    zip.finish().unwrap();
    let store = LocalCasStore::open(temp.path().join("store")).unwrap();
    assert!(ingest_snapshot(
        &store,
        &archive,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {}
    )
    .is_err());
    assert!(store.load_refs().unwrap().snapshots.is_empty());
}

/// Deterministic pseudo-random byte generator (incompressible high-entropy data).
fn prng_bytes(seed: u64, len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    let mut x = seed | 1;
    while out.len() < len {
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        let v = x.wrapping_mul(0x2545_f491_4f6c_dd1d).to_le_bytes();
        let take = (len - out.len()).min(8);
        out.extend_from_slice(&v[..take]);
    }
    out
}

/// Deterministic semi-structured binary (simulates compiled DLL where small pointer
/// tweaks scattered throughout defeat CDC but `zstd-patch` crushes it).
fn make_simulated_binary(seed: u64, len: usize, patch_delta: u8) -> Vec<u8> {
    let mut data = prng_bytes(seed, len);
    if patch_delta != 0 {
        let mut i = 100;
        while i + 4 < data.len() {
            data[i] = data[i].wrapping_add(patch_delta);
            i += 512;
        }
    }
    data
}

/// Deterministic container (simulates a Wwise `.pck` or Unreal `.pak` where inserting
/// new content at the start shifts offsets, which FastCDC deduplicates cleanly).
fn make_simulated_pck(prefix_len: usize, seed: u64, body_len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix_len + body_len);
    if prefix_len > 0 {
        out.extend_from_slice(&prng_bytes(seed.wrapping_add(999), prefix_len));
    }
    out.extend_from_slice(&prng_bytes(seed, body_len));
    out
}

fn assert_dirs_identical(expected: &Path, actual: &Path) {
    let mut exp_files = Vec::new();
    for e in walkdir::WalkDir::new(expected) {
        let e = e.unwrap();
        if e.file_type().is_file() {
            let rel = e.path().strip_prefix(expected).unwrap().to_path_buf();
            exp_files.push(rel);
        }
    }
    exp_files.sort();

    let mut act_files = Vec::new();
    for e in walkdir::WalkDir::new(actual) {
        let e = e.unwrap();
        if e.file_type().is_file() {
            let rel = e.path().strip_prefix(actual).unwrap().to_path_buf();
            if rel.to_string_lossy().starts_with(".drop-cas-") {
                continue;
            }
            act_files.push(rel);
        }
    }
    act_files.sort();

    assert_eq!(exp_files, act_files, "file list mismatch");
    for rel in exp_files {
        let a = fs::read(expected.join(&rel)).unwrap();
        let b = fs::read(actual.join(&rel)).unwrap();
        assert_eq!(a, b, "byte mismatch for {}", rel.display());
    }
}

#[test]
fn test_normalize_rel_path_rejects_traversal() {
    assert_eq!(
        normalize_rel_path("a\\b\\c.dll").unwrap(),
        "a/b/c.dll".to_string()
    );
    assert_eq!(
        normalize_rel_path("./foo//bar.txt").unwrap(),
        "foo/bar.txt".to_string()
    );
    assert!(normalize_rel_path("../evil.txt").is_err());
    assert!(normalize_rel_path("a/../../evil.txt").is_err());
    assert!(normalize_rel_path("").is_err());
}

#[test]
fn test_stratified_compression_probe_handles_mixed_files() {
    // Pure random data -> incompressible (zstd_level = None)
    let random = prng_bytes(42, 1_500_000);
    let p_rand = probe_compression(&random);
    assert!(
        p_rand.zstd_level.is_none(),
        "random data should probe as incompressible, got {p_rand:?}"
    );

    // Highly compressible text/JSON -> compressible (Some(level))
    let text =
        b"{\"asset_id\": 12345, \"name\": \"character_mesh\", \"lod\": [0, 1, 2]}\n".repeat(20_000);
    let p_text = probe_compression(&text);
    assert!(
        p_text.zstd_level.is_some(),
        "JSON data should probe as compressible, got {p_text:?}"
    );

    // Mixed file: 64 KiB compressible header + 1.5 MiB incompressible body
    let mut mixed = vec![b'A'; 64 * 1024];
    mixed.extend_from_slice(&prng_bytes(99, 1_500_000));
    let p_mixed = probe_compression(&mixed);
    assert!(
        p_mixed.estimated_ratio > 0.85,
        "stratified probe should not be fooled by compressible header, got {p_mixed:?}"
    );
}

#[test]
fn test_adaptive_recipes_cross_patching_and_recovery() {
    let tmp = TempDir::new().unwrap();
    let cas_dir = tmp.path().join("cas");
    let store = LocalCasStore::open(&cas_dir).unwrap();

    let v1_dir = tmp.path().join("v1");
    fs::create_dir_all(v1_dir.join("data")).unwrap();
    fs::write(v1_dir.join("small.txt"), b"version=1.0.0\n").unwrap();
    fs::write(v1_dir.join("data/unchanged.blk"), prng_bytes(11, 200_000)).unwrap();
    fs::write(
        v1_dir.join("data/sound.pck"),
        make_simulated_pck(0, 22, 600_000),
    )
    .unwrap();
    fs::write(
        v1_dir.join("GameAssembly.dll"),
        make_simulated_binary(33, 512_000, 0),
    )
    .unwrap();
    fs::write(v1_dir.join("obsolete.txt"), b"only in v1").unwrap();

    let v2_dir = tmp.path().join("v2");
    fs::create_dir_all(v2_dir.join("data")).unwrap();
    fs::write(v2_dir.join("small.txt"), b"version=2.0.0\n").unwrap();
    fs::write(v2_dir.join("data/renamed.blk"), prng_bytes(11, 200_000)).unwrap();
    fs::write(
        v2_dir.join("data/sound.pck"),
        make_simulated_pck(32_000, 22, 600_000),
    )
    .unwrap();
    fs::write(
        v2_dir.join("GameAssembly.dll"),
        make_simulated_binary(33, 512_000, 1),
    )
    .unwrap();

    let cfg = IngestConfig::default();
    let (t1, s1) = ingest_snapshot(
        &store,
        &v1_dir,
        &cfg,
        Some("main"),
        &["v1.0".to_string()],
        |_, _, _| {},
    )
    .unwrap();
    assert_eq!(s1.total_files, 5);

    let (t2, s2) = ingest_snapshot(
        &store,
        &v2_dir,
        &cfg,
        Some("main"),
        &["v2.0".to_string()],
        |_, _, _| {},
    )
    .unwrap();

    assert_eq!(
        s2.exact_reused_files, 1,
        "renamed.blk should be exact-reused"
    );
    assert!(
        s2.chunked_reused_raw_bytes > 400_000,
        "sound.pck should reuse most chunks via FastCDC, got {}",
        s2.chunked_reused_raw_bytes
    );

    let dll_entry = t2
        .files
        .iter()
        .find(|f| f.path == "GameAssembly.dll")
        .unwrap();
    let dll_rec = store.get_recipe(&dll_entry.file_hash).unwrap();
    match &dll_rec.recipe {
        FileRecipe::Delta {
            algo,
            chain_depth,
            delta_stored_size,
            ..
        } => {
            assert_eq!(*algo, DeltaAlgo::ZstdPatch);
            assert_eq!(*chain_depth, 1);
            assert!(*delta_stored_size < 250_000);
        }
        other => panic!("expected Delta recipe for GameAssembly.dll, got {other:?}"),
    }

    // Checkout v1 -> Patch v1 to v2 -> Downgrade v2 back to v1!
    let install_dir = tmp.path().join("installed");
    checkout_or_patch(&store, &t1, &install_dir, |_, _, _| {}).unwrap();
    assert_dirs_identical(&v1_dir, &install_dir);

    let patch_v1_to_v2 = checkout_or_patch(&store, &t2, &install_dir, |_, _, _| {}).unwrap();
    assert_dirs_identical(&v2_dir, &install_dir);
    assert_eq!(patch_v1_to_v2.files_moved_or_copied_locally, 1);
    assert_eq!(
        patch_v1_to_v2.files_removed, 2,
        "obsolete.txt and old data/unchanged.blk path should be removed"
    );
    assert!(patch_v1_to_v2.reused_local_bytes > 1_000_000);

    checkout_or_patch(&store, &t1, &install_dir, |_, _, _| {}).unwrap();
    assert_dirs_identical(&v1_dir, &install_dir);

    // Deep fsck verifies all trees, recipes, objects, AND reconstructs every Delta end-to-end!
    let report = fsck(&store, true).unwrap();
    assert!(report.is_ok(), "deep fsck errors: {:?}", report.errors);
    assert_eq!(report.deltas_reconstructed, 1);

    // Prove stable tree_hash: upgrading/repacking a recipe does NOT change t2's tree_hash!
    let full_dll_bytes = fs::read(v2_dir.join("GameAssembly.dll")).unwrap();
    let whole_obj = store.put_object(&full_dll_bytes, Some(3)).unwrap();
    store
        .put_recipe(&FileRecipeRecord {
            file_hash: dll_entry.file_hash.clone(),
            size: dll_entry.size,
            recipe: FileRecipe::Whole {
                object: whole_obj.hash,
                stored_size: whole_obj.stored_size,
                compressed: whole_obj.compressed,
            },
            sketch: dll_rec.sketch,
        })
        .unwrap();
    assert_eq!(
        store.resolve_ref("v2.0").unwrap(),
        s2.tree_hash,
        "tree_hash must remain unchanged after repacking a file recipe"
    );
    // Restore delta recipe to test GC protection below.
    store.put_recipe(&dll_rec).unwrap();

    // DB-independent recovery: delete refs.json and rebuild from trees!
    fs::remove_file(store.refs_path()).unwrap();
    let rebuilt = rebuild_refs_from_trees(&store).unwrap();
    assert_eq!(rebuilt.snapshots.len(), 2);

    // Safe GC protects delta bases even when v1 is removed from refs.json!
    let mut refs = store.load_refs().unwrap();
    refs.snapshots.remove(&s1.tree_hash);
    refs.tags.remove("v1.0");
    store.save_refs(&refs).unwrap();

    let gc_report = gc(&store).unwrap();
    assert!(gc_report.removed_objects >= 1);

    let fresh_v2 = tmp.path().join("fresh_v2");
    checkout_or_patch(&store, &t2, &fresh_v2, |_, _, _| {}).unwrap();
    assert_dirs_identical(&v2_dir, &fresh_v2);

    let stats = cas_stats(&store).unwrap();
    assert_eq!(stats.snapshot_count, 1);
}

#[test]
fn test_renamed_and_modified_binary_uses_sketch_delta() {
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let cfg = IngestConfig::default();

    // v1 has engine_v1.dll; v2 renames it to bin/engine_v2_renamed.dll AND modifies scattered bytes!
    let v1_dir = tmp.path().join("v1");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::write(
        v1_dir.join("engine_v1.dll"),
        make_simulated_binary(123, 512_000, 0),
    )
    .unwrap();

    let v2_dir = tmp.path().join("v2");
    fs::create_dir_all(v2_dir.join("bin")).unwrap();
    // Insert a 1024-byte header shift + scattered relocation tweaks so it is both renamed & shifted!
    let mut shifted = prng_bytes(888, 1024);
    shifted.extend_from_slice(&make_simulated_binary(123, 512_000, 1));
    fs::write(v2_dir.join("bin/engine_v2_renamed.dll"), &shifted).unwrap();

    let (t1, _) =
        ingest_snapshot(&store, &v1_dir, &cfg, None, &["v1".into()], |_, _, _| {}).unwrap();
    let (t2, s2) =
        ingest_snapshot(&store, &v2_dir, &cfg, None, &["v2".into()], |_, _, _| {}).unwrap();

    assert_eq!(
        s2.delta_renamed_matches, 1,
        "MinHash sketch should match renamed+modified binary to v1's engine_v1.dll"
    );

    // Patch installed v1 -> v2 and verify local base file was reused across the rename!
    let install_dir = tmp.path().join("install");
    checkout_or_patch(&store, &t1, &install_dir, |_, _, _| {}).unwrap();
    let pstats = checkout_or_patch(&store, &t2, &install_dir, |_, _, _| {}).unwrap();
    assert_dirs_identical(&v2_dir, &install_dir);
    assert!(
        pstats.reused_local_bytes >= 512_000,
        "client should reuse renamed local base file, got {}",
        pstats.reused_local_bytes
    );
    assert!(
        pstats.transferred_stored_bytes < 250_000,
        "transfer should only be the delta, got {}",
        pstats.transferred_stored_bytes
    );
}

#[test]
fn test_zip_ingest_and_corruption_detection() {
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();

    let zip_path = tmp.path().join("game_v1.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("bin/game.exe", opts).unwrap();
        zw.write_all(&prng_bytes(77, 150_000)).unwrap();
        zw.start_file("readme.txt", opts).unwrap();
        zw.write_all(b"hello from zip").unwrap();
        zw.finish().unwrap();
    }

    let (tree, stats) = ingest_snapshot(
        &store,
        &zip_path,
        &IngestConfig::default(),
        Some("beta"),
        &["zip-v1".to_string()],
        |_, _, _| {},
    )
    .unwrap();
    assert_eq!(stats.total_files, 2);

    assert_eq!(store.resolve_ref("zip-v1").unwrap(), stats.tree_hash);
    assert_eq!(store.resolve_ref("beta").unwrap(), stats.tree_hash);
    assert_eq!(
        store.resolve_ref(&stats.tree_hash[..8]).unwrap(),
        stats.tree_hash
    );

    let first_rec = store.get_recipe(&tree.files[0].file_hash).unwrap();
    let target_obj = match &first_rec.recipe {
        FileRecipe::Whole { object, .. } => object.clone(),
        FileRecipe::Chunked { chunks } => chunks[0].object.clone(),
        FileRecipe::Delta { delta_object, .. } => delta_object.clone(),
    };
    let obj_path = store.object_path(&target_obj).unwrap();
    let mut bytes = fs::read(&obj_path).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0xFF;
    fs::write(&obj_path, &bytes).unwrap();

    let bad_report = fsck(&store, false).unwrap();
    assert!(
        !bad_report.is_ok(),
        "fsck must detect bit-flipped CAS object"
    );

    let out_dir = tmp.path().join("checkout_corrupt");
    assert!(
        checkout_or_patch(&store, &tree, &out_dir, |_, _, _| {}).is_err(),
        "checkout must refuse corrupted CAS object"
    );
}

#[test]
fn test_bounded_delta_chain_depth() {
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let cfg = IngestConfig {
        max_delta_depth: 2,
        ..Default::default()
    };

    let mut prev_hashes = Vec::new();
    for step in 0u8..4 {
        let dir = tmp.path().join(format!("v{step}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("GameAssembly.dll"),
            make_simulated_binary(55, 400_000, step),
        )
        .unwrap();
        let (t, _) = ingest_snapshot(&store, &dir, &cfg, None, &[], |_, _, _| {}).unwrap();
        let fhash = t.files[0].file_hash.clone();
        let rec = store.get_recipe(&fhash).unwrap();
        match &rec.recipe {
            FileRecipe::Delta {
                chain_depth,
                base_file_hash,
                ..
            } => {
                assert!(
                    *chain_depth <= cfg.max_delta_depth,
                    "chain depth {chain_depth} exceeded max {}",
                    cfg.max_delta_depth
                );
                // On step 3, step 2 is already at max_delta_depth=2, so step 3 must never
                // chain onto step 2 (it either re-anchors to a shallower base or writes a keyframe).
                if step == 3 {
                    assert_ne!(
                        base_file_hash, &prev_hashes[2],
                        "step 3 must not chain onto step 2 which is already at max_delta_depth"
                    );
                }
            }
            FileRecipe::Chunked { .. } | FileRecipe::Whole { .. } => {}
        }
        prev_hashes.push(fhash);
    }
    assert_eq!(prev_hashes.len(), 4);
}

#[test]
fn test_tree_hash_is_deterministic_across_dir_zip_and_time() {
    let tmp = TempDir::new().unwrap();
    let cfg = IngestConfig::default();

    let dir = tmp.path().join("game_dir");
    fs::create_dir_all(dir.join("sub")).unwrap();
    let bin_bytes = prng_bytes(321, 120_000);
    let txt_bytes = b"deterministic snapshot test\n";
    fs::write(dir.join("sub/data.pak"), &bin_bytes).unwrap();
    fs::write(dir.join("readme.txt"), txt_bytes).unwrap();

    // Server A ingests from directory
    let store_a = LocalCasStore::open(tmp.path().join("cas_a")).unwrap();
    let (_, stats_a) = ingest_snapshot(
        &store_a,
        &dir,
        &cfg,
        Some("main"),
        &["v1".into()],
        |_, _, _| {},
    )
    .unwrap();

    // Wait briefly so timestamps differ, then pack the exact same files into a .zip
    std::thread::sleep(std::time::Duration::from_millis(10));
    let zip_path = tmp.path().join("game.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default().unix_permissions(0o644);
        // Deliberately write in reverse order to also test canonical sorting!
        zw.start_file("sub/data.pak", opts).unwrap();
        zw.write_all(&bin_bytes).unwrap();
        zw.start_file("readme.txt", opts).unwrap();
        zw.write_all(txt_bytes).unwrap();
        zw.finish().unwrap();
    }

    // Server B ingests from .zip into a completely separate CAS store
    let store_b = LocalCasStore::open(tmp.path().join("cas_b")).unwrap();
    let (_, stats_b) = ingest_snapshot(&store_b, &zip_path, &cfg, None, &[], |_, _, _| {}).unwrap();

    assert_eq!(
        stats_a.tree_hash, stats_b.tree_hash,
        "independent servers ingesting identical files from dir vs zip must produce the exact same tree_hash"
    );
}

#[test]
fn test_preflight_disk_check_and_gc_temp_cleanup() {
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let src = tmp.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("a.bin"), prng_bytes(7, 100_000)).unwrap();

    // Impossible headroom requirement must fail fast before writing anything!
    let impossible_cfg = IngestConfig {
        check_disk_space: true,
        min_free_headroom_bytes: u64::MAX / 2,
        ..Default::default()
    };
    let err = ingest_snapshot(&store, &src, &impossible_cfg, None, &[], |_, _, _| {});
    assert!(
        err.is_err(),
        "preflight disk check must reject impossible space requirement"
    );
    assert!(
        store.list_object_hashes().unwrap().is_empty(),
        "failed preflight must not write any objects"
    );

    // Normal ingest succeeds
    ingest_snapshot(
        &store,
        &src,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();

    // Simulate a leftover `.tmp` file from a crashed ingest and verify `gc` sweeps it!
    let leftover = store.root().join("objects/.tmp_crashed_write");
    fs::write(&leftover, b"half-written chunk").unwrap();
    assert!(leftover.is_file());
    let gc_report = gc(&store).unwrap();
    assert!(!leftover.exists(), "gc must sweep leftover .tmp files");
    assert!(gc_report.reclaimed_bytes >= 18);
}

#[test]
fn test_repack_flattens_chains_and_retroactively_deltas_whole_files() {
    use crate::cas::{repack, RepackConfig};

    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();

    // 1. Ingest two similar versions with delta DISABLED so both are stored as `Whole`.
    let no_delta_cfg = IngestConfig {
        max_delta_depth: 0,
        whole_threshold_bytes: 1024 * 1024,
        ..Default::default()
    };
    let v1_dir = tmp.path().join("v1");
    let v2_dir = tmp.path().join("v2");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::create_dir_all(&v2_dir).unwrap();
    let v1_bytes = make_simulated_binary(91, 400_000, 0);
    let v2_bytes = make_simulated_binary(91, 400_000, 1);
    fs::write(v1_dir.join("GameAssembly.dll"), &v1_bytes).unwrap();
    fs::write(v2_dir.join("GameAssembly.dll"), &v2_bytes).unwrap();

    let (t1, _) = ingest_snapshot(&store, &v1_dir, &no_delta_cfg, None, &[], |_, _, _| {}).unwrap();
    let (t2, _) = ingest_snapshot(&store, &v2_dir, &no_delta_cfg, None, &[], |_, _, _| {}).unwrap();
    let stats_before = cas_stats(&store).unwrap();
    assert_eq!(stats_before.whole_recipes, 2);
    assert_eq!(stats_before.delta_recipes, 0);

    // Dry-run must report savings without mutating anything.
    let dry = repack(
        &store,
        &RepackConfig {
            dry_run: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(dry.dry_run);
    assert_eq!(dry.recipes_redeltaed, 1);
    assert!(dry.estimated_bytes_saved > 100_000);
    assert_eq!(cas_stats(&store).unwrap().delta_recipes, 0);

    // Real repack converts the second Whole into a verified Delta and GC reclaims the old object.
    let rep = repack(&store, &RepackConfig::default()).unwrap();
    assert_eq!(rep.recipes_redeltaed, 1);
    assert!(rep.gc_reclaimed_bytes > 100_000);
    let stats_after = cas_stats(&store).unwrap();
    assert_eq!(stats_after.delta_recipes, 1);
    assert!(
        stats_after.total_stored_object_bytes < stats_before.total_stored_object_bytes,
        "repack must reduce total stored bytes"
    );

    // Deep fsck + checkout of both snapshots must succeed identically (tree_hashes unchanged!).
    assert!(fsck(&store, true).unwrap().is_ok());
    let out1 = tmp.path().join("out1");
    let out2 = tmp.path().join("out2");
    checkout_or_patch(&store, &t1, &out1, |_, _, _| {}).unwrap();
    checkout_or_patch(&store, &t2, &out2, |_, _, _| {}).unwrap();
    assert_eq!(fs::read(out1.join("GameAssembly.dll")).unwrap(), v1_bytes);
    assert_eq!(fs::read(out2.join("GameAssembly.dll")).unwrap(), v2_bytes);

    // 2. Build a deeper delta chain (depth 3) and verify repack(max_delta_depth=1) flattens it.
    let deep_cfg = IngestConfig {
        max_delta_depth: 6,
        ..Default::default()
    };
    let mut last_tree = t2;
    let mut last_bytes = v2_bytes;
    for step in 2u8..5 {
        let dir = tmp.path().join(format!("v{}", step + 1));
        fs::create_dir_all(&dir).unwrap();
        last_bytes = make_simulated_binary(91, 400_000, step);
        fs::write(dir.join("GameAssembly.dll"), &last_bytes).unwrap();
        let (t, _) = ingest_snapshot(&store, &dir, &deep_cfg, None, &[], |_, _, _| {}).unwrap();
        last_tree = t;
    }

    let flatten_rep = repack(
        &store,
        &RepackConfig {
            max_delta_depth: 1,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(flatten_rep.chains_flattened >= 1);
    assert!(fsck(&store, true).unwrap().is_ok());
    let out_last = tmp.path().join("out_last");
    checkout_or_patch(&store, &last_tree, &out_last, |_, _, _| {}).unwrap();
    assert_eq!(
        fs::read(out_last.join("GameAssembly.dll")).unwrap(),
        last_bytes
    );
}

#[cfg(target_os = "linux")]
#[test]
fn test_tar_gz_matches_directory_tree_hash() {
    let tmp = TempDir::new().unwrap();
    let src_dir = tmp.path().join("game_src");
    fs::create_dir_all(src_dir.join("sub")).unwrap();
    fs::write(src_dir.join("readme.txt"), b"hello drop cas archive\n").unwrap();
    fs::write(src_dir.join("sub/data.bin"), prng_bytes(42, 128_000)).unwrap();

    let tar_path = tmp.path().join("game.tar.gz");
    let status = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&tar_path)
        .arg("-C")
        .arg(&src_dir)
        .arg(".")
        .status()
        .expect("tar command must be available on Linux");
    assert!(status.success(), "tar -czf failed");

    let store_dir = LocalCasStore::open(tmp.path().join("cas_dir")).unwrap();
    let store_tar = LocalCasStore::open(tmp.path().join("cas_tar")).unwrap();

    let (_, stats_dir) = ingest_snapshot(
        &store_dir,
        &src_dir,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    let (tree_tar, stats_tar) = ingest_snapshot(
        &store_tar,
        &tar_path,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();

    assert_eq!(stats_tar.total_files, 2);
    assert_eq!(
        stats_dir.tree_hash, stats_tar.tree_hash,
        "Rust .tar.gz ingest must produce the exact same deterministic tree_hash as raw directory ingest"
    );
    assert!(fsck(&store_tar, true).unwrap().is_ok());

    let out = tmp.path().join("out");
    checkout_or_patch(&store_tar, &tree_tar, &out, |_, _, _| {}).unwrap();
    assert_eq!(
        fs::read(out.join("sub/data.bin")).unwrap(),
        fs::read(src_dir.join("sub/data.bin")).unwrap()
    );
}

#[test]
fn test_split_zip_matches_single_archive_and_rejects_missing_volume() {
    use crate::cas::ingest_snapshot_with_volumes;
    let tmp = TempDir::new().unwrap();
    let archive = tmp.path().join("game.zip");
    let data = prng_bytes(1234, 100_000);
    let mut writer = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
    writer
        .start_file("game.bin", zip::write::SimpleFileOptions::default())
        .unwrap();
    writer.write_all(&data).unwrap();
    writer.finish().unwrap();
    let bytes = fs::read(&archive).unwrap();
    let paths: Vec<_> = bytes
        .chunks(32_000)
        .enumerate()
        .map(|(index, part)| {
            let path = tmp.path().join(format!("game.zip.{:03}", index + 1));
            fs::write(&path, part).unwrap();
            path
        })
        .collect();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let (_, single) = ingest_snapshot(
        &store,
        &archive,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    let (_, split) = ingest_snapshot_with_volumes(
        &store,
        &paths[0],
        &paths[1..],
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    assert_eq!(single.tree_hash, split.tree_hash);
    let broken = LocalCasStore::open(tmp.path().join("broken")).unwrap();
    assert!(ingest_snapshot_with_volumes(
        &broken,
        &paths[0],
        &paths[2..],
        &IngestConfig::default(),
        Some("must-not-publish"),
        &[],
        |_, _, _| {}
    )
    .is_err());
    assert!(broken.resolve_ref("must-not-publish").is_err());
}

#[cfg(target_os = "linux")]
fn rar_fixture_parts(directory: &Path) -> Vec<std::path::PathBuf> {
    let sources = [
        include_str!("fixtures/test_read_format_rar5_multiarchive_solid.part01.rar.uu"),
        include_str!("fixtures/test_read_format_rar5_multiarchive_solid.part02.rar.uu"),
        include_str!("fixtures/test_read_format_rar5_multiarchive_solid.part03.rar.uu"),
        include_str!("fixtures/test_read_format_rar5_multiarchive_solid.part04.rar.uu"),
    ];
    sources
        .iter()
        .enumerate()
        .map(|(index, source)| {
            let mut bytes = Vec::new();
            for line in source
                .lines()
                .skip_while(|line| !line.starts_with("begin "))
                .skip(1)
                .take_while(|line| *line != "end")
            {
                let line = line.as_bytes();
                if line.is_empty() {
                    continue;
                }
                let length = ((line[0].wrapping_sub(32)) & 63) as usize;
                let mut decoded = Vec::new();
                for block in line[1..].chunks_exact(4) {
                    let a = [block[0], block[1], block[2], block[3]]
                        .map(|byte| byte.wrapping_sub(32) & 63);
                    decoded.extend_from_slice(&[
                        (a[0] << 2) | (a[1] >> 4),
                        (a[1] << 4) | (a[2] >> 2),
                        (a[2] << 6) | a[3],
                    ]);
                }
                bytes.extend_from_slice(&decoded[..length]);
            }
            let path = directory.join(format!("game.part{}.rar", index + 1));
            fs::write(&path, bytes).unwrap();
            path
        })
        .collect()
}

#[test]
#[cfg(target_os = "linux")]
fn test_solid_rar_volumes_verify_every_file_and_reject_incomplete_sets() {
    use crate::cas::{ingest_snapshot_with_volumes, reconstruct_file_bytes};
    let tmp = TempDir::new().unwrap();
    let paths = rar_fixture_parts(tmp.path());
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let (tree, _) = ingest_snapshot_with_volumes(
        &store,
        &paths[0],
        &paths[1..],
        &IngestConfig::default(),
        Some("complete"),
        &[],
        |_, _, _| {},
    )
    .unwrap();
    let expected = [
        ("cebula.txt", 0x7e5ec49e),
        ("test.bin", 0x7cca70cd),
        ("test1.bin", 0x7e13b2c6),
        ("test2.bin", 0xf166afcb),
        ("test3.bin", 0x9fb123d9),
        ("test4.bin", 0x10c43ed4),
        ("test5.bin", 0xb9d155f2),
        ("test6.bin", 0x36a448ff),
        ("elf-Linux-ARMv7-ls", 0x886f91eb),
    ];
    assert_eq!(tree.files.len(), expected.len());
    for (name, expected_crc) in expected {
        let entry = tree.files.iter().find(|file| file.path == name).unwrap();
        let record = store.get_recipe(&entry.file_hash).unwrap();
        let data =
            reconstruct_file_bytes(&store, &store.build_file_index().unwrap(), &record).unwrap();
        let mut crc: u32 = !0;
        for byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xedb88320u32.wrapping_mul(crc & 1));
            }
        }
        assert_eq!(!crc, expected_crc, "{name}");
    }
    for remaining in [&paths[1..3], &paths[2..], &[][..]] {
        let broken =
            LocalCasStore::open(tmp.path().join(format!("broken-{}", remaining.len()))).unwrap();
        assert!(ingest_snapshot_with_volumes(
            &broken,
            &paths[0],
            remaining,
            &IngestConfig::default(),
            Some("must-not-publish"),
            &[],
            |_, _, _| {}
        )
        .is_err());
        assert!(broken.resolve_ref("must-not-publish").is_err());
    }
}

#[test]
fn encrypted_zip_ingestion_verifies_password_and_integrity_including_split_streams() {
    use crate::cas::ingest_snapshot_with_password;
    use zip::unstable::write::FileOptionsExt;
    let tmp = TempDir::new().unwrap();
    let key = " ZIP fixture \n ü ";
    let payload = prng_bytes(812, 120_000);
    let directory = tmp.path().join("source");
    fs::create_dir(&directory).unwrap();
    fs::write(directory.join("clear.txt"), b"unencrypted entry").unwrap();
    fs::write(directory.join("secret.bin"), &payload).unwrap();
    let reference = LocalCasStore::open(tmp.path().join("reference")).unwrap();
    let (_, expected) = ingest_snapshot(
        &reference,
        &directory,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    for (mode, aes) in [
        ("zipcrypto", None),
        ("aes128", Some(zip::AesMode::Aes128)),
        ("aes256", Some(zip::AesMode::Aes256)),
    ] {
        let source = tmp.path().join(format!("{mode}.zip"));
        let mut writer = zip::ZipWriter::new(fs::File::create(&source).unwrap());
        let plain = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .unix_permissions(0o644);
        writer.start_file("clear.txt", plain).unwrap();
        writer.write_all(b"unencrypted entry").unwrap();
        let encrypted = match aes {
            Some(aes) => plain.with_aes_encryption(aes, key),
            None => plain.with_deprecated_encryption(key.as_bytes()).unwrap(),
        };
        writer.start_file("secret.bin", encrypted).unwrap();
        writer.write_all(&payload).unwrap();
        writer.finish().unwrap();
        for stream in [false, true] {
            let cfg = IngestConfig {
                max_delta_file_size: if stream { 32 } else { 1024 * 1024 },
                ..Default::default()
            };
            let store = LocalCasStore::open(tmp.path().join(format!("{mode}-{stream}"))).unwrap();
            for attempt in [None, Some(b"incorrect fixture key".as_slice())] {
                assert!(ingest_snapshot_with_password(
                    &store,
                    &source,
                    &[],
                    attempt,
                    &cfg,
                    Some("main"),
                    &["test".into()],
                    |_, _, _| {}
                )
                .is_err());
                assert!(store.load_refs().unwrap().snapshots.is_empty());
                assert!(store.resolve_ref("main").is_err());
            }
            // Retry the same archive with a corrected password, without recreating the store.
            let (manifest, tree) = ingest_snapshot_with_password(
                &store,
                &source,
                &[],
                Some(key.as_bytes()),
                &cfg,
                None,
                &[],
                |_, _, _| {},
            )
            .unwrap();
            assert_eq!(tree.tree_hash, expected.tree_hash);
            let dest = tmp.path().join(format!("checkout-{mode}-{stream}"));
            checkout_or_patch(&store, &manifest, &dest, |_, _, _| {}).unwrap();
            assert_dirs_identical(&directory, &dest);
        }
        let mut archive = zip::ZipArchive::new(fs::File::open(&source).unwrap()).unwrap();
        let entry = archive.by_index_raw(1).unwrap();
        let bad_offset = (entry.data_start().unwrap() + entry.compressed_size() - 1) as usize;
        let mut data = fs::read(&source).unwrap();
        data[bad_offset] ^= 1;
        let corrupt = tmp.path().join(format!("corrupt-{mode}.zip"));
        fs::write(&corrupt, data).unwrap();
        for stream in [false, true] {
            let cfg = IngestConfig {
                max_delta_file_size: if stream { 32 } else { 1024 * 1024 },
                ..Default::default()
            };
            let store =
                LocalCasStore::open(tmp.path().join(format!("corrupt-{mode}-{stream}"))).unwrap();
            assert!(ingest_snapshot_with_password(
                &store,
                &corrupt,
                &[],
                Some(key.as_bytes()),
                &cfg,
                None,
                &[],
                |_, _, _| {}
            )
            .is_err());
            assert!(store.load_refs().unwrap().snapshots.is_empty());
        }
        let data = fs::read(&source).unwrap();
        let midpoint = data.len() / 2;
        let first = tmp.path().join(format!("{mode}.zip.001"));
        let second = tmp.path().join(format!("{mode}.zip.002"));
        fs::write(&first, &data[..midpoint]).unwrap();
        fs::write(&second, &data[midpoint..]).unwrap();
        let store = LocalCasStore::open(tmp.path().join(format!("split-{mode}"))).unwrap();
        let (_, tree) = ingest_snapshot_with_password(
            &store,
            &first,
            &[second],
            Some(key.as_bytes()),
            &IngestConfig::default(),
            None,
            &[],
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(tree.tree_hash, expected.tree_hash);
    }
}

fn decode_archive_fixture(source: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    for line in source
        .lines()
        .skip_while(|line| !line.starts_with("begin "))
        .skip(1)
        .take_while(|line| *line != "end")
    {
        let line = line.as_bytes();
        if line.is_empty() {
            continue;
        }
        let length = ((line[0].wrapping_sub(32)) & 63) as usize;
        let mut decoded = Vec::new();
        for block in line[1..].chunks_exact(4) {
            let a = [block[0], block[1], block[2], block[3]].map(|byte| byte.wrapping_sub(32) & 63);
            decoded.extend_from_slice(&[
                (a[0] << 2) | (a[1] >> 4),
                (a[1] << 4) | (a[2] >> 2),
                (a[2] << 6) | a[3],
            ]);
        }
        bytes.extend_from_slice(&decoded[..length]);
    }
    bytes
}

#[test]
fn rust_readers_ingest_encrypted_headers_and_volumes_without_publishing_bad_passwords() {
    use crate::cas::ingest_snapshot_with_password;
    type ArchiveCase<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a [u8], usize, u64);
    let cases: &[ArchiveCase<'_>] = &[
        (
            "7z",
            &[("solid.7z", include_str!("fixtures/solid-encrypted.7z.uu"))],
            b"archive-fixture",
            2,
            45,
        ),
        (
            "rar5-header",
            &[(
                "header.rar",
                include_str!("fixtures/encrypted-rar/rar5-header.rar.uu"),
            )],
            b"password",
            1,
            30,
        ),
        (
            "rar4-header",
            &[(
                "header.rar",
                include_str!("fixtures/encrypted-rar/rar4-header.rar.uu"),
            )],
            b"password",
            1,
            b"Hello, RAR 3.x fixture world.\n".len() as u64,
        ),
        (
            "rar5-volumes",
            &[
                (
                    "data.part1.rar",
                    include_str!("fixtures/encrypted-rar/rar5-data.part1.rar.uu"),
                ),
                (
                    "data.part2.rar",
                    include_str!("fixtures/encrypted-rar/rar5-data.part2.rar.uu"),
                ),
                (
                    "data.part3.rar",
                    include_str!("fixtures/encrypted-rar/rar5-data.part3.rar.uu"),
                ),
            ],
            b"password",
            1,
            4096,
        ),
        (
            "rar4-volumes",
            &[
                (
                    "data.rar",
                    include_str!("fixtures/encrypted-rar/rar4-volumes.rar.uu"),
                ),
                (
                    "data.r00",
                    include_str!("fixtures/encrypted-rar/rar4-volumes.r00.uu"),
                ),
            ],
            b"password",
            1,
            65536,
        ),
    ];
    for (name, fixtures, key, file_count, total_size) in cases {
        let tmp = TempDir::new().unwrap();
        let paths: Vec<_> = fixtures
            .iter()
            .map(|(filename, source)| {
                let path = tmp.path().join(filename);
                fs::write(&path, decode_archive_fixture(source)).unwrap();
                path
            })
            .collect();
        for streamed in [false, true] {
            let store = LocalCasStore::open(tmp.path().join(format!("cas-{streamed}"))).unwrap();
            let cfg = IngestConfig {
                max_delta_file_size: if streamed { 8 } else { 1024 * 1024 },
                ..Default::default()
            };
            for attempt in [None, Some(b"wrong fixture key".as_slice())] {
                assert!(
                    ingest_snapshot_with_password(
                        &store,
                        &paths[0],
                        &paths[1..],
                        attempt,
                        &cfg,
                        Some("beta"),
                        &["test".into()],
                        |_, _, _| {}
                    )
                    .is_err(),
                    "{name} accepted wrong/missing password"
                );
                let refs = store.load_refs().unwrap();
                assert!(refs.snapshots.is_empty());
                assert!(refs.tracks.is_empty());
                assert!(refs.tags.is_empty());
            }
            let (tree, stats) = ingest_snapshot_with_password(
                &store,
                &paths[0],
                &paths[1..],
                Some(key),
                &cfg,
                None,
                &[],
                |_, _, _| {},
            )
            .unwrap_or_else(|error| panic!("{name}: {error:#}"));
            assert_eq!(stats.total_files, *file_count, "{name}");
            assert_eq!(stats.total_raw_bytes, *total_size, "{name}");
            assert!(fsck(&store, true).unwrap().is_ok());
            let output = tmp.path().join(format!("out-{streamed}"));
            checkout_or_patch(&store, &tree, &output, |_, _, _| {}).unwrap();
            if *name == "7z" {
                assert_eq!(
                    fs::read(output.join("first.txt")).unwrap(),
                    b"first encrypted entry\n"
                );
                assert_eq!(
                    fs::read(output.join("second.txt")).unwrap(),
                    b"second encrypted entry\n"
                );
            } else if *name == "rar5-volumes" {
                assert_eq!(
                    rars::crc32::crc32(&fs::read(output.join("random_4k.bin")).unwrap()),
                    0xb9c54415
                );
            } else if *name == "rar4-volumes" {
                assert_eq!(
                    rars::crc32::crc32(&fs::read(output.join("bigtext_64k.bin")).unwrap()),
                    0xddc95682
                );
            }
            // Every physical part is required even if preceding members end cleanly.
            if paths.len() > 1 {
                let bad_store =
                    LocalCasStore::open(tmp.path().join(format!("missing-{streamed}"))).unwrap();
                assert!(ingest_snapshot_with_password(
                    &bad_store,
                    &paths[0],
                    &paths[1..paths.len() - 1],
                    Some(key),
                    &cfg,
                    None,
                    &[],
                    |_, _, _| {}
                )
                .is_err());
                assert!(bad_store.load_refs().unwrap().snapshots.is_empty());
            }
        }
    }
}

#[test]
fn rust_readers_preserve_split_encrypted_7z_and_reject_corruption() {
    use crate::cas::ingest_snapshot_with_password;
    let tmp = TempDir::new().unwrap();
    let key = b"archive-fixture";
    let data = decode_archive_fixture(include_str!("fixtures/solid-encrypted.7z.uu"));
    let mid = data.len() / 2;
    let first = tmp.path().join("game.7z.001");
    let last = tmp.path().join("game.7z.002");
    fs::write(&first, &data[..mid]).unwrap();
    fs::write(&last, &data[mid..]).unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let (_, stats) = ingest_snapshot_with_password(
        &store,
        &first,
        &[last],
        Some(key),
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    assert_eq!(stats.total_files, 2);
    let mut corrupt = data;
    // Change encrypted file data, leaving the encrypted metadata and header CRC intact.
    corrupt[40] ^= 1;
    let path = tmp.path().join("corrupt.7z");
    fs::write(&path, &corrupt).unwrap();
    super::archive::Prepared::open(
        std::slice::from_ref(&path),
        super::archive::Format::SevenZip,
        Some(key),
    )
    .expect("payload corruption must remain readable at the metadata stage");
    let bad = LocalCasStore::open(tmp.path().join("bad")).unwrap();
    assert!(ingest_snapshot_with_password(
        &bad,
        &path,
        &[],
        Some(key),
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {}
    )
    .is_err());
    assert!(bad.load_refs().unwrap().snapshots.is_empty());
}

#[test]
fn rust_tar_readers_preserve_tree_hash_and_verify_compressed_trailers() {
    let tmp = TempDir::new().unwrap();
    let source = tmp.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("file.txt"), b"tar reader test\n").unwrap();
    let reference = LocalCasStore::open(tmp.path().join("ref")).unwrap();
    let (_, expected) = ingest_snapshot(
        &reference,
        &source,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_mode(0o644);
    header.set_size(16);
    header.set_cksum();
    builder
        .append_data(&mut header, "file.txt", b"tar reader test\n".as_slice())
        .unwrap();
    let data = builder.into_inner().unwrap();
    let zstd = zstd::stream::encode_all(data.as_slice(), 3).unwrap();
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gzip.write_all(&data).unwrap();
    let gzip = gzip.finish().unwrap();
    let mut bzip = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::default());
    bzip.write_all(&data).unwrap();
    let bzip = bzip.finish().unwrap();
    for (ext, bytes) in [
        ("tar", data),
        ("tar.gz", gzip.clone()),
        ("tar.bz2", bzip),
        ("tar.zst", zstd),
        // Deterministic USTAR compressed independently with Python's stdlib LZMA/CRC64.
        (
            "tar.xz",
            decode_archive_fixture(include_str!("fixtures/tiny.tar.xz.uu")),
        ),
    ] {
        let path = tmp.path().join(format!("game.{ext}"));
        fs::write(&path, &bytes).unwrap();
        let store = LocalCasStore::open(tmp.path().join(ext)).unwrap();
        let (_, stats) = ingest_snapshot(
            &store,
            &path,
            &IngestConfig::default(),
            None,
            &[],
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(stats.tree_hash, expected.tree_hash, "{ext}");
    }
    let mut bad = gzip;
    let length = bad.len();
    bad[length - 8] ^= 1;
    let path = tmp.path().join("corrupt.tar.gz");
    fs::write(&path, bad).unwrap();
    let store = LocalCasStore::open(tmp.path().join("bad")).unwrap();
    assert!(ingest_snapshot(
        &store,
        &path,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {}
    )
    .is_err());
    assert!(store.load_refs().unwrap().snapshots.is_empty());
}

#[test]
fn corrupt_encrypted_rar_payload_cannot_publish_after_successful_header_parse() {
    use crate::cas::{
        archive::{Format, Prepared},
        ingest_snapshot_with_password,
    };
    let tmp = TempDir::new().unwrap();
    let sources = [
        include_str!("fixtures/encrypted-rar/rar5-data.part1.rar.uu"),
        include_str!("fixtures/encrypted-rar/rar5-data.part2.rar.uu"),
        include_str!("fixtures/encrypted-rar/rar5-data.part3.rar.uu"),
    ];
    let paths: Vec<_> = sources
        .iter()
        .enumerate()
        .map(|(i, source)| {
            let mut data = decode_archive_fixture(source);
            if i == 2 {
                let middle = data.len() / 2;
                data[middle] ^= 1;
            }
            let path = tmp.path().join(format!("data.part{}.rar", i + 1));
            fs::write(&path, data).unwrap();
            path
        })
        .collect();
    assert!(
        Prepared::open(&paths, Format::Rar, Some(b"password")).is_ok(),
        "Fixture must retain valid headers"
    );
    for streamed in [false, true] {
        let store = LocalCasStore::open(tmp.path().join(streamed.to_string())).unwrap();
        let config = IngestConfig {
            max_delta_file_size: if streamed { 8 } else { 1024 * 1024 },
            ..Default::default()
        };
        assert!(ingest_snapshot_with_password(
            &store,
            &paths[0],
            &paths[1..],
            Some(b"password"),
            &config,
            Some("beta"),
            &["test".into()],
            |_, _, _| {}
        )
        .is_err());
        let refs = store.load_refs().unwrap();
        assert!(refs.snapshots.is_empty());
        assert!(refs.tracks.is_empty());
        assert!(refs.tags.is_empty());
        assert!(
            !fs::read_dir(store.root()).unwrap().any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".rar-decoder-")),
            "failed decode left private scratch behind"
        );
    }
}

#[test]
fn gc_progress_reports_measured_phases_without_changing_liveness() {
    use crate::cas::gc_with_progress;
    let tmp = TempDir::new().unwrap();
    let source = tmp.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("file.txt"), b"live fixture data").unwrap();
    let store = LocalCasStore::open(tmp.path().join("store")).unwrap();
    let (_, stats) = ingest_snapshot(
        &store,
        &source,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    let orphan = store.put_object(b"orphan fixture data", None).unwrap();
    let mut events = Vec::new();
    let report = gc_with_progress(&store, |phase, done, total| {
        events.push((phase.to_string(), done, total))
    })
    .unwrap();
    assert_eq!(report.removed_objects, 1);
    assert!(store.get_object(&orphan.hash).is_err());
    assert!(fsck(&store, true).unwrap().is_ok());
    assert_eq!(store.get_tree(&stats.tree_hash).unwrap().files.len(), 1);
    for phase in [
        "scan_recipes",
        "read_recipes",
        "index_trees",
        "mark_trees",
        "scan_recipe_sweep",
        "sweep_recipes",
        "scan_objects",
        "sweep_objects",
        "clean_temporary",
        "complete",
    ] {
        assert!(
            events.iter().any(|event| event.0 == phase),
            "missing {phase}"
        );
    }
    assert!(events
        .iter()
        .any(|event| event.0 == "scan_objects" && event.1 > 0 && event.2.is_none()));
    assert!(events
        .iter()
        .any(|event| event.0 == "sweep_objects" && event.1 == 2 && event.2 == Some(2)));
    for (_, done, total) in &events {
        if let Some(total) = total {
            assert!(done <= total);
        }
    }
    assert_eq!(
        events.last().unwrap(),
        &("complete".to_string(), 1, Some(1))
    );
}

#[test]
fn gc_progress_does_not_report_completion_after_an_error() {
    use crate::cas::gc_with_progress;
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path()).unwrap();
    fs::write(tmp.path().join("refs.json"), b"not JSON").unwrap();
    let mut finished = false;
    assert!(gc_with_progress(&store, |phase, _, _| finished |= phase == "complete").is_err());
    assert!(!finished);
}

#[test]
fn snapshot_verification_follows_delta_bases_and_excludes_unrelated_corruption() {
    use crate::cas::{blake3_hex, encode_zstd_patch, fsck_snapshots_with_progress};
    use droplet_types::{ChunkRef, TreeFileEntry, TreeManifest, CAS_TREE_FORMAT};
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("store")).unwrap();
    let base = b"basebase";
    let target = b"basebase updated";
    let chunk = store.put_object(b"base", None).unwrap();
    let base_hash = blake3_hex(base);
    store
        .put_recipe(&FileRecipeRecord {
            file_hash: base_hash.clone(),
            size: base.len() as u64,
            sketch: None,
            recipe: FileRecipe::Chunked {
                chunks: vec![
                    ChunkRef {
                        object: chunk.hash.clone(),
                        raw_size: 4,
                        stored_size: chunk.stored_size as u32,
                        compressed: false,
                    };
                    2
                ],
            },
        })
        .unwrap();
    let patch = store
        .put_object(&encode_zstd_patch(base, target, 3).unwrap(), None)
        .unwrap();
    let target_hash = blake3_hex(target);
    let mut recipe = FileRecipeRecord {
        file_hash: target_hash.clone(),
        size: target.len() as u64,
        sketch: None,
        recipe: FileRecipe::Delta {
            algo: DeltaAlgo::ZstdPatch,
            base_file_hash: base_hash.clone(),
            delta_object: patch.hash.clone(),
            delta_stored_size: patch.stored_size,
            chain_depth: 1,
        },
    };
    store.put_recipe(&recipe).unwrap();
    let tree = store
        .put_tree(&TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: target.len() as u64,
            files: vec![TreeFileEntry {
                path: "game.exe".into(),
                size: target.len() as u64,
                executable: true,
                file_hash: target_hash.clone(),
            }],
        })
        .unwrap();
    let unrelated = store.put_object(b"another game's data", None).unwrap();
    store
        .put_recipe(&FileRecipeRecord {
            file_hash: unrelated.hash.clone(),
            size: 19,
            sketch: None,
            recipe: FileRecipe::Whole {
                object: unrelated.hash.clone(),
                stored_size: unrelated.stored_size,
                compressed: false,
            },
        })
        .unwrap();
    store
        .put_tree(&TreeManifest {
            format: CAS_TREE_FORMAT.into(),
            total_size: 19,
            files: vec![TreeFileEntry {
                path: "other.exe".into(),
                size: 19,
                executable: true,
                file_hash: unrelated.hash.clone(),
            }],
        })
        .unwrap();
    fs::write(
        store.object_path(&unrelated.hash).unwrap(),
        b"corrupt unrelated object",
    )
    .unwrap();
    let mut events = Vec::new();
    let report = fsck_snapshots_with_progress(
        &store,
        true,
        &[tree.clone(), tree.clone()],
        |phase, done, total| events.push((phase.to_string(), done, total)),
    )
    .unwrap();
    assert!(report.is_ok(), "{:?}", report.errors);
    assert_eq!(report.trees_checked, 1);
    assert_eq!(report.recipes_checked, 2);
    assert_eq!(report.objects_checked, 2, "repeated base chunk counts once");
    assert_eq!(report.deltas_reconstructed, 1);
    assert!(!events.iter().any(|e| e.0.starts_with("scan ")));
    assert!(events.iter().any(|e| e == &("objects".into(), 2, 2)));
    assert!(
        !fsck(&store, false).unwrap().is_ok(),
        "whole-store scrub must retain unrelated corruption detection"
    );
    let empty = fsck_snapshots_with_progress(&store, true, &[], |_, _, _| {}).unwrap();
    assert!(empty.is_ok());
    assert_eq!(empty.objects_checked, 0);
    assert_eq!(empty.trees_checked, 0);
    assert!(
        fsck_snapshots_with_progress(&store, false, &["../invalid".into()], |_, _, _| {}).is_err()
    );
    assert!(
        !fsck_snapshots_with_progress(&store, false, &["f".repeat(64)], |_, _, _| {})
            .unwrap()
            .is_ok()
    );
    recipe.size += 1;
    store.put_recipe(&recipe).unwrap();
    assert!(
        !fsck_snapshots_with_progress(&store, true, std::slice::from_ref(&tree), |_, _, _| {})
            .unwrap()
            .is_ok(),
        "deep verify checks reconstructed size"
    );
    recipe.size -= 1;
    store.put_recipe(&recipe).unwrap();
    fs::remove_file(store.object_path(&chunk.hash).unwrap()).unwrap();
    assert!(
        !fsck_snapshots_with_progress(&store, false, std::slice::from_ref(&tree), |_, _, _| {})
            .unwrap()
            .is_ok(),
        "missing required shared base object must fail"
    );
    fs::remove_file(store.recipe_path(&base_hash).unwrap()).unwrap();
    assert!(
        !fsck_snapshots_with_progress(&store, false, &[tree], |_, _, _| {})
            .unwrap()
            .is_ok(),
        "missing base recipe must fail"
    );
}

#[test]
fn scoped_repack_only_changes_selected_recipes_and_never_collects() {
    use crate::cas::{repack_snapshots_with_progress, RepackConfig};
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let cfg = IngestConfig {
        max_delta_depth: 0,
        whole_threshold_bytes: 1024 * 1024,
        ..Default::default()
    };
    let mut trees = Vec::new();
    for step in 0..3 {
        let source = tmp.path().join(format!("v{step}"));
        fs::create_dir(&source).unwrap();
        fs::write(
            source.join("GameAssembly.dll"),
            make_simulated_binary(91, 400_000, step),
        )
        .unwrap();
        trees.push(
            ingest_snapshot(&store, &source, &cfg, None, &[], |_, _, _| {})
                .unwrap()
                .0,
        );
    }
    let other_hash = trees[2].files[0].file_hash.clone();
    let other_before = fs::read(store.recipe_path(&other_hash).unwrap()).unwrap();
    let orphan = store
        .put_object(b"keep until explicit library cleanup", None)
        .unwrap();
    let selected = trees[..2]
        .iter()
        .map(|tree| store.put_tree(tree).unwrap())
        .collect::<Vec<_>>();
    let mut phases = Vec::new();
    let report = repack_snapshots_with_progress(
        &store,
        &RepackConfig::default(),
        &selected,
        |phase, _, _| phases.push(phase.to_string()),
    )
    .unwrap();
    assert_eq!(report.recipes_inspected, 2);
    assert_eq!(report.recipes_redeltaed, 1);
    assert_eq!(report.gc_reclaimed_bytes, 0);
    assert!(!phases.iter().any(|phase| phase.starts_with("gc")));
    assert!(store.get_object(&orphan.hash).is_ok());
    assert_eq!(
        fs::read(store.recipe_path(&other_hash).unwrap()).unwrap(),
        other_before
    );
    assert!(fsck(&store, true).unwrap().is_ok());
    let empty = repack_snapshots_with_progress(&store, &RepackConfig::default(), &[], |_, _, _| {})
        .unwrap();
    assert_eq!(empty.recipes_inspected, 0);
    assert_eq!(empty.recipes_redeltaed, 0);
}

#[test]
fn scoped_repack_preserves_bases_used_by_out_of_scope_delta_recipes() {
    use crate::cas::{blake3_hex, encode_zstd_patch, repack_snapshots_with_progress, RepackConfig};
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let cfg = IngestConfig {
        max_delta_depth: 0,
        whole_threshold_bytes: 1024 * 1024,
        ..Default::default()
    };
    let mut trees = Vec::new();
    let mut bytes = Vec::new();
    for step in 0..2 {
        let source = tmp.path().join(format!("v{step}"));
        fs::create_dir(&source).unwrap();
        let data = make_simulated_binary(91, 400_000, step);
        fs::write(source.join("GameAssembly.dll"), &data).unwrap();
        bytes.push(data);
        trees.push(
            ingest_snapshot(&store, &source, &cfg, None, &[], |_, _, _| {})
                .unwrap()
                .0,
        );
    }
    // Protect both possible targets: another game's recipe depends on each base.
    let mut before = Vec::new();
    for (index, tree) in trees.iter().enumerate() {
        let base_hash = tree.files[0].file_hash.clone();
        before.push(fs::read(store.recipe_path(&base_hash).unwrap()).unwrap());
        let target = [bytes[index].as_slice(), b"external delta"].concat();
        let patch = store
            .put_object(&encode_zstd_patch(&bytes[index], &target, 3).unwrap(), None)
            .unwrap();
        store
            .put_recipe(&FileRecipeRecord {
                file_hash: blake3_hex(&target),
                size: target.len() as u64,
                sketch: None,
                recipe: FileRecipe::Delta {
                    algo: DeltaAlgo::ZstdPatch,
                    base_file_hash: base_hash,
                    delta_object: patch.hash,
                    delta_stored_size: patch.stored_size,
                    chain_depth: 1,
                },
            })
            .unwrap();
    }
    let hashes = trees
        .iter()
        .map(|tree| store.put_tree(tree).unwrap())
        .collect::<Vec<_>>();
    let report =
        repack_snapshots_with_progress(&store, &RepackConfig::default(), &hashes, |_, _, _| {})
            .unwrap();
    assert_eq!(report.recipes_redeltaed, 0);
    for (tree, original) in trees.iter().zip(before) {
        assert_eq!(
            fs::read(store.recipe_path(&tree.files[0].file_hash).unwrap()).unwrap(),
            original
        );
    }
    assert!(fsck(&store, true).unwrap().is_ok());
}

#[test]
fn gc_missing_live_recipe_fails_before_deleting_any_objects() {
    let tmp = TempDir::new().unwrap();
    let store = LocalCasStore::open(tmp.path().join("cas")).unwrap();
    let source = tmp.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("game.exe"), b"retained game").unwrap();
    let (tree, _) = ingest_snapshot(
        &store,
        &source,
        &IngestConfig::default(),
        None,
        &[],
        |_, _, _| {},
    )
    .unwrap();
    let orphan = store
        .put_object(b"orphan must remain on failed collection", None)
        .unwrap();
    let live = store.get_recipe(&tree.files[0].file_hash).unwrap();
    fs::remove_file(store.recipe_path(&live.file_hash).unwrap()).unwrap();
    assert!(gc(&store).is_err());
    assert!(store.get_object(&orphan.hash).is_ok());
    if let FileRecipe::Whole { object, .. } = live.recipe {
        assert!(store.get_object(&object).is_ok());
    }
}

#[test]
fn storage_generation_is_durable_and_changes_on_each_transition() {
    let tmp = tempfile::tempdir().unwrap();
    let store = LocalCasStore::open(tmp.path()).unwrap();
    store.mark_storage_generation(true).unwrap();
    let first: serde_json::Value = serde_json::from_slice(
        &std::fs::read(tmp.path().join(".storage-generation.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(first["active"], true);
    store.mark_storage_generation(false).unwrap();
    let second: serde_json::Value = serde_json::from_slice(
        &std::fs::read(tmp.path().join(".storage-generation.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(second["active"], false);
    assert_ne!(first["generation"], second["generation"]);
    assert_eq!(second["version"], 1);
}

#[test]
fn aes_zip_authenticates_empty_entries_and_rejects_truncated_payloads() {
    use crate::cas::ingest_snapshot_with_password;
    for payload in [b"".as_slice(), b"encrypted fixture data".as_slice()] {
        let tmp = TempDir::new().unwrap();
        let archive = tmp.path().join("encrypted.zip");
        let mut writer = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .with_aes_encryption(zip::AesMode::Aes256, "fixture password");
        writer.start_file("file.bin", options).unwrap();
        writer.write_all(payload).unwrap();
        writer.finish().unwrap();
        let mut parsed = zip::ZipArchive::new(fs::File::open(&archive).unwrap()).unwrap();
        let entry = parsed.by_index_raw(0).unwrap();
        let end = (entry.data_start().unwrap() + entry.compressed_size()) as usize;
        let original = fs::read(&archive).unwrap();
        for corruption in ["authentication", "truncated"] {
            let mut bytes = original.clone();
            if corruption == "authentication" {
                bytes[end - 1] ^= 1;
            } else {
                bytes.drain(end - 11..end - 10);
            }
            let source = tmp.path().join(format!("{corruption}.zip"));
            fs::write(&source, bytes).unwrap();
            let store = LocalCasStore::open(tmp.path().join(corruption)).unwrap();
            assert!(
                ingest_snapshot_with_password(
                    &store,
                    &source,
                    &[],
                    Some(b"fixture password"),
                    &IngestConfig::default(),
                    Some("main"),
                    &["test".into()],
                    |_, _, _| {}
                )
                .is_err(),
                "accepted {corruption} for {} bytes",
                payload.len()
            );
            assert!(store.load_refs().unwrap().snapshots.is_empty());
            assert!(store.resolve_ref("main").is_err());
        }
        let good = LocalCasStore::open(tmp.path().join("valid")).unwrap();
        ingest_snapshot_with_password(
            &good,
            &archive,
            &[],
            Some(b"fixture password"),
            &IngestConfig::default(),
            None,
            &[],
            |_, _, _| {},
        )
        .unwrap();
    }
}

#[test]
fn checkout_writes_mtimes_sidecar_and_patch_preserves_same_size_user_edit() {
    let temp = TempDir::new().unwrap();
    let store = LocalCasStore::open(temp.path().join("store")).unwrap();
    let source = temp.path().join("source");
    let install = temp.path().join("install");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("asset.bin"), b"asset-v1-stable").unwrap();
    fs::write(source.join("config.ini"), b"default-cfg1").unwrap();

    let config = IngestConfig::default();
    let (t1, _) = ingest_snapshot(&store, &source, &config, None, &[], |_, _, _| {}).unwrap();
    checkout_or_patch(&store, &t1, &install, |_, _, _| {}).unwrap();

    let sidecar_path = install.join(cas_install::INSTALLED_MTIMES);
    assert!(sidecar_path.is_file());
    let root = cas_install::Root::open(&install).unwrap();
    let loaded = cas_install::load_installed_mtimes(&root).expect("mtimes sidecar should load");
    assert_eq!(loaded.files.len(), 2);

    // Same-size edit on a tracked file must still be detected and backed up on patch.
    let player_edit = b"player--cfg9";
    assert_eq!(player_edit.len(), b"default-cfg1".len());
    fs::write(install.join("config.ini"), player_edit).unwrap();

    fs::write(source.join("config.ini"), b"default-cfg2").unwrap();
    let (t2, _) = ingest_snapshot(&store, &source, &config, None, &[], |_, _, _| {}).unwrap();
    let report = checkout_or_patch(&store, &t2, &install, |_, _, _| {}).unwrap();

    assert_eq!(report.files_unchanged, 1);
    assert_eq!(report.files_backed_up, 1);
    assert_eq!(
        fs::read(install.join("config.ini")).unwrap(),
        b"default-cfg2"
    );
    let backup = install
        .join(cas_install::BACKUPS)
        .join(blake3::hash(player_edit).to_hex().as_str())
        .join("config.ini");
    assert_eq!(fs::read(backup).unwrap(), player_edit);

    let refreshed = cas_install::load_installed_mtimes(&root).expect("updated sidecar should load");
    assert_eq!(
        refreshed.files["config.ini"].file_hash,
        blake3::hash(b"default-cfg2").to_hex().to_string()
    );
}
