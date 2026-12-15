use std::io::{BufRead, IsTerminal, Read, Write};
use std::path::PathBuf;
use std::time::Instant;

use anyhow::{Result, bail};
use clap::{Parser, Subcommand};
use droplet_rs::cas::{
    IngestConfig, LocalCasStore, RepackConfig, cas_stats, checkout_or_patch,
    fsck_snapshots_with_progress, fsck_with_progress, gc_with_progress,
    ingest_snapshot_with_password, rebuild_refs_from_trees, repack_snapshots_with_progress,
    repack_with_progress,
};
use indicatif::{ProgressBar, ProgressStyle};

#[derive(Subcommand)]
pub enum CasCommands {
    /// Hold a pool writer lease while serving machine-readable commands on stdin
    #[command(hide = true)]
    Session {
        #[arg(long)]
        store: PathBuf,
        #[arg(long)]
        wait: bool,
    },
    /// Remove one track or tag without rewriting unrelated references
    DeleteRef {
        #[arg(value_parser = ["tag", "track"])]
        kind: String,
        name: String,
        #[arg(long)]
        store: PathBuf,
    },
    /// Ingest a game directory or ZIP, 7z, RAR, or tar archive into the CAS
    Ingest {
        /// Path to a game folder or ZIP, 7z, RAR, or tar archive
        source: PathBuf,
        /// Additional archive volume in numeric order (repeat for every remaining part)
        #[arg(long = "volume")]
        volumes: Vec<PathBuf>,
        /// Read the archive password as a JSON string from stdin (never from arguments)
        #[arg(long)]
        password_stdin: bool,
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
        /// Optional release track / branch name to advance (e.g. main, beta, nightly)
        #[arg(long)]
        track: Option<String>,
        /// Optional tag(s) or version string(s) to attach (may be repeated)
        #[arg(long = "tag")]
        tags: Vec<String>,
        /// Skip the pre-flight free disk space check
        #[arg(long)]
        skip_space_check: bool,
    },
    /// Checkout or cross-patch a directory to any snapshot, track, or tag
    #[command(alias = "checkout")]
    Patch {
        /// Target tag, track name, or permanent tree hash (or unique prefix)
        reference: String,
        /// Destination game directory
        dest: PathBuf,
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
    },
    /// List all tracks, tags, and snapshots in the CAS
    List {
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
    },
    /// Attach or move a tag to an existing snapshot
    Tag {
        /// Tag name (e.g. v3.4.5)
        name: String,
        /// Existing tag, track, or tree hash
        reference: String,
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
    },
    /// Create or move a release track (branch) head to an existing snapshot
    Track {
        /// Track name (e.g. main, beta)
        name: String,
        /// Existing tag, track, or tree hash
        reference: String,
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
    },
    /// Verify BLAKE3 integrity of all trees, recipes, objects, and delta chains
    #[command(alias = "fsck")]
    Verify {
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
        /// Deep scrub: also reconstruct every Delta file end-to-end and verify its BLAKE3
        #[arg(long)]
        deep: bool,
        /// Read a JSON array of snapshot hashes from stdin; an empty array verifies nothing
        #[arg(long, conflicts_with = "rebuild_refs")]
        snapshots_stdin: bool,
        /// Rebuild refs.json snapshot entries from immutable trees on disk
        #[arg(long)]
        rebuild_refs: bool,
        /// Emit measured maintenance phase counts as JSON lines
        #[arg(long)]
        progress_json: bool,
    },
    /// Explicitly delete a snapshot (and any tracks/tags pointing to it)
    DeleteSnapshot {
        /// Snapshot tree hash to delete
        tree_hash: String,
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
    },
    /// Run safe reference-counted garbage collection
    Gc {
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
        /// Emit measured maintenance phase counts as JSON lines
        #[arg(long)]
        progress_json: bool,
    },
    /// Optimize delta chains and retroactively deduplicate stored files
    Repack {
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
        /// Read snapshot target hashes as JSON from stdin; cleanup remains separate
        #[arg(long, requires = "no_gc")]
        snapshots_stdin: bool,
        /// Maximum delta chain depth (chains deeper than this are flattened)
        #[arg(long, default_value_t = 4)]
        max_depth: u8,
        /// Zstandard compression level for repacked deltas (1-22)
        #[arg(long, default_value_t = 9)]
        level: i32,
        /// Preview potential savings without modifying recipes or objects
        #[arg(long)]
        dry_run: bool,
        /// Skip running garbage collection after repacking
        #[arg(long)]
        no_gc: bool,
        /// Emit measured maintenance phase counts as JSON lines
        #[arg(long)]
        progress_json: bool,
    },
    /// Show CAS storage efficiency and recipe breakdown
    Stats {
        /// Path to the CAS store directory
        #[arg(short, long)]
        store: PathBuf,
    },
}

