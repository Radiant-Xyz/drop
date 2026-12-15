use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use database::{
    DownloadType, DownloadableMetadata, GameDownloadStatus, GameVersion, borrow_db_checked,
    borrow_db_mut_checked,
    db::DATA_ROOT_DIR,
    models::data::{ApplicationTransientStatus, InstalledGameType, LaunchConfiguration},
    platform::Platform,
};
use droplet_types::{CAS_TREE_FORMAT, DeltaAlgo, FileRecipe, FileRecipeRecord, TreeManifest};
use remote::{
    auth::generate_authorization_header,
    requests::generate_url,
    utils::DROP_CLIENT_ASYNC,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;
use walkdir::WalkDir;

const OBJECT_MAGIC: &[u8; 4] = b"DCAS";
const OBJECT_VERSION: u8 = 1;
const ENCODING_RAW: u8 = 0;
const ENCODING_ZSTD: u8 = 1;
const HEADER_LEN: usize = 8;
const MAX_DELTA_DEPTH: u8 = 16;

const STAGING_DIR_NAME: &str = ".drop-cas-staging";
const INSTALLED_TREE_FILE: &str = ".drop-cas-tree.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasSnapshotInfo {
    pub tree_hash: String,
    pub source_name: Option<String>,
    pub total_size: u64,
    pub file_count: usize,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasTrackInfo {
    pub name: String,
    pub head_tree_hash: String,
    #[serde(default)]
    pub is_default: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasTagInfo {
    pub name: String,
    pub tree_hash: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasLaunchInfo {
    pub launch_id: String,
    pub name: String,
    pub command: String,
    pub platform: Platform,
    #[serde(default)]
    pub umu_id_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasLaunchProfileInfo {
    pub profile_id: String,
    pub name: String,
    pub is_default: bool,
    #[serde(default)]
    pub launches: Vec<CasLaunchInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasLaunchAssignmentInfo {
    pub ref_kind: String, // "track" | "snapshot"
    pub ref_key: String,
    pub profile_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasGameInfo {
    pub snapshots: Vec<CasSnapshotInfo>,
    pub tracks: Vec<CasTrackInfo>,
    pub tags: Vec<CasTagInfo>,
    #[serde(default)]
    pub launches: Vec<CasLaunchInfo>,
    #[serde(default)]
    pub launch_profiles: Vec<CasLaunchProfileInfo>,
    #[serde(default)]
    pub launch_assignments: Vec<CasLaunchAssignmentInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CasProgressEvent {
    pub game_id: String,
    pub done: usize,
    pub total: usize,
    pub current_file: String,
    pub transferred_bytes: u64,
    pub reused_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CasPatchResult {
    pub files_total: usize,
    pub files_unchanged: usize,
    pub files_reused_locally: usize,
    pub files_written: usize,
    pub files_removed: usize,
    pub unchanged_bytes: u64,
    pub reused_local_bytes: u64,
    pub transferred_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasInstalledRecord {
    pub install_dir: String,
    pub tree_hash: String,
    pub ref_kind: String, // "track" | "tag" | "snapshot"
    pub ref_name: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasQueueEntry {
    pub meta: DownloadableMetadata,
    pub status: String,
    pub dl_progress: Option<f64>,
    pub dl_current: u64,
    pub dl_max: u64,
    pub disk_progress: Option<f64>,
    pub disk_current: u64,
    pub disk_max: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CasStatsPayload {
    pub speed: f64,
    pub time: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CasGameStateResponse {
    pub installed: Option<CasInstalledRecord>,
    pub active: Option<CasQueueEntry>,
    pub last_error: Option<String>,
}

struct CasActiveDownload {
    cancel: Arc<AtomicBool>,
    entry: CasQueueEntry,
    started_at: Instant,
    last_emit: Instant,
    phase_base_bytes: u64,
    is_checking: bool,
}

static CAS_ACTIVE_DOWNLOADS: LazyLock<Mutex<HashMap<String, CasActiveDownload>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static CAS_LAST_ERRORS: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CasPendingDownload {
    game_id: String,
    game_name: String,
    tree_hash: String,
    ref_kind: String,
    ref_name: String,
    dest_dir: String,
}

fn cas_pending_path() -> PathBuf {
    DATA_ROOT_DIR.join("cas_pending.json")
}

fn load_cas_pending() -> HashMap<String, CasPendingDownload> {
    let path = cas_pending_path();
    let Ok(bytes) = fs::read(&path) else {
        return HashMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_cas_pending(map: &HashMap<String, CasPendingDownload>) -> Result<()> {
    let path = cas_pending_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(map)?)?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

fn record_cas_pending(pending: CasPendingDownload) {
    let mut map = load_cas_pending();
    map.insert(pending.game_id.clone(), pending);
    let _ = save_cas_pending(&map);
}

fn remove_cas_pending(game_id: &str) {
    let mut map = load_cas_pending();
    if map.remove(game_id).is_some() {
        let _ = save_cas_pending(&map);
    }
}

pub fn resume_pending_cas_downloads(app_handle: AppHandle) {
    let pending = load_cas_pending();
    for item in pending.into_values() {
        log::info!(
            "Auto-resuming pending CAS download for {} ({})",
            item.game_name,
            item.game_id
        );
        spawn_cas_download(
            app_handle.clone(),
            item.game_id,
            item.game_name,
            item.tree_hash,
            item.ref_kind,
            item.ref_name,
            PathBuf::from(item.dest_dir),
        );
    }
}

fn cas_installs_path() -> PathBuf {
    DATA_ROOT_DIR.join("cas_installs.json")
}

fn load_cas_installs() -> HashMap<String, CasInstalledRecord> {
    let path = cas_installs_path();
    let Ok(bytes) = fs::read(&path) else {
        return HashMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_cas_installs(map: &HashMap<String, CasInstalledRecord>) -> Result<()> {
    let path = cas_installs_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(map)?)?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

fn sanitize_dir_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "game".to_string()
    } else {
        trimmed.to_string()
    }
}

fn current_cas_queue_entries() -> Vec<CasQueueEntry> {
    let guard = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.values().map(|d| d.entry.clone()).collect()
}

fn emit_cas_queue(app: &AppHandle, speed: f64, eta_secs: f64) {
    let entries = current_cas_queue_entries();
    let _ = app.emit("cas/queue", &entries);
    if !entries.is_empty() {
        let _ = app.emit(
            "update_stats",
            CasStatsPayload {
                speed,
                time: eta_secs,
            },
        );
    } else {
        let _ = app.emit("update_stats", CasStatsPayload { speed: 0.0, time: 0.0 });
    }
}

fn cas_version_id(game_id: &str) -> String {
    format!("cas:{game_id}")
}

/// Resolve the effective launch list for a specific installed CAS snapshot:
/// 1. Profile lookup: Snapshot assignment -> Track assignment -> Default profile.
/// 2. Executable existence filter: keep entries whose target file exists in
///    `rec.install_dir`, keeping the highest-priority existing entry per
///    `(label, platform)`. Falls back to the unfiltered list if none match on disk.
fn resolve_launches_for_install(
    rec: &CasInstalledRecord,
    info: &CasGameInfo,
) -> Vec<CasLaunchInfo> {
    let raw: &[CasLaunchInfo] = if !info.launch_profiles.is_empty() {
        let assigned_profile_id = info
            .launch_assignments
            .iter()
            .find(|a| a.ref_kind == "snapshot" && a.ref_key == rec.tree_hash)
            .or_else(|| {
                if rec.ref_kind == "track" {
                    info.launch_assignments
                        .iter()
                        .find(|a| a.ref_kind == "track" && a.ref_key == rec.ref_name)
                } else {
                    None
                }
            })
            .map(|a| a.profile_id.as_str());

        let profile = assigned_profile_id
            .and_then(|pid| info.launch_profiles.iter().find(|p| p.profile_id == pid))
            .or_else(|| info.launch_profiles.iter().find(|p| p.is_default))
            .or_else(|| info.launch_profiles.first());

        profile.map(|p| p.launches.as_slice()).unwrap_or(&[])
    } else {
        info.launches.as_slice()
    };

    if raw.is_empty() {
        return Vec::new();
    }

    let install_root = Path::new(&rec.install_dir);
    let mut existing: Vec<CasLaunchInfo> = Vec::new();
    let mut seen_keys: HashSet<(String, Platform)> = HashSet::new();

    for l in raw {
        let candidate_path = install_root.join(&l.command);
        if candidate_path.is_file() {
            let key = (l.name.to_ascii_lowercase(), l.platform);
            if seen_keys.insert(key) {
                existing.push(l.clone());
            }
        }
    }

    if !existing.is_empty() {
        existing
    } else {
        raw.to_vec()
    }
}

fn pick_target_platform(launches: &[LaunchConfiguration]) -> Platform {
    #[cfg(target_os = "windows")]
    let host = Platform::Windows;
    #[cfg(target_os = "macos")]
    let host = Platform::macOS;
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let host = Platform::Linux;

    if launches.iter().any(|l| l.platform == host) {
        return host;
    }
    if launches.iter().any(|l| l.platform == Platform::Windows) {
        return Platform::Windows;
    }
    launches.first().map(|l| l.platform).unwrap_or(host)
}

#[derive(Clone, Serialize)]
struct GameStatusEventPayload {
    status: (
        Option<GameDownloadStatus>,
        Option<ApplicationTransientStatus>,
    ),
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<GameVersion>,
}

fn sync_cas_game_status(
    app: &AppHandle,
    game_id: &str,
    status: GameDownloadStatus,
    version: Option<GameVersion>,
) {
    {
        let mut db = borrow_db_mut_checked();
        db.applications
            .game_statuses
            .insert(game_id.to_string(), status.clone());
    }
    let _ = app.emit(
        &format!("update_game/{game_id}"),
        GameStatusEventPayload {
            status: (Some(status), None),
            version,
        },
    );
}

fn emit_cas_transient_status(
    app: &AppHandle,
    game_id: &str,
    transient: ApplicationTransientStatus,
) {
    let _ = app.emit(
        &format!("update_game/{game_id}"),
        GameStatusEventPayload {
            status: (None, Some(transient)),
            version: None,
        },
    );
}

fn upsert_cas_game_version_in_db(
    game_id: &str,
    rec: &CasInstalledRecord,
    launches_override: Option<&[CasLaunchInfo]>,
    update_available_override: Option<bool>,
    enable_updates_override: Option<bool>,
) -> (GameDownloadStatus, GameVersion) {
    let version_id = cas_version_id(game_id);
    let mut db = borrow_db_mut_checked();

    let existing_version = db.applications.game_versions.get(&version_id).cloned();
    let mut user_configuration = existing_version
        .as_ref()
        .map(|v| v.user_configuration.clone())
        .unwrap_or_else(|| {
            let mut cfg = database::models::data::UserConfiguration::default();
            cfg.enable_updates = rec.ref_kind == "track";
            cfg
        });
    if let Some(enable) = enable_updates_override {
        user_configuration.enable_updates = enable;
    }

    let launches: Vec<LaunchConfiguration> = match launches_override {
        Some(list) => list
            .iter()
            .map(|l| LaunchConfiguration {
                launch_id: l.launch_id.clone(),
                name: l.name.clone(),
                command: l.command.clone(),
                platform: l.platform,
                umu_id_override: l.umu_id_override.clone(),
                emulator: None,
            })
            .collect(),
        None => existing_version
            .as_ref()
            .map(|v| v.launches.clone())
            .unwrap_or_default(),
    };

    let target_platform = pick_target_platform(&launches);
    let game_version = GameVersion {
        game_id: game_id.to_string(),
        version_id: version_id.clone(),
        display_name: Some(rec.ref_name.clone()),
        version_path: rec.tree_hash.clone(),
        only_setup: false,
        version_index: 0,
        delta: false,
        user_configuration,
        launches,
        setups: Vec::new(),
    };

    let prev_update_available = match db.applications.game_statuses.get(game_id) {
        Some(GameDownloadStatus::Installed {
            update_available, ..
        }) => *update_available,
        _ => false,
    };

    let effective_update_available = if game_version.user_configuration.enable_updates {
        update_available_override.unwrap_or(prev_update_available)
    } else {
        false
    };

    let status = GameDownloadStatus::Installed {
        install_type: InstalledGameType::Installed,
        version_id: version_id.clone(),
        install_dir: rec.install_dir.clone(),
        update_available: effective_update_available,
    };

    db.applications
        .game_versions
        .insert(version_id.clone(), game_version.clone());
    db.applications.installed_game_version.insert(
        game_id.to_string(),
        DownloadableMetadata::new(
            game_id.to_string(),
            version_id,
            target_platform,
            DownloadType::Game,
        ),
    );
    db.applications
        .game_statuses
        .insert(game_id.to_string(), status.clone());

    (status, game_version)
}

fn restore_persisted_cas_status(app: &AppHandle, game_id: &str) {
    let installs = load_cas_installs();
    match installs.get(game_id) {
        Some(rec) if Path::new(&rec.install_dir).exists() => {
            let (status, gv) = upsert_cas_game_version_in_db(game_id, rec, None, None, None);
            sync_cas_game_status(app, game_id, status, Some(gv));
        }
        _ => {
            sync_cas_game_status(app, game_id, GameDownloadStatus::Remote {}, None);
        }
    }
}

/// Sync all CAS-installed games from `cas_installs.json` into Drop's main
/// `applications.game_statuses`, `game_versions`, and `installed_game_version`
/// maps on startup so the sidebar, `GameOptionsModal`, `PROCESS_MANAGER`,
/// offline mode, and collections all work natively.
pub fn sync_all_cas_statuses_on_startup() {
    let mut installs = load_cas_installs();
    let mut dirty = false;

    let mut missing = Vec::new();
    for (game_id, rec) in &installs {
        if Path::new(&rec.install_dir).exists() {
            let _ = upsert_cas_game_version_in_db(game_id, rec, None, None, None);
        } else {
            missing.push(game_id.clone());
        }
    }

    if !missing.is_empty() {
        let mut db = borrow_db_mut_checked();
        for game_id in missing {
            installs.remove(&game_id);
            db.applications
                .game_statuses
                .insert(game_id.clone(), GameDownloadStatus::Remote {});
            db.applications.installed_game_version.remove(&game_id);
            db.applications
                .game_versions
                .remove(&cas_version_id(&game_id));
            dirty = true;
        }
    }

    if dirty {
        let _ = save_cas_installs(&installs);
    }
}

fn emit_cas_game_state(app: &AppHandle, game_id: &str) {
    let state = build_cas_game_state(game_id);
    let _ = app.emit(&format!("cas/state/{game_id}"), state);
}

fn build_cas_game_state(game_id: &str) -> CasGameStateResponse {
    let mut installs = load_cas_installs();
    let installed = match installs.get(game_id).cloned() {
        Some(rec) if Path::new(&rec.install_dir).exists() => Some(rec),
        Some(_) => {
            installs.remove(game_id);
            let _ = save_cas_installs(&installs);
            None
        }
        None => None,
    };
    let active = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(game_id)
        .map(|d| d.entry.clone());
    let last_error = CAS_LAST_ERRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(game_id)
        .cloned();
    CasGameStateResponse {
        installed,
        active,
        last_error,
    }
}

pub fn cancel_cas_download(game_id: &str) -> bool {
    let guard = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(active) = guard.get(game_id) {
        active.cancel.store(true, Ordering::Relaxed);
        return true;
    }
    false
}

#[tauri::command]
pub fn get_cas_install_state(game_id: String) -> CasGameStateResponse {
    build_cas_game_state(&game_id)
}

#[tauri::command]
pub fn get_cas_queue() -> Vec<CasQueueEntry> {
    current_cas_queue_entries()
}

#[tauri::command]
pub async fn start_cas_download(
    app_handle: AppHandle,
    game_id: String,
    game_name: String,
    tree_hash: String,
    ref_kind: String,
    ref_name: String,
    install_dir_index: Option<usize>,
) -> Result<(), String> {
    {
        let guard = CAS_ACTIVE_DOWNLOADS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(&game_id) {
            return Ok(());
        }
    }

    let installs = load_cas_installs();
    let dest_dir = if let Some(existing) = installs.get(&game_id)
        && Path::new(&existing.install_dir).exists()
    {
        PathBuf::from(&existing.install_dir)
    } else if let Some(pending) = load_cas_pending().get(&game_id) {
        PathBuf::from(&pending.dest_dir)
    } else {
        let base_dirs = {
            let lock = borrow_db_checked();
            lock.applications.install_dirs.clone()
        };
        let idx = install_dir_index.unwrap_or(0);
        let base = base_dirs
            .get(idx)
            .or_else(|| base_dirs.first())
            .ok_or_else(|| {
                "No install directory configured. Add one in Settings → Downloads.".to_string()
            })?;
        base.join(sanitize_dir_name(&game_name))
    };

    spawn_cas_download(
        app_handle,
        game_id,
        game_name,
        tree_hash,
        ref_kind,
        ref_name,
        dest_dir,
    );
    Ok(())
}

fn spawn_cas_download(
    app_handle: AppHandle,
    game_id: String,
    game_name: String,
    tree_hash: String,
    ref_kind: String,
    ref_name: String,
    dest_dir: PathBuf,
) {
    let dest_str = dest_dir.to_string_lossy().to_string();
    record_cas_pending(CasPendingDownload {
        game_id: game_id.clone(),
        game_name,
        tree_hash: tree_hash.clone(),
        ref_kind: ref_kind.clone(),
        ref_name: ref_name.clone(),
        dest_dir: dest_str.clone(),
    });

    let cancel = Arc::new(AtomicBool::new(false));
    let meta = DownloadableMetadata::new(
        game_id.clone(),
        tree_hash.clone(),
        Platform::HOST,
        DownloadType::Game,
    );
    let initial_entry = CasQueueEntry {
        meta,
        status: "Preparing".to_string(),
        dl_progress: Some(0.0),
        dl_current: 0,
        dl_max: 0,
        disk_progress: Some(0.0),
        disk_current: 0,
        disk_max: 0,
    };

    {
        let mut errs = CAS_LAST_ERRORS.lock().unwrap_or_else(|e| e.into_inner());
        errs.remove(&game_id);
    }
    {
        let mut guard = CAS_ACTIVE_DOWNLOADS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(&game_id) {
            return;
        }
        guard.insert(
            game_id.clone(),
            CasActiveDownload {
                cancel: cancel.clone(),
                entry: initial_entry,
                started_at: Instant::now(),
                last_emit: Instant::now() - Duration::from_secs(1),
                phase_base_bytes: 0,
                is_checking: true,
            },
        );
    }

    emit_cas_queue(&app_handle, 0.0, 0.0);
    emit_cas_game_state(&app_handle, &game_id);

    let was_installed = load_cas_installs()
        .get(&game_id)
        .is_some_and(|r| Path::new(&r.install_dir).exists());
    emit_cas_transient_status(
        &app_handle,
        &game_id,
        if was_installed {
            ApplicationTransientStatus::Updating {
                version_id: tree_hash.clone(),
            }
        } else {
            ApplicationTransientStatus::Downloading {
                version_id: tree_hash.clone(),
            }
        },
    );

    tokio::spawn(async move {
        let res = cas_patch_game_inner(
            &app_handle,
            &game_id,
            &tree_hash,
            &dest_dir,
            Some(cancel.clone()),
        )
        .await;

        {
            let mut guard = CAS_ACTIVE_DOWNLOADS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.remove(&game_id);
        }

        match res {
            Ok(_) => {
                remove_cas_pending(&game_id);
                let mut installs = load_cas_installs();
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let rec = CasInstalledRecord {
                    install_dir: dest_str.clone(),
                    tree_hash: tree_hash.clone(),
                    ref_kind,
                    ref_name,
                    updated_at: now,
                };
                installs.insert(game_id.clone(), rec.clone());
                let _ = save_cas_installs(&installs);

                let server_launches = fetch_cas_game_info_inner(&game_id)
                    .await
                    .ok()
                    .map(|info| resolve_launches_for_install(&rec, &info));
                let (status, gv) = upsert_cas_game_version_in_db(
                    &game_id,
                    &rec,
                    server_launches.as_deref(),
                    Some(false),
                    Some(rec.ref_kind == "track"),
                );
                sync_cas_game_status(&app_handle, &game_id, status, Some(gv));
            }
            Err(err) => {
                if cancel.load(Ordering::Relaxed) {
                    // Explicit user cancel: discard pending record and staging dir
                    remove_cas_pending(&game_id);
                    let _ = fs::remove_dir_all(dest_dir.join(STAGING_DIR_NAME));
                } else {
                    // Transient error / disconnect: keep staging dir intact for resume!
                    log::error!("CAS download failed for {game_id}: {err:?}");
                    let mut errs = CAS_LAST_ERRORS.lock().unwrap_or_else(|e| e.into_inner());
                    errs.insert(game_id.clone(), format!("{err:#}"));
                }
                restore_persisted_cas_status(&app_handle, &game_id);
            }
        }

        emit_cas_queue(&app_handle, 0.0, 0.0);
        emit_cas_game_state(&app_handle, &game_id);
    });
}

#[tauri::command]
pub async fn uninstall_cas_game(app_handle: AppHandle, game_id: String) -> Result<(), String> {
    cancel_cas_download(&game_id);
    remove_cas_pending(&game_id);
    let mut installs = load_cas_installs();
    if let Some(rec) = installs.remove(&game_id) {
        let p = PathBuf::from(&rec.install_dir);
        if p.exists() {
            fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
        }
        save_cas_installs(&installs).map_err(|e| e.to_string())?;
    }
    {
        let mut db = borrow_db_mut_checked();
        db.applications.installed_game_version.remove(&game_id);
        db.applications
            .game_versions
            .remove(&cas_version_id(&game_id));
    }
    sync_cas_game_status(&app_handle, &game_id, GameDownloadStatus::Remote {}, None);
    emit_cas_game_state(&app_handle, &game_id);
    Ok(())
}

#[tauri::command]
pub fn open_cas_install_dir(app_handle: AppHandle, game_id: String) -> Result<(), String> {
    let installs = load_cas_installs();
    let rec = installs
        .get(&game_id)
        .ok_or_else(|| "Game is not installed".to_string())?;
    app_handle
        .opener()
        .open_path(&rec.install_dir, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Check if a CAS-installed game following a track has a newer snapshot on the
/// server, updating `db.applications.game_statuses[game_id].update_available`
/// and emitting `update_game/<game_id>` if it changed.
pub async fn check_cas_game_update(
    app_handle: &AppHandle,
    game_id: &str,
) -> Result<()> {
    let installs = load_cas_installs();
    let Some(rec) = installs.get(game_id) else {
        return Ok(());
    };
    if rec.ref_kind != "track" || !Path::new(&rec.install_dir).exists() {
        return Ok(());
    }

    let info = fetch_cas_game_info_inner(game_id).await?;
    let next_update_available = info
        .tracks
        .iter()
        .find(|t| t.name == rec.ref_name)
        .is_some_and(|t| t.head_tree_hash != rec.tree_hash);

    let resolved_launches = resolve_launches_for_install(rec, &info);
    let (status, gv) = upsert_cas_game_version_in_db(
        game_id,
        rec,
        Some(&resolved_launches),
        Some(next_update_available),
        None,
    );
    sync_cas_game_status(app_handle, game_id, status, Some(gv));
    emit_cas_game_state(app_handle, game_id);
    Ok(())
}

/// Check all CAS-installed track-following games for updates (used by the
/// periodic background scheduler as a fallback to live SSE notifications).
pub async fn check_all_cas_game_updates(app_handle: &AppHandle) {
    let game_ids: Vec<String> = load_cas_installs()
        .into_iter()
        .filter(|(_, rec)| rec.ref_kind == "track" && Path::new(&rec.install_dir).exists())
        .map(|(id, _)| id)
        .collect();

    for game_id in game_ids {
        if let Err(err) = check_cas_game_update(app_handle, &game_id).await {
            log::warn!("CAS update check failed for {game_id}: {err:?}");
        }
    }
}

#[tauri::command]
pub async fn fetch_cas_game_info(
    app_handle: AppHandle,
    game_id: String,
) -> Result<CasGameInfo, String> {
    let info = fetch_cas_game_info_inner(&game_id)
        .await
        .map_err(|e| e.to_string())?;

    // If this CAS game is installed locally, sync the server's configured
    // launches and track update status into Drop's native `drop.db` so
    // `GameOptionsModal` and `PROCESS_MANAGER` always have fresh launch info.
    if let Some(rec) = load_cas_installs().get(&game_id)
        && Path::new(&rec.install_dir).exists()
    {
        let update_avail = rec.ref_kind == "track"
            && info
                .tracks
                .iter()
                .find(|t| t.name == rec.ref_name)
                .is_some_and(|t| t.head_tree_hash != rec.tree_hash);
        let resolved_launches = resolve_launches_for_install(rec, &info);
        let (status, gv) = upsert_cas_game_version_in_db(
            &game_id,
            rec,
            Some(&resolved_launches),
            Some(update_avail),
            None,
        );
        sync_cas_game_status(&app_handle, &game_id, status, Some(gv));
    }

    Ok(info)
}

async fn fetch_cas_game_info_inner(game_id: &str) -> Result<CasGameInfo> {
    let url = generate_url(&["/api/v1/cas/client/games", game_id], &[])
        .map_err(|e| anyhow!("{e:?}"))?;
    let auth = generate_authorization_header();
    let resp = DROP_CLIENT_ASYNC
        .get(url)
        .header("Authorization", auth)
        .send()
        .await?;

    // If connected to an upstream Drop server without CAS routes, return empty cleanly.
    if resp.status().as_u16() == 404 {
        return Ok(CasGameInfo::default());
    }
    if !resp.status().is_success() {
        bail!("CAS info request failed with status {}", resp.status());
    }
    Ok(resp.json::<CasGameInfo>().await?)
}

#[tauri::command]
pub async fn cas_patch_game(
    app_handle: AppHandle,
    game_id: String,
    tree_hash: String,
    install_dir: String,
) -> Result<CasPatchResult, String> {
    cas_patch_game_inner(&app_handle, &game_id, &tree_hash, Path::new(&install_dir), None)
        .await
        .map_err(|e| e.to_string())
}

fn blake3_hex(data: &[u8]) -> String {
    blake3::hash(data).to_hex().to_string()
}

fn normalize_rel_path(raw: &str) -> Result<String> {
    let replaced = raw.replace('\\', "/");
    let trimmed = replaced.trim_start_matches('/');
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        match part {
            "" | "." => continue,
            ".." => bail!("invalid relative path containing '..': {raw}"),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        bail!("empty relative path: {raw}");
    }
    Ok(parts.join("/"))
}

fn hash_file_streaming(path: &Path) -> Result<String> {
    let mut f = File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

fn is_permanent_cas_error(err: &anyhow::Error) -> bool {
    let msg = format!("{err:#}");
    msg.contains("Download cancelled")
        || msg.contains("400 ")
        || msg.contains("401 ")
        || msg.contains("403 ")
        || msg.contains("404 ")
        || msg.contains("corruption")
        || msg.contains("mismatch")
        || msg.contains("unsupported CAS tree")
}

async fn retry_cas_request<T, F, Fut>(
    app_handle: &AppHandle,
    game_id: &str,
    cancel: Option<&Arc<AtomicBool>>,
    mut op: F,
) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    const BACKOFF_SECS: &[u64] = &[1, 2, 4, 8, 15, 30];
    let mut attempt: usize = 0;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            bail!("Download cancelled");
        }
        match op().await {
            Ok(val) => {
                if attempt > 0 {
                    if let Some(active) = CAS_ACTIVE_DOWNLOADS
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get_mut(game_id)
                    {
                        active.entry.status = if active.is_checking {
                            "Checking".to_string()
                        } else {
                            "Downloading".to_string()
                        };
                    }
                    emit_cas_queue(app_handle, 0.0, 0.0);
                }
                return Ok(val);
            }
            Err(err) => {
                if is_permanent_cas_error(&err) {
                    return Err(err);
                }
                let wait_secs = BACKOFF_SECS[attempt.min(BACKOFF_SECS.len() - 1)];
                attempt = attempt.saturating_add(1);
                log::warn!(
                    "CAS transient error for {game_id} (attempt {attempt}, retrying in {wait_secs}s): {err:#}"
                );
                for remaining in (1..=wait_secs).rev() {
                    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                        bail!("Download cancelled");
                    }
                    if let Some(active) = CAS_ACTIVE_DOWNLOADS
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get_mut(game_id)
                    {
                        active.entry.status = format!("Waiting for server ({remaining}s)");
                    }
                    emit_cas_queue(app_handle, 0.0, 0.0);
                    for _ in 0..5 {
                        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                            bail!("Download cancelled");
                        }
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                }
            }
        }
    }
}

async fn fetch_tree(game_id: &str, tree_hash: &str) -> Result<TreeManifest> {
    let url = generate_url(&["/api/v1/cas/client/games", game_id, "trees", tree_hash], &[])
        .map_err(|e| anyhow!("{e:?}"))?;
    let auth = generate_authorization_header();
    let resp = DROP_CLIENT_ASYNC
        .get(url)
        .header("Authorization", auth)
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("failed to fetch CAS tree {tree_hash}: {}", resp.status());
    }
    let bytes = resp.bytes().await?;
    let actual = blake3_hex(&bytes);
    if actual != tree_hash {
        bail!("CAS tree hash mismatch: expected {tree_hash}, got {actual}");
    }
    let tree: TreeManifest = serde_json::from_slice(&bytes)?;
    if tree.format != CAS_TREE_FORMAT {
        bail!(
            "unsupported CAS tree format '{}' (expected '{CAS_TREE_FORMAT}')",
            tree.format
        );
    }
    Ok(tree)
}

async fn fetch_recipe(game_id: &str, file_hash: &str) -> Result<FileRecipeRecord> {
    let url = generate_url(
        &["/api/v1/cas/client/games", game_id, "recipes", file_hash],
        &[],
    )
    .map_err(|e| anyhow!("{e:?}"))?;
    let auth = generate_authorization_header();
    let resp = DROP_CLIENT_ASYNC
        .get(url)
        .header("Authorization", auth)
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("failed to fetch CAS recipe {file_hash}: {}", resp.status());
    }
    let rec: FileRecipeRecord = resp.json().await?;
    if rec.file_hash != file_hash {
        bail!("CAS recipe file_hash mismatch for {file_hash}");
    }
    Ok(rec)
}

const OBJECT_BATCH_SIZE: usize = 128;
const RECIPE_BATCH_SIZE: usize = 64;
const BATCH_PIPELINE_DEPTH: usize = 4;

fn decode_framed_object(framed: &[u8], object_hash: &str) -> Result<Vec<u8>> {
    if framed.len() < HEADER_LEN || &framed[0..4] != OBJECT_MAGIC || framed[4] != OBJECT_VERSION {
        bail!("invalid CAS object frame header for {object_hash}");
    }
    let payload = &framed[HEADER_LEN..];
    let raw = match framed[5] {
        ENCODING_RAW => payload.to_vec(),
        ENCODING_ZSTD => zstd::stream::decode_all(payload)
            .with_context(|| format!("zstd decode failed for {object_hash}"))?,
        other => bail!("unknown CAS object encoding {other} for {object_hash}"),
    };
    let actual = blake3_hex(&raw);
    if actual != object_hash {
        bail!("CAS object corruption for {object_hash}: got {actual}");
    }
    Ok(raw)
}

#[derive(Deserialize)]
struct RecipeBatchResponse {
    recipes: HashMap<String, FileRecipeRecord>,
}

async fn fetch_recipes_batch(
    game_id: &str,
    hashes: &[String],
) -> Result<HashMap<String, FileRecipeRecord>> {
    if hashes.is_empty() {
        return Ok(HashMap::new());
    }
    let url = generate_url(&["/api/v1/cas/client/games", game_id, "recipes", "batch"], &[])
        .map_err(|e| anyhow!("{e:?}"))?;
    let auth = generate_authorization_header();
    let resp = DROP_CLIENT_ASYNC
        .post(url)
        .header("Authorization", auth)
        .json(&serde_json::json!({ "hashes": hashes }))
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("failed to fetch CAS recipe batch: {}", resp.status());
    }
    let bytes = resp
        .bytes()
        .await
        .context("reading CAS recipe batch body")?;
    let parsed: RecipeBatchResponse = serde_json::from_slice(&bytes).with_context(|| {
        let preview = String::from_utf8_lossy(&bytes[..bytes.len().min(200)]);
        format!("parsing CAS recipe batch JSON (len={}, preview={preview:?})", bytes.len())
    })?;
    Ok(parsed.recipes)
}

async fn fetch_verified_objects_batch(
    game_id: &str,
    hashes: &[String],
) -> Result<(Vec<Vec<u8>>, u64)> {
    if hashes.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let url = generate_url(&["/api/v1/cas/client/games", game_id, "objects", "batch"], &[])
        .map_err(|e| anyhow!("{e:?}"))?;
    let auth = generate_authorization_header();
    let resp = DROP_CLIENT_ASYNC
        .post(url)
        .header("Authorization", auth)
        .json(&serde_json::json!({ "hashes": hashes }))
        .send()
        .await
        .context("sending CAS object batch request")?;
    if !resp.status().is_success() {
        bail!("failed to fetch CAS object batch: {}", resp.status());
    }
    let body = resp
        .bytes()
        .await
        .context("reading CAS object batch body")?;
    let wire_len = body.len() as u64;

    let mut out = Vec::with_capacity(hashes.len());
    let mut offset = 0usize;
    for expected_hash in hashes {
        if offset + 4 > body.len() {
            bail!("truncated CAS object batch length prefix for {expected_hash}");
        }
        let len = u32::from_le_bytes(body[offset..offset + 4].try_into().unwrap()) as usize;
        offset += 4;
        if offset + len > body.len() {
            bail!("truncated CAS object batch payload for {expected_hash}");
        }
        let raw = decode_framed_object(&body[offset..offset + len], expected_hash)?;
        offset += len;
        out.push(raw);
    }
    Ok((out, wire_len))
}

async fn fetch_verified_object(game_id: &str, object_hash: &str) -> Result<(Vec<u8>, u64)> {
    let url = generate_url(
        &["/api/v1/cas/client/games", game_id, "objects", object_hash],
        &[],
    )
    .map_err(|e| anyhow!("{e:?}"))?;
    let auth = generate_authorization_header();
    let resp = DROP_CLIENT_ASYNC
        .get(url)
        .header("Authorization", auth)
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("failed to fetch CAS object {object_hash}: {}", resp.status());
    }
    let framed = resp.bytes().await?;
    let wire_len = framed.len() as u64;
    let raw = decode_framed_object(&framed, object_hash)?;
    Ok((raw, wire_len))
}

fn decode_zstd_patch(base: &[u8], delta: &[u8]) -> Result<Vec<u8>> {
    let mut decoder = zstd::stream::read::Decoder::with_dictionary(delta, base)?;
    decoder.window_log_max(31)?;
    let mut out = Vec::new();
    decoder.read_to_end(&mut out)?;
    Ok(out)
}

async fn reconstruct_remote_file(
    game_id: &str,
    record: &FileRecipeRecord,
    local_by_hash: &HashMap<String, PathBuf>,
    depth: u8,
    visited: &mut HashSet<String>,
) -> Result<(Vec<u8>, u64, u64)> {
    if depth > MAX_DELTA_DEPTH {
        bail!("CAS delta chain exceeded max depth for {}", record.file_hash);
    }
    if !visited.insert(record.file_hash.clone()) {
        bail!("CAS delta cycle detected at {}", record.file_hash);
    }

    // Fast path: if this file already exists locally, read it directly.
    if let Some(local_path) = local_by_hash.get(&record.file_hash)
        && local_path.is_file()
        && hash_file_streaming(local_path)? == record.file_hash
    {
        let bytes = fs::read(local_path)?;
        let len = bytes.len() as u64;
        return Ok((bytes, 0, len));
    }

    let (bytes, transferred, reused) = match &record.recipe {
        FileRecipe::Whole { object, .. } => {
            let (raw, wire) = fetch_verified_object(game_id, object).await?;
            (raw, wire, 0)
        }
        FileRecipe::Chunked { chunks } => {
            let mut out = Vec::with_capacity(record.size as usize);
            let mut wire_tot = 0u64;
            for batch in chunks.chunks(OBJECT_BATCH_SIZE) {
                let hashes: Vec<String> = batch.iter().map(|c| c.object.clone()).collect();
                let (objs, wire) = fetch_verified_objects_batch(game_id, &hashes).await?;
                wire_tot += wire;
                for raw in objs {
                    out.extend_from_slice(&raw);
                }
            }
            (out, wire_tot, 0)
        }
        FileRecipe::Delta {
            algo,
            base_file_hash,
            delta_object,
            ..
        } => {
            let base_rec = fetch_recipe(game_id, base_file_hash).await?;
            let (base_bytes, base_wire, base_reused) = Box::pin(reconstruct_remote_file(
                game_id,
                &base_rec,
                local_by_hash,
                depth + 1,
                visited,
            ))
            .await?;
            let (delta_bytes, delta_wire) = fetch_verified_object(game_id, delta_object).await?;
            let target = match algo {
                DeltaAlgo::ZstdPatch => decode_zstd_patch(&base_bytes, &delta_bytes)?,
                DeltaAlgo::Hdiff => bail!("HDiffPatch decoding is not yet enabled in desktop client"),
            };
            (target, base_wire + delta_wire, base_reused)
        }
    };

    if bytes.len() as u64 != record.size || blake3_hex(&bytes) != record.file_hash {
        bail!("reconstructed file verification failed for {}", record.file_hash);
    }
    Ok((bytes, transferred, reused))
}

async fn cas_patch_game_inner(
    app_handle: &AppHandle,
    game_id: &str,
    tree_hash: &str,
    dest_dir: &Path,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<CasPatchResult> {
    let is_cancelled = || cancel.as_ref().is_some_and(|c| c.load(Ordering::Relaxed));
    if is_cancelled() {
        bail!("Download cancelled");
    }
    fs::create_dir_all(dest_dir)?;
    let staging_dir = dest_dir.join(STAGING_DIR_NAME);
    // Preserve existing verified staged files so interrupted downloads resume!
    fs::create_dir_all(&staging_dir)?;

    let target_tree = retry_cas_request(app_handle, game_id, cancel.as_ref(), || {
        fetch_tree(game_id, tree_hash)
    })
    .await?;
    let total_raw_bytes: u64 = target_tree.files.iter().map(|f| f.size).sum();

    if let Some(active) = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(game_id)
    {
        active.entry.status = "Checking".to_string();
        active.is_checking = true;
        active.started_at = Instant::now();
        active.phase_base_bytes = 0;
        active.entry.dl_max = total_raw_bytes;
        active.entry.disk_max = total_raw_bytes;
    }
    emit_cas_queue(app_handle, 0.0, 0.0);

    // Index existing local files (preferring `.drop-cas-tree.json` for fast lookup).
    let mut local_by_hash: HashMap<String, PathBuf> = HashMap::new();
    let mut local_by_path_hash: HashMap<String, String> = HashMap::new();

    if let Ok(prev_bytes) = fs::read(dest_dir.join(INSTALLED_TREE_FILE))
        && let Ok(prev_tree) = serde_json::from_slice::<TreeManifest>(&prev_bytes)
    {
        for prev in prev_tree.files {
            let full = dest_dir.join(&prev.path);
            if full.is_file()
                && fs::metadata(&full).map(|m| m.len()).unwrap_or(0) == prev.size
            {
                local_by_hash
                    .entry(prev.file_hash.clone())
                    .or_insert_with(|| full.clone());
                local_by_path_hash.insert(prev.path, prev.file_hash);
            }
        }
    }

    let total = target_tree.files.len();
    let mut stats = CasPatchResult {
        files_total: total,
        ..Default::default()
    };
    let mut staged_swaps: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
    let mut processed_bytes: u64 = 0;
    let mut done_files: usize = 0;

    let report_progress = |done: usize, current_file: &str, proc_bytes: u64, trans_bytes: u64, reused_bytes: u64, force_queue: bool| {
        let mut should_emit_queue = false;
        let mut speed = 0.0;
        let mut eta = 0.0;
        {
            let mut guard = CAS_ACTIVE_DOWNLOADS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(active) = guard.get_mut(game_id) {
                let disk_progress = if total_raw_bytes > 0 {
                    (proc_bytes as f64 / total_raw_bytes as f64).min(0.99)
                } else if total > 0 {
                    (done as f64 / total as f64).min(0.99)
                } else {
                    0.99
                };
                if active.is_checking {
                    active.entry.dl_progress = Some(disk_progress);
                    active.entry.dl_current = proc_bytes;
                    active.entry.dl_max = total_raw_bytes;
                    active.entry.disk_progress = Some(disk_progress);
                    active.entry.disk_current = proc_bytes;
                    active.entry.disk_max = total_raw_bytes;
                } else {
                    let dl_max = active.entry.dl_max.max(trans_bytes);
                    let dl_progress = if dl_max > 0 {
                        (trans_bytes as f64 / dl_max as f64).min(0.99)
                    } else {
                        disk_progress
                    };
                    active.entry.dl_progress = Some(dl_progress);
                    active.entry.dl_current = trans_bytes;
                    active.entry.dl_max = dl_max;
                    active.entry.disk_progress = Some(disk_progress);
                    active.entry.disk_current = proc_bytes;
                    active.entry.disk_max = total_raw_bytes;
                }
                let elapsed = active.started_at.elapsed().as_secs_f64().max(0.1);
                let phase_bytes = proc_bytes.saturating_sub(active.phase_base_bytes);
                let bytes_per_sec = phase_bytes as f64 / elapsed;
                let remaining = total_raw_bytes.saturating_sub(proc_bytes) as f64;
                eta = if bytes_per_sec > 1.0 { remaining / bytes_per_sec } else { 0.0 };
                // queue.vue formats `stats.speed` with `formatKilobytes(stats.speed)` (KB/s)
                speed = bytes_per_sec / 1000.0;
                if force_queue || active.last_emit.elapsed() >= Duration::from_millis(250) {
                    active.last_emit = Instant::now();
                    should_emit_queue = true;
                }
            }
        }
        if should_emit_queue {
            emit_cas_queue(app_handle, speed, eta);
        }
        let _ = app_handle.emit(
            "cas/progress",
            CasProgressEvent {
                game_id: game_id.to_string(),
                done,
                total,
                current_file: current_file.to_string(),
                transferred_bytes: trans_bytes,
                reused_bytes,
            },
        );
    };

    // Pass 1: handle unchanged & locally reusable files, collect remote files needing recipes
    struct RemoteFileWork {
        norm_path: String,
        target_path: PathBuf,
        staged_path: PathBuf,
        file_hash: String,
        size: u64,
        executable: bool,
    }
    let mut remote_work: Vec<RemoteFileWork> = Vec::new();

    for file in &target_tree.files {
        if is_cancelled() {
            bail!("Download cancelled");
        }
        let norm_path = normalize_rel_path(&file.path)?;
        let target_path = dest_dir.join(&norm_path);

        if local_by_path_hash.get(&norm_path) == Some(&file.file_hash)
            && target_path.is_file()
            && hash_file_streaming(&target_path)? == file.file_hash
        {
            stats.files_unchanged += 1;
            stats.unchanged_bytes += file.size;
            processed_bytes = processed_bytes.saturating_add(file.size);
            done_files += 1;
            report_progress(
                done_files,
                &norm_path,
                processed_bytes,
                stats.transferred_bytes,
                stats.unchanged_bytes + stats.reused_local_bytes,
                false,
            );
            continue;
        }

        let staged_path = staging_dir.join(&norm_path);
        if let Some(parent) = staged_path.parent() {
            fs::create_dir_all(parent)?;
        }

        // Resume path: if this file was already downloaded & verified in staging, reuse it!
        if staged_path.is_file()
            && fs::metadata(&staged_path).map(|m| m.len()).unwrap_or(0) == file.size
            && hash_file_streaming(&staged_path)? == file.file_hash
        {
            stats.files_reused_locally += 1;
            stats.reused_local_bytes += file.size;
            staged_swaps.push((staged_path, target_path, file.executable));
            processed_bytes = processed_bytes.saturating_add(file.size);
            done_files += 1;
            report_progress(
                done_files,
                &norm_path,
                processed_bytes,
                stats.transferred_bytes,
                stats.unchanged_bytes + stats.reused_local_bytes,
                false,
            );
            continue;
        }

        if let Some(existing) = local_by_hash.get(&file.file_hash)
            && existing.is_file()
            && hash_file_streaming(existing)? == file.file_hash
        {
            fs::copy(existing, &staged_path)?;
            stats.files_reused_locally += 1;
            stats.reused_local_bytes += file.size;
            staged_swaps.push((staged_path, target_path, file.executable));
            processed_bytes = processed_bytes.saturating_add(file.size);
            done_files += 1;
            report_progress(
                done_files,
                &norm_path,
                processed_bytes,
                stats.transferred_bytes,
                stats.unchanged_bytes + stats.reused_local_bytes,
                false,
            );
        } else {
            remote_work.push(RemoteFileWork {
                norm_path,
                target_path,
                staged_path,
                file_hash: file.file_hash.clone(),
                size: file.size,
                executable: file.executable,
            });
        }
    }

    // Transition from Checking -> Downloading with exact remaining network byte total
    let remote_total_bytes: u64 = remote_work.iter().map(|w| w.size).sum();
    if let Some(active) = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(game_id)
    {
        active.entry.status = "Downloading".to_string();
        active.is_checking = false;
        active.started_at = Instant::now();
        active.phase_base_bytes = processed_bytes;
        active.entry.dl_current = 0;
        active.entry.dl_max = remote_total_bytes;
        active.entry.dl_progress = Some(if remote_total_bytes > 0 { 0.0 } else { 0.99 });
        active.entry.disk_current = processed_bytes;
        active.entry.disk_max = total_raw_bytes;
        active.entry.disk_progress = Some(if total_raw_bytes > 0 {
            (processed_bytes as f64 / total_raw_bytes as f64).min(0.99)
        } else {
            0.99
        });
    }
    emit_cas_queue(app_handle, 0.0, 0.0);

    // Pass 2: batch-fetch all needed recipes concurrently
    let unique_hashes: Vec<String> = {
        let mut seen = HashSet::new();
        remote_work
            .iter()
            .filter_map(|w| {
                if seen.insert(w.file_hash.clone()) {
                    Some(w.file_hash.clone())
                } else {
                    None
                }
            })
            .collect()
    };

    let mut recipes: HashMap<String, FileRecipeRecord> = HashMap::with_capacity(unique_hashes.len());
    let mut recipe_batches = unique_hashes.chunks(RECIPE_BATCH_SIZE);
    let mut in_flight_recipes: VecDeque<tokio::task::JoinHandle<Result<HashMap<String, FileRecipeRecord>>>> =
        VecDeque::new();
    loop {
        if is_cancelled() {
            bail!("Download cancelled");
        }
        while in_flight_recipes.len() < BATCH_PIPELINE_DEPTH {
            let Some(batch) = recipe_batches.next() else {
                break;
            };
            let gid = game_id.to_string();
            let hashes = batch.to_vec();
            let app = app_handle.clone();
            let cancel_cl = cancel.clone();
            in_flight_recipes.push_back(tokio::spawn(async move {
                retry_cas_request(&app, &gid, cancel_cl.as_ref(), || {
                    fetch_recipes_batch(&gid, &hashes)
                })
                .await
            }));
        }
        let Some(handle) = in_flight_recipes.pop_front() else {
            break;
        };
        let map = handle.await.map_err(|e| anyhow!("{e}"))??;
        recipes.extend(map);
    }

    // Pass 3: batch-fetch all Whole files together, stream-pipeline Chunked files, decode Deltas
    let mut whole_queue: Vec<&RemoteFileWork> = Vec::new();
    let mut other_queue: Vec<&RemoteFileWork> = Vec::new();
    for w in &remote_work {
        let rec = recipes
            .get(&w.file_hash)
            .ok_or_else(|| anyhow!("missing recipe for {}", w.file_hash))?;
        if matches!(rec.recipe, FileRecipe::Whole { .. }) {
            whole_queue.push(w);
        } else {
            other_queue.push(w);
        }
    }

    // 3a: Whole files in batches of 256 objects
    for batch in whole_queue.chunks(OBJECT_BATCH_SIZE) {
        if is_cancelled() {
            bail!("Download cancelled");
        }
        let hashes: Vec<String> = batch
            .iter()
            .map(|w| match &recipes[&w.file_hash].recipe {
                FileRecipe::Whole { object, .. } => object.clone(),
                _ => unreachable!(),
            })
            .collect();
        let (objs, wire) = retry_cas_request(app_handle, game_id, cancel.as_ref(), || {
            fetch_verified_objects_batch(game_id, &hashes)
        })
        .await?;
        stats.transferred_bytes += wire;
        for (w, bytes) in batch.iter().zip(objs.into_iter()) {
            if bytes.len() as u64 != w.size || blake3_hex(&bytes) != w.file_hash {
                bail!("reconstructed file verification failed for {}", w.file_hash);
            }
            let part_path = w.staged_path.with_file_name(format!(
                ".{}.drop-part",
                w.staged_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file")
            ));
            fs::write(&part_path, &bytes)?;
            fs::rename(&part_path, &w.staged_path)?;
            stats.files_written += 1;
            staged_swaps.push((w.staged_path.clone(), w.target_path.clone(), w.executable));
            processed_bytes = processed_bytes.saturating_add(w.size);
            done_files += 1;
        }
        if let Some(last) = batch.last() {
            report_progress(
                done_files,
                &last.norm_path,
                processed_bytes,
                stats.transferred_bytes,
                stats.unchanged_bytes + stats.reused_local_bytes,
                false,
            );
        }
    }

    // 3b: Chunked (streamed + pipelined 4x256 chunks in flight) and Delta files
    for w in other_queue {
        if is_cancelled() {
            bail!("Download cancelled");
        }
        let rec = &recipes[&w.file_hash];
        match &rec.recipe {
            FileRecipe::Chunked { chunks } => {
                let part_path = w.staged_path.with_file_name(format!(
                    ".{}.drop-part",
                    w.staged_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("file")
                ));
                let mut writer = BufWriter::with_capacity(4 * 1024 * 1024, File::create(&part_path)?);
                let mut hasher = blake3::Hasher::new();
                let mut written_len = 0u64;

                let mut batch_iter = chunks.chunks(OBJECT_BATCH_SIZE);
                let mut pipeline: VecDeque<tokio::task::JoinHandle<Result<(Vec<Vec<u8>>, u64)>>> =
                    VecDeque::new();

                loop {
                    if is_cancelled() {
                        drop(writer);
                        let _ = fs::remove_file(&part_path);
                        bail!("Download cancelled");
                    }
                    while pipeline.len() < BATCH_PIPELINE_DEPTH {
                        let Some(batch) = batch_iter.next() else {
                            break;
                        };
                        let gid = game_id.to_string();
                        let hashes: Vec<String> = batch.iter().map(|c| c.object.clone()).collect();
                        let app = app_handle.clone();
                        let cancel_cl = cancel.clone();
                        pipeline.push_back(tokio::spawn(async move {
                            retry_cas_request(&app, &gid, cancel_cl.as_ref(), || {
                                fetch_verified_objects_batch(&gid, &hashes)
                            })
                            .await
                        }));
                    }
                    let Some(handle) = pipeline.pop_front() else {
                        break;
                    };
                    let (objs, wire) = handle.await.map_err(|e| anyhow!("{e}"))??;
                    stats.transferred_bytes += wire;
                    for raw in objs {
                        hasher.update(&raw);
                        writer.write_all(&raw)?;
                        let len = raw.len() as u64;
                        written_len += len;
                        processed_bytes = processed_bytes.saturating_add(len);
                    }
                    report_progress(
                        done_files,
                        &w.norm_path,
                        processed_bytes,
                        stats.transferred_bytes,
                        stats.unchanged_bytes + stats.reused_local_bytes,
                        false,
                    );
                }

                writer.flush()?;
                drop(writer);
                let actual_hash = hasher.finalize().to_hex().to_string();
                if written_len != w.size || actual_hash != w.file_hash {
                    let _ = fs::remove_file(&part_path);
                    bail!("reconstructed file verification failed for {}", w.file_hash);
                }
                fs::rename(&part_path, &w.staged_path)?;
                stats.files_written += 1;
                staged_swaps.push((w.staged_path.clone(), w.target_path.clone(), w.executable));
                done_files += 1;
                report_progress(
                    done_files,
                    &w.norm_path,
                    processed_bytes,
                    stats.transferred_bytes,
                    stats.unchanged_bytes + stats.reused_local_bytes,
                    false,
                );
            }
            FileRecipe::Delta { .. } => {
                let local_ref = &local_by_hash;
                let (bytes, wire, reused) = retry_cas_request(
                    app_handle,
                    game_id,
                    cancel.as_ref(),
                    || {
                        let mut visited = HashSet::new();
                        async move {
                            reconstruct_remote_file(
                                game_id,
                                rec,
                                local_ref,
                                0,
                                &mut visited,
                            )
                            .await
                        }
                    },
                )
                .await?;
                let part_path = w.staged_path.with_file_name(format!(
                ".{}.drop-part",
                w.staged_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file")
            ));
            fs::write(&part_path, &bytes)?;
            fs::rename(&part_path, &w.staged_path)?;
                stats.files_written += 1;
                stats.transferred_bytes += wire;
                stats.reused_local_bytes += reused;
                staged_swaps.push((w.staged_path.clone(), w.target_path.clone(), w.executable));
                processed_bytes = processed_bytes.saturating_add(w.size);
                done_files += 1;
                report_progress(
                    done_files,
                    &w.norm_path,
                    processed_bytes,
                    stats.transferred_bytes,
                    stats.unchanged_bytes + stats.reused_local_bytes,
                    false,
                );
            }
            FileRecipe::Whole { .. } => unreachable!(),
        }
    }

    report_progress(
        done_files,
        "Finalizing",
        processed_bytes,
        stats.transferred_bytes,
        stats.unchanged_bytes + stats.reused_local_bytes,
        true,
    );

    if is_cancelled() {
        bail!("Download cancelled");
    }

    if let Some(active) = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(game_id)
    {
        active.entry.status = "Finalizing".to_string();
        active.entry.dl_progress = Some(0.99);
        active.entry.disk_progress = Some(0.99);
    }
    emit_cas_queue(app_handle, 0.0, 0.0);

    // Atomic swap into install_dir
    for (staged_path, target_path, executable) in staged_swaps {
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if executable { 0o755 } else { 0o644 };
            let _ = fs::set_permissions(&staged_path, fs::Permissions::from_mode(mode));
        }
        #[cfg(not(unix))]
        let _ = executable;

        if target_path.exists() {
            fs::remove_file(&target_path)?;
        }
        fs::rename(&staged_path, &target_path)?;
    }

    // Remove stale files
    let target_paths: HashSet<String> = target_tree
        .files
        .iter()
        .filter_map(|f| normalize_rel_path(&f.path).ok())
        .collect();
    for entry in WalkDir::new(dest_dir).follow_links(false) {
        let entry = entry?;
        if !entry.file_type().is_file() {
            continue;
        }
        let rel = entry.path().strip_prefix(dest_dir)?;
        let rel_str = rel.to_string_lossy();
        if rel_str.starts_with(STAGING_DIR_NAME) || rel_str == INSTALLED_TREE_FILE {
            continue;
        }
        if let Ok(norm) = normalize_rel_path(&rel_str)
            && !target_paths.contains(&norm)
        {
            fs::remove_file(entry.path())?;
            stats.files_removed += 1;
        }
    }

    // Persist `.drop-cas-tree.json` marker and clean up staging
    let marker_tmp = staging_dir.join(INSTALLED_TREE_FILE);
    fs::write(&marker_tmp, serde_json::to_vec(&target_tree)?)?;
    fs::rename(&marker_tmp, dest_dir.join(INSTALLED_TREE_FILE))?;
    let _ = fs::remove_dir_all(&staging_dir);

    Ok(stats)
}