fn fmt_bytes(b: u64) -> String {
    const KIB: f64 = 1024.0;
    const MIB: f64 = KIB * 1024.0;
    const GIB: f64 = MIB * 1024.0;
    let f = b as f64;
    if f >= GIB {
        format!("{:.2} GiB", f / GIB)
    } else if f >= MIB {
        format!("{:.2} MiB", f / MIB)
    } else if f >= KIB {
        format!("{:.2} KiB", f / KIB)
    } else {
        format!("{b} B")
    }
}

fn make_maintenance_progress_reporter() -> impl FnMut(&str, usize, Option<usize>) {
    let mut previous: Option<(String, usize, Option<usize>)> = None;
    let mut last_update = Instant::now();
    move |phase, completed, total| {
        let same = previous.as_ref().is_some_and(|(p, _, _)| p == phase);
        if previous
            .as_ref()
            .is_some_and(|(p, c, t)| p == phase && *c == completed && *t == total)
        {
            return;
        }
        if same && total != Some(completed) && last_update.elapsed().as_millis() < 500 {
            return;
        }
        println!(
            "CAS_PROGRESS {}",
            serde_json::json!({"phase":phase,"completed":completed,"total":total})
        );
        let _ = std::io::stdout().flush();
        previous = Some((phase.to_string(), completed, total));
        last_update = Instant::now();
    }
}

fn make_progress_reporter(verb: &'static str) -> Box<dyn FnMut(usize, usize, &str) + Send> {
    if std::io::stdout().is_terminal() {
        let pb = ProgressBar::new(0);
        pb.set_style(
            ProgressStyle::with_template(&format!(
                "{{spinner:.green}} {verb} [{{pos}}/{{len}}] {{wide_msg}}"
            ))
            .unwrap_or_else(|_| ProgressStyle::default_bar()),
        );
        Box::new(move |done, total, msg| {
            pb.set_length(total as u64);
            pb.set_position(done as u64);
            pb.set_message(msg.to_string());
            if done >= total && total > 0 {
                pb.finish_and_clear();
            }
        })
    } else {
        // Non-TTY (piped to Drop server TaskHandler): emit throttled plain progress lines.
        let mut last_emit = Instant::now() - std::time::Duration::from_secs(10);
        let mut last_pct: usize = usize::MAX;
        Box::new(move |done, total, msg| {
            let pct = if total > 0 { (done * 100) / total } else { 0 };
            let now = Instant::now();
            if done == total || pct != last_pct && now.duration_since(last_emit).as_millis() >= 400
            {
                last_emit = now;
                last_pct = pct;
                println!("{verb} [{done}/{total}] {msg}");
                let _ = std::io::stdout().flush();
            }
        })
    }
}

pub fn run_cas_command(cmd: CasCommands) -> Result<()> {
    if let CasCommands::Session { store, wait } = cmd {
        return run_cas_session(store, wait);
    }
    let mutation = match &cmd {
        CasCommands::Ingest { store, .. }
        | CasCommands::Tag { store, .. }
        | CasCommands::Track { store, .. }
        | CasCommands::DeleteRef { store, .. }
        | CasCommands::DeleteSnapshot { store, .. }
        | CasCommands::Gc { store, .. }
        | CasCommands::Repack { store, .. }
        | CasCommands::Verify {
            store,
            rebuild_refs: true,
            ..
        } => Some(LocalCasStore::open(store)?),
        _ => None,
    };
    let _lease = mutation.as_ref().map(|store| store.lock_writer(false)).transpose()?;
    if let Some(store) = &mutation { store.mark_storage_generation_for(true, if matches!(&cmd, CasCommands::Ingest { .. }) { Some("ingest") } else { None })?; }
    let result = run_cas_command_inner(cmd, None);
    if let Some(store) = &mutation { store.mark_storage_generation(false)?; }
    result
}

fn command_store(cmd: &CasCommands) -> &std::path::Path {
    match cmd {
        CasCommands::Session { store, .. } | CasCommands::DeleteRef { store, .. }
        | CasCommands::Ingest { store, .. } | CasCommands::Patch { store, .. }
        | CasCommands::List { store } | CasCommands::Tag { store, .. }
        | CasCommands::Track { store, .. } | CasCommands::Verify { store, .. }
        | CasCommands::DeleteSnapshot { store, .. } | CasCommands::Gc { store, .. }
        | CasCommands::Repack { store, .. } | CasCommands::Stats { store } => store,
    }
}

fn run_cas_session(path: PathBuf, wait: bool) -> Result<()> {
    let store = LocalCasStore::open(&path)?;
    let _lease = store.lock_writer(wait)?;
    let canonical = std::fs::canonicalize(store.root())?;
    store.mark_storage_generation(true)?;
    println!("CAS_SESSION_READY");
    std::io::stdout().flush()?;
    let result = (|| -> Result<()> {
        let mut reader = std::io::stdin().lock();
        loop {
            let mut line = String::new();
            let limit = 1024 * 1024;
            let count = Read::by_ref(&mut reader).take(limit + 1).read_line(&mut line)?;
            if count == 0 { return Ok(()); }
            if count as u64 > limit { bail!("CAS session request exceeds 1 MiB"); }
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Request { args: Vec<String>, input: Option<String> }
            let request: Request = serde_json::from_str(&line)?;
            let mut active_operation = None;
            let result = (|| -> Result<()> {
                let cli = crate::cli::Cli::try_parse_from(
                    ["downpour".to_owned(), "cas".to_owned()].into_iter().chain(request.args)
                )?;
                let crate::cli::Commands::Cas { command } = cli.command else { bail!("Expected CAS command"); };
                if matches!(command, CasCommands::Session { .. }) { bail!("Nested CAS sessions are not supported"); }
                if std::fs::canonicalize(command_store(&command))? != canonical {
                    bail!("CAS command does not belong to the reserved store");
                }
                active_operation = if matches!(&command, CasCommands::Ingest { .. }) { Some("ingest") } else { None };
                store.mark_storage_generation_for(true, active_operation)?;
                run_cas_command_inner(command, request.input.as_deref())
            })();
            // Generation changes cover all command results, while the lease remains
            // active until the parent finishes DB publication and closes stdin.
            store.mark_storage_generation_for(true, active_operation)?;
            println!("CAS_SESSION_RESULT {}", serde_json::json!({
                "ok": result.is_ok(), "error": result.err().map(|error| format!("{error:#}"))
            }));
            std::io::stdout().flush()?;
        }
    })();
    store.mark_storage_generation(false)?;
    result
}

fn run_cas_command_inner(cmd: CasCommands, input: Option<&str>) -> Result<()> {
    match cmd {
        CasCommands::Session { .. } => bail!("Nested CAS sessions are not supported"),
        CasCommands::DeleteRef { kind, name, store } => {
            let store = LocalCasStore::open(store)?;
            let mut refs = store.load_refs()?;
            if kind == "tag" { refs.tags.remove(&name); } else { refs.tracks.remove(&name); }
            store.save_refs(&refs)?;
        }
        CasCommands::Ingest {
            source,
            volumes,
            password_stdin,
            store: store_path,
            track,
            tags,
            skip_space_check,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            let mut report_progress = make_progress_reporter("Ingesting");
            let config = IngestConfig {
                check_disk_space: !skip_space_check,
                ..Default::default()
            };
            let password = if password_stdin {
                Some(match input {
                    Some(input) => read_archive_password(input.as_bytes())?,
                    None => read_archive_password(std::io::stdin().lock())?,
                })
            } else {
                None
            };
            let (_tree, stats) = ingest_snapshot_with_password(
                &store,
                &source,
                &volumes,
                password.as_ref().map(|value| value.as_bytes()),
                &config,
                track.as_deref(),
                &tags,
                |idx, total, rel| report_progress(idx, total, rel),
            )?;

            let pct = if stats.total_raw_bytes > 0 {
                stats.total_new_stored_bytes as f64 / stats.total_raw_bytes as f64 * 100.0
            } else {
                0.0
            };
            println!("Ingested snapshot (tree): {}", stats.tree_hash);
            if let Some(t) = track {
                println!("  Track updated : {t}");
            }
            if !tags.is_empty() {
                println!("  Tags attached : {}", tags.join(", "));
            }
            println!(
                "  Files / Raw   : {} files ({})",
                stats.total_files,
                fmt_bytes(stats.total_raw_bytes)
            );
            println!(
                "  Exact reused  : {} files ({})",
                stats.exact_reused_files,
                fmt_bytes(stats.exact_reused_bytes)
            );
            println!(
                "  Whole stored  : {} files ({} new)",
                stats.whole_files,
                fmt_bytes(stats.whole_new_stored_bytes)
            );
            println!(
                "  FastCDC chunks: {} files ({} reused, {} new)",
                stats.chunked_files,
                fmt_bytes(stats.chunked_reused_raw_bytes),
                fmt_bytes(stats.chunked_new_stored_bytes)
            );
            println!(
                "  Binary deltas : {} files ({} renamed-base matches, {} raw -> {} stored)",
                stats.delta_files,
                stats.delta_renamed_matches,
                fmt_bytes(stats.delta_raw_bytes),
                fmt_bytes(stats.delta_stored_bytes)
            );
            println!(
                "  New CAS bytes : {} ({:.1}% of snapshot raw size)",
                fmt_bytes(stats.total_new_stored_bytes),
                pct
            );
        }
        CasCommands::Patch {
            reference,
            dest,
            store: store_path,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            let thash = store.resolve_ref(&reference)?;
            let tree = store.get_tree(&thash)?;
            let mut report_progress = make_progress_reporter("Patching");
            let stats = checkout_or_patch(&store, &tree, &dest, |idx, total, rel| {
                report_progress(idx, total, rel);
            })?;

            println!(
                "Checked out / patched '{}' ({}) -> {}",
                reference,
                &thash[..12],
                dest.display()
            );
            println!(
                "  Unchanged     : {} files ({})",
                stats.files_unchanged,
                fmt_bytes(stats.unchanged_bytes)
            );
            println!(
                "  Local reused  : {} moved/copied, {} local chunk/base bytes",
                stats.files_moved_or_copied_locally,
                fmt_bytes(stats.reused_local_bytes)
            );
            println!(
                "  Written       : {} files (transferred {})",
                stats.files_patched_or_written,
                fmt_bytes(stats.transferred_stored_bytes)
            );
            println!("  Removed stale : {} files", stats.files_removed);
            println!("  Player backups: {} files in .drop-cas-backups/", stats.files_backed_up);
        }
        CasCommands::List { store: store_path } => {
            let store = LocalCasStore::open(&store_path)?;
            let refs = store.load_refs()?;
            println!("Tracks ({}):", refs.tracks.len());
            for (name, h) in &refs.tracks {
                println!("  {name:<20} -> {}", &h[..12]);
            }
            println!("\nTags ({}):", refs.tags.len());
            for (name, h) in &refs.tags {
                println!("  {name:<20} -> {}", &h[..12]);
            }
            println!("\nSnapshots ({}):", refs.snapshots.len());
            for (h, meta) in &refs.snapshots {
                println!(
                    "  {}  {:>6} files  {:>10}  source={}",
                    &h[..12],
                    meta.file_count,
                    fmt_bytes(meta.total_size),
                    meta.source_name.as_deref().unwrap_or("-")
                );
            }
        }
        CasCommands::Tag {
            name,
            reference,
            store: store_path,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            let thash = store.resolve_ref(&reference)?;
            let mut refs = store.load_refs()?;
            refs.tags.insert(name.clone(), thash.clone());
            store.save_refs(&refs)?;
            println!("Tagged '{}' -> {}", name, &thash[..12]);
        }
        CasCommands::Track {
            name,
            reference,
            store: store_path,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            let thash = store.resolve_ref(&reference)?;
            let mut refs = store.load_refs()?;
            refs.tracks.insert(name.clone(), thash.clone());
            store.save_refs(&refs)?;
            println!("Track '{}' -> {}", name, &thash[..12]);
        }
        CasCommands::Verify {
            store: store_path,
            deep,
            rebuild_refs,
            snapshots_stdin,
            progress_json,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            if rebuild_refs {
                let refs = rebuild_refs_from_trees(&store)?;
                println!(
                    "Rebuilt refs.json from trees ({} snapshots).",
                    refs.snapshots.len()
                );
            }
            let snapshots: Option<Vec<String>> = if snapshots_stdin {
                Some(match input { Some(input) => serde_json::from_str(input)?, None => serde_json::from_reader(std::io::stdin().lock())? })
            } else {
                None
            };
            let mut report_progress = make_progress_reporter("Verifying");
            let mut structured = make_maintenance_progress_reporter();
            let mut report_update = |phase: &str, done, total| {
                if progress_json {
                    structured(
                        &format!("verify.{}", phase.replace(' ', "_")),
                        done,
                        if phase.starts_with("scan ")
                            || (snapshots_stdin && phase == "recipes" && total == 0)
                        {
                            None
                        } else {
                            Some(total)
                        },
                    );
                } else {
                    report_progress(done, total, phase);
                }
            };
            let report = match snapshots {
                Some(hashes) => {
                    fsck_snapshots_with_progress(&store, deep, &hashes, &mut report_update)?
                }
                None => fsck_with_progress(&store, deep, &mut report_update)?,
            };
            println!(
                "Verified {} trees, {} recipes, {} objects, {} delta chains ({} deep-reconstructed).",
                report.trees_checked,
                report.recipes_checked,
                report.objects_checked,
                report.delta_chains_checked,
                report.deltas_reconstructed
            );
            if report.is_ok() {
                println!("CAS integrity: OK");
            } else {
                for err in &report.errors {
                    eprintln!("  ERROR: {err}");
                }
                bail!(
                    "CAS verification failed with {} error(s)",
                    report.errors.len()
                );
            }
        }
        CasCommands::Gc {
            store: store_path,
            progress_json,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            let mut structured = make_maintenance_progress_reporter();
            let report = gc_with_progress(&store, |phase, completed, total| {
                if progress_json {
                    structured(&format!("gc.{phase}"), completed, total);
                }
            })?;
            println!(
                "GC complete: {} live trees, {} live recipes, {} live objects; removed {} recipes and {} objects ({} reclaimed).",
                report.live_trees,
                report.live_recipes,
                report.live_objects,
                report.removed_recipes,
                report.removed_objects,
                fmt_bytes(report.reclaimed_bytes)
            );
        }
        CasCommands::Repack {
            store: store_path,
            max_depth,
            level,
            dry_run,
            no_gc,
            snapshots_stdin,
            progress_json,
        } => {
            let start = Instant::now();
            let snapshots: Option<Vec<String>> = if snapshots_stdin {
                Some(match input { Some(input) => serde_json::from_str(input)?, None => serde_json::from_reader(std::io::stdin().lock())? })
            } else {
                None
            };
            let store = LocalCasStore::open(&store_path)?;
            let cfg = RepackConfig {
                max_delta_depth: max_depth,
                zstd_level: level,
                dry_run,
                run_gc: !no_gc,
                ..Default::default()
            };
            let is_tty = std::io::stdout().is_terminal();
            let mut last_pct: usize = usize::MAX;
            let mut last_phase = String::new();
            let mut structured = make_maintenance_progress_reporter();
            let mut report_update = |phase: &str, done, total| {
                if progress_json {
                    if phase == "gc" {
                        return;
                    }
                    let phase = if let Some(index) = phase.strip_prefix("index.") {
                        format!("repack.{index}")
                    } else if phase.starts_with("gc.") {
                        phase.to_string()
                    } else {
                        format!("repack.{phase}")
                    };
                    let unknown = phase.contains("scan_") || phase.ends_with("clean_temporary");
                    structured(&phase, done, if unknown { None } else { Some(total) });
                    return;
                }
                let pct = if total == 0 {
                    100
                } else {
                    (done * 100) / total
                };
                if phase != last_phase || pct != last_pct {
                    last_phase = phase.to_string();
                    last_pct = pct;
                    if is_tty {
                        print!("\rRepack [{phase}] {done}/{total} ({pct}%)   ");
                        let _ = std::io::stdout().flush();
                    } else {
                        println!("Repack [{phase}] {done}/{total} ({pct}%)");
                    }
                }
            };
            let report = match snapshots {
                Some(hashes) => {
                    repack_snapshots_with_progress(&store, &cfg, &hashes, &mut report_update)?
                }
                None => repack_with_progress(&store, &cfg, &mut report_update)?,
            };
            if is_tty {
                println!();
            }
            println!(
                "Repack {}in {:.2}s: inspected {} recipes, flattened {} chains ({} promoted to whole), re-delta'd {} recipes, estimated savings {}, GC reclaimed {}.",
                if report.dry_run { "(dry-run) " } else { "" },
                start.elapsed().as_secs_f64(),
                report.recipes_inspected,
                report.chains_flattened,
                report.recipes_promoted_to_whole,
                report.recipes_redeltaed,
                fmt_bytes(report.estimated_bytes_saved),
                fmt_bytes(report.gc_reclaimed_bytes)
            );
        }
        CasCommands::DeleteSnapshot {
            tree_hash,
            store: store_path,
        } => {
            let store = LocalCasStore::open(&store_path)?;
            let removed = store.delete_snapshot(&tree_hash)?;
            if removed {
                println!("Deleted snapshot {tree_hash}");
            } else {
                println!("Snapshot {tree_hash} was not present in store");
            }
        }
        CasCommands::Stats { store: store_path } => {
            let store = LocalCasStore::open(&store_path)?;
            let s = cas_stats(&store)?;
            let ratio = if s.total_logical_raw_bytes > 0 {
                s.total_stored_object_bytes as f64 / s.total_logical_raw_bytes as f64 * 100.0
            } else {
                0.0
            };
            println!(
                "Snapshots: {} | Tracks: {} | Tags: {}",
                s.snapshot_count, s.track_count, s.tag_count
            );
            println!(
                "Logical raw total : {}",
                fmt_bytes(s.total_logical_raw_bytes)
            );
            println!(
                "Stored CAS objects: {} ({} objects, {:.1}% of logical raw)",
                fmt_bytes(s.total_stored_object_bytes),
                s.object_count,
                ratio
            );
            println!(
                "Unique recipes    : {} ({} whole, {} chunked, {} delta)",
                s.recipe_count, s.whole_recipes, s.chunked_recipes, s.delta_recipes
            );
        }
    }
    Ok(())
}

// JSON preserves whitespace/newlines and EOF terminates the private password pipe.
fn read_archive_password(input: impl Read) -> Result<String> {
    let mut encoded = Vec::new();
    input.take(32769).read_to_end(&mut encoded)?;
    if encoded.len() > 32768 {
        bail!("Archive password input is too large");
    }
    let value: String = serde_json::from_slice(&encoded)
        .map_err(|_| anyhow::anyhow!("Archive password stdin must contain a JSON string"))?;
    if value.len() > 4096 {
        bail!("Archive password must be at most 4096 UTF-8 bytes");
    }
    Ok(value)
}
#[cfg(test)]
mod password_tests {
    use super::*;
    #[test]
    fn password_pipe_preserves_whitespace_and_rejects_invalid_input() {
        let key = " space \n ü ";
        assert_eq!(
            read_archive_password(serde_json::to_string(key).unwrap().as_bytes()).unwrap(),
            key
        );
        assert!(read_archive_password(b"{}".as_slice()).is_err());
        assert!(read_archive_password(vec![b'x'; 32769].as_slice()).is_err());
        assert!(
            read_archive_password(serde_json::to_string(&"x".repeat(4097)).unwrap().as_bytes())
                .is_err()
        );
    }
}

#[cfg(test)]
mod storage_generation_tests {
    use super::*;

    #[test]
    fn unavailable_generation_tracking_prevents_an_untracked_mutation() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("store");
        let store = LocalCasStore::open(&root).unwrap();
        let object = store.put_object(b"keep until tracked cleanup is possible", None).unwrap();
        // A directory at the sidecar path makes atomic marker replacement fail.
        std::fs::create_dir(root.join(".storage-generation.json")).unwrap();
        assert!(run_cas_command(CasCommands::Gc {
            store: root.clone(),
            progress_json: false,
        })
        .is_err());
        assert!(store.object_path(&object.hash).unwrap().exists());
    }

    #[test]
    fn readonly_commands_preserve_generation_and_failed_writes_finish_it() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("store");
        let store = LocalCasStore::open(&root).unwrap();
        store.mark_storage_generation(false).unwrap();
        let marker = root.join(".storage-generation.json");
        let before = std::fs::read(&marker).unwrap();
        run_cas_command(CasCommands::List {
            store: root.clone(),
        })
        .unwrap();
        assert_eq!(std::fs::read(&marker).unwrap(), before);
        std::fs::write(root.join("refs.json"), b"invalid").unwrap();
        assert!(
            run_cas_command(CasCommands::Gc {
                store: root.clone(),
                progress_json: false
            })
            .is_err()
        );
        let after = std::fs::read(&marker).unwrap();
        assert_ne!(before, after);
        let value: serde_json::Value = serde_json::from_slice(&after).unwrap();
        assert_eq!(value["active"], false);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
