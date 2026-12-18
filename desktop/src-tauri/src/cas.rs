use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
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
    pub files_backed_up: usize,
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
    pub player_backups_available: bool,
}

const SPEED_WINDOW: Duration = Duration::from_secs(4);

fn compute_rolling_speed(
    samples: &mut VecDeque<(Instant, u64)>,
    now: Instant,
    phase_bytes: u64,
    phase_started: Instant,
) -> f64 {
    if samples.back().is_none_or(|(prev_t, prev_b)| {
        phase_bytes != *prev_b || now.saturating_duration_since(*prev_t) >= Duration::from_millis(250)
    }) {
        samples.push_back((now, phase_bytes));
    }
    while samples.len() > 2
        && samples
            .front()
            .is_some_and(|(t, _)| now.saturating_duration_since(*t) > SPEED_WINDOW)
    {
        samples.pop_front();
    }
    if let (Some((oldest_t, oldest_b)), Some((newest_t, newest_b))) =
        (samples.front(), samples.back())
    {
        let dt = newest_t.saturating_duration_since(*oldest_t).as_secs_f64();
        if dt >= 0.25 {
            return newest_b.saturating_sub(*oldest_b) as f64 / dt;
        }
    }
    let elapsed = now
        .saturating_duration_since(phase_started)
        .as_secs_f64()
        .max(0.1);
    phase_bytes as f64 / elapsed
}

struct CasActiveDownload {
    cancel: Arc<AtomicBool>,
    entry: CasQueueEntry,
    started_at: Instant,
    last_emit: Instant,
    phase_base_bytes: u64,
    speed_samples: VecDeque<(Instant, u64)>,
    is_checking: bool,
    completed: tokio::sync::watch::Receiver<bool>,
}

static CAS_ACTIVE_DOWNLOADS: LazyLock<Mutex<HashMap<String, CasActiveDownload>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static CAS_UNINSTALLING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

struct UninstallGuard(String);
impl Drop for UninstallGuard {
    fn drop(&mut self) { CAS_UNINSTALLING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0); }
}

fn reserve_cas_destination(game_id: &str, path: &Path) -> Result<cas_install::InstallationLease> {
    let installs = load_cas_installs()?;
    let pending = load_cas_pending()?;
    let canonical = fs::canonicalize(path).ok();
    if let Some(target) = &canonical {
        let application_data = fs::canonicalize(DATA_ROOT_DIR.as_path())?;
        if application_data.starts_with(target) { bail!("The installation must not contain Drop's application data"); }
    }
    let shared = |other: &str| {
        let other = Path::new(other);
        other.starts_with(path) || path.starts_with(other) || canonical.as_ref().is_some_and(|target| fs::canonicalize(other).is_ok_and(|candidate| candidate.starts_with(target) || target.starts_with(candidate)))
    };
    if installs.iter().any(|(id, rec)| id != game_id && shared(&rec.install_dir)) || pending.iter().any(|(id, rec)| id != game_id && shared(&rec.dest_dir)) {
        bail!("This installation directory is also registered to another game; its files were preserved");
    }
    if borrow_db_checked().applications.game_statuses.iter().any(|(id, status)| {
        id != game_id && matches!(status, GameDownloadStatus::Installed { install_dir, .. } if shared(install_dir))
    }) { bail!("This directory is registered to another installed game"); }
    let previous = installs.get(game_id).map(|rec| rec.tree_hash.as_str());
    cas_install::InstallationLease::acquire(path, game_id, previous, pending.contains_key(game_id))
}

fn clear_cas_transient(game_id: &str, uninstall: bool) {
    let mut db = borrow_db_mut_checked();
    db.applications.transient_statuses.retain(|meta, status| {
        meta.id != game_id || meta.version != cas_version_id(game_id) || matches!(status, ApplicationTransientStatus::Running {}) || (!uninstall && matches!(status, ApplicationTransientStatus::Uninstalling {}))
    });
}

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
    #[serde(default)]
    conflict_policy: cas_install::ConflictPolicy,
}

fn cas_pending_path() -> PathBuf {
    DATA_ROOT_DIR.join("cas_pending.json")
}

fn load_cas_pending() -> Result<HashMap<String, CasPendingDownload>> {
    cas_install::read_state(&cas_pending_path())
}

fn record_cas_pending(pending: CasPendingDownload) -> Result<()> {
    cas_install::update_state::<HashMap<String, CasPendingDownload>, _>(&cas_pending_path(), |map| {
        map.insert(pending.game_id.clone(), pending); Ok(())
    })
}

fn remove_cas_pending(game_id: &str) -> Result<()> {
    cas_install::update_state::<HashMap<String, CasPendingDownload>, _>(&cas_pending_path(), |map| {
        map.remove(game_id); Ok(())
    })
}

pub fn resume_pending_cas_downloads(app_handle: AppHandle) {
    let pending = match load_cas_pending() { Ok(pending) => pending, Err(error) => { log::error!("Cannot resume CAS downloads: {error:#}"); return; } };
    for item in pending.into_values() {
        log::info!(
            "Auto-resuming pending CAS download for {} ({})",
            item.game_name,
            item.game_id
        );
        let id = item.game_id.clone();
        if let Err(error) = spawn_cas_download(
            app_handle.clone(),
            item.game_id,
            item.game_name,
            item.tree_hash,
            item.ref_kind,
            item.ref_name,
            PathBuf::from(item.dest_dir),
            item.conflict_policy,
        ) {
            CAS_LAST_ERRORS.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), format!("{error:#}"));
            emit_cas_game_state(&app_handle, &id);
        }
    }
}

fn cas_installs_path() -> PathBuf {
    DATA_ROOT_DIR.join("cas_installs.json")
}

fn load_cas_installs() -> Result<HashMap<String, CasInstalledRecord>> {
    cas_install::read_state(&cas_installs_path())
}

fn update_cas_installs<T>(update: impl FnOnce(&mut HashMap<String, CasInstalledRecord>) -> Result<T>) -> Result<T> {
    cas_install::update_state(&cas_installs_path(), update)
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
    {
        let mut db = borrow_db_mut_checked();
        let meta = DownloadableMetadata::new(game_id.to_owned(), cas_version_id(game_id), Platform::HOST, DownloadType::Game);
        db.applications.transient_statuses.insert(meta, transient.clone());
    }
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
    let installs = match load_cas_installs() { Ok(installs) => installs, Err(error) => { log::error!("Cannot restore CAS state: {error:#}"); return; } };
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
    let installs = match load_cas_installs() { Ok(installs) => installs, Err(error) => { log::error!("Cannot read CAS installs: {error:#}"); return; } };
    for (game_id, rec) in &installs {
        if Path::new(&rec.install_dir).exists() {
            let _ = upsert_cas_game_version_in_db(game_id, rec, None, None, None);
        }
        // Missing storage may be temporarily offline. Never delete its registry entry.
    }
}

fn emit_cas_game_state(app: &AppHandle, game_id: &str) {
    let state = build_cas_game_state(game_id);
    let _ = app.emit(&format!("cas/state/{game_id}"), state);
}

fn build_cas_game_state(game_id: &str) -> CasGameStateResponse {
    let state = load_cas_installs();
    let state_error = state.as_ref().err().map(|error| format!("{error:#}"));
    let installed = state.ok().and_then(|installs| installs.get(game_id).cloned()).filter(|record| Path::new(&record.install_dir).exists());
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
    let last_error = state_error.or(last_error);
    let player_backups_available = installed.as_ref().is_some_and(|record| {
        Path::new(&record.install_dir).join(cas_install::BACKUPS).is_dir()
    });
    CasGameStateResponse {
        installed,
        active,
        last_error,
        player_backups_available,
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CasConflictCheckResult {
    pub install_dir: String,
    pub conflicts: Vec<cas_install::UpdateConflict>,
}

fn resolve_cas_dest_dir(
    game_id: &str,
    game_name: &str,
    install_dir_index: Option<usize>,
) -> Result<PathBuf> {
    let installs = load_cas_installs()?;
    if let Some(existing) = installs.get(game_id) {
        return Ok(PathBuf::from(&existing.install_dir));
    }
    if let Some(pending) = load_cas_pending()?.get(game_id) {
        return Ok(PathBuf::from(&pending.dest_dir));
    }
    let base_dirs = {
        let lock = borrow_db_checked();
        lock.applications.install_dirs.clone()
    };
    let idx = install_dir_index.unwrap_or(0);
    let base = base_dirs.get(idx).ok_or_else(|| {
        anyhow!("No install directory configured. Add one in Settings → Downloads.")
    })?;
    Ok(base.join(cas_install::install_directory_name(game_name, game_id)))
}

#[tauri::command]
pub async fn check_cas_update_conflicts(
    game_id: String,
    game_name: String,
    tree_hash: String,
    install_dir_index: Option<usize>,
) -> Result<CasConflictCheckResult, String> {
    let dest_dir = resolve_cas_dest_dir(&game_id, &game_name, install_dir_index)
        .map_err(|error| error.to_string())?;
    if !dest_dir.exists() {
        return Ok(CasConflictCheckResult {
            install_dir: dest_dir.to_string_lossy().to_string(),
            conflicts: Vec::new(),
        });
    }

    let target_tree = fetch_tree(&game_id, &tree_hash)
        .await
        .map_err(|error| error.to_string())?;
    cas_install::validate_tree(&target_tree).map_err(|error| error.to_string())?;

    let install_dir = dest_dir.to_string_lossy().to_string();
    let conflicts = tokio::task::spawn_blocking(
        move || -> Result<Vec<cas_install::UpdateConflict>> {
            let root = cas_install::Root::open(&dest_dir)?;
            let installed_tree = cas_install::load_installed_tree(&root)?;
            let installed_mtimes = cas_install::load_installed_mtimes(&root);
            cas_install::detect_update_conflicts(
                &root,
                installed_tree.as_ref(),
                &target_tree,
                installed_mtimes.as_ref(),
            )
        },
    )
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;

    Ok(CasConflictCheckResult {
        install_dir,
        conflicts,
    })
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
    conflict_policy: Option<cas_install::ConflictPolicy>,
) -> Result<(), String> {
    {
        let guard = CAS_ACTIVE_DOWNLOADS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(&game_id) {
            return Ok(());
        }
    }

    let dest_dir = resolve_cas_dest_dir(&game_id, &game_name, install_dir_index)
        .map_err(|error| error.to_string())?;

    spawn_cas_download(
        app_handle,
        game_id,
        game_name,
        tree_hash,
        ref_kind,
        ref_name,
        dest_dir,
        conflict_policy.unwrap_or_default(),
    )
    .map_err(|error| error.to_string())
}

fn spawn_cas_download(
    app_handle: AppHandle,
    game_id: String,
    game_name: String,
    tree_hash: String,
    ref_kind: String,
    ref_name: String,
    dest_dir: PathBuf,
    conflict_policy: cas_install::ConflictPolicy,
) -> Result<()> {
    let processes = process::PROCESS_MANAGER.lock();
    if processes.is_game_running(&game_id) { bail!("Close the game before updating or changing tracks"); }
    if CAS_UNINSTALLING.lock().unwrap_or_else(|e| e.into_inner()).contains(&game_id) { bail!("Wait for the current uninstallation to finish"); }
    let destination = reserve_cas_destination(&game_id, &dest_dir)?;
    let (completed, completion) = tokio::sync::watch::channel(false);
    let dest_str = dest_dir.to_string_lossy().to_string();
    let was_installed = load_cas_installs()?.get(&game_id).is_some_and(|record| Path::new(&record.install_dir).exists());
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
        let mut guard = CAS_ACTIVE_DOWNLOADS.lock().unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(&game_id) { return Ok(()); }
        record_cas_pending(CasPendingDownload {
            game_id: game_id.clone(), game_name, tree_hash: tree_hash.clone(),
            ref_kind: ref_kind.clone(), ref_name: ref_name.clone(), dest_dir: dest_str.clone(),
            conflict_policy,
        })?;
        guard.insert(game_id.clone(), CasActiveDownload {
            cancel: cancel.clone(), entry: initial_entry, started_at: Instant::now(),
            last_emit: Instant::now() - Duration::from_secs(1), phase_base_bytes: 0,
            speed_samples: VecDeque::new(), is_checking: true, completed: completion,
        });
    }
    CAS_LAST_ERRORS.lock().unwrap_or_else(|e| e.into_inner()).remove(&game_id);
    emit_cas_queue(&app_handle, 0.0, 0.0);
    emit_cas_game_state(&app_handle, &game_id);
    emit_cas_transient_status(&app_handle, &game_id,
        if was_installed { ApplicationTransientStatus::Updating { version_id: tree_hash.clone() } }
        else { ApplicationTransientStatus::Downloading { version_id: tree_hash.clone() } });

    drop(processes);
    tokio::spawn(async move {
        let result: Result<()> = async {
            cas_patch_game_inner(&app_handle, &game_id, &tree_hash, &destination.root, Some(cancel.clone()), conflict_policy).await?;
            let rec = CasInstalledRecord {
                install_dir: dest_str, tree_hash: tree_hash.clone(), ref_kind, ref_name,
                updated_at: SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
            };
            update_cas_installs(|installs| { installs.insert(game_id.clone(), rec.clone()); Ok(()) })?;
            remove_cas_pending(&game_id)?;
            let launches = fetch_cas_game_info_inner(&game_id).await.ok().map(|info| resolve_launches_for_install(&rec, &info));
            let (status, version) = upsert_cas_game_version_in_db(&game_id, &rec, launches.as_deref(), Some(false), Some(rec.ref_kind == "track"));
            sync_cas_game_status(&app_handle, &game_id, status, Some(version));
            Ok(())
        }.await;
        if let Err(error) = result {
            if cancel.load(Ordering::Relaxed) {
                if let Err(cleanup) = remove_cas_pending(&game_id) {
                    CAS_LAST_ERRORS.lock().unwrap_or_else(|e| e.into_inner()).insert(game_id.clone(), format!("{cleanup:#}"));
                }
                let _ = destination.root.remove_dir_all(&dest_dir.join(STAGING_DIR_NAME));
            } else {
                // Keep the durable pending entry even when registry publication fails.
                CAS_LAST_ERRORS.lock().unwrap_or_else(|e| e.into_inner()).insert(game_id.clone(), format!("{error:#}"));
            }
            restore_persisted_cas_status(&app_handle, &game_id);
        }
        clear_cas_transient(&game_id, false);
        drop(destination);
        completed.send_replace(true);
        CAS_ACTIVE_DOWNLOADS.lock().unwrap_or_else(|e| e.into_inner()).remove(&game_id);
        emit_cas_queue(&app_handle, 0.0, 0.0);
        emit_cas_game_state(&app_handle, &game_id);
    });
    Ok(())
}

async fn wait_for_cas_cleanup(completion: Option<tokio::sync::watch::Receiver<bool>>) -> Result<()> {
    if let Some(mut completion) = completion {
        completion.wait_for(|done| *done).await.context("The downloader stopped without confirming cleanup; no installation files were removed")?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct CasUninstallOutcome {
    pub install_dir: Option<String>,
    pub removed_files: usize,
    pub directory_removed: bool,
    pub remaining_entries: Vec<String>,
}

#[tauri::command]
pub async fn uninstall_cas_game(
    app_handle: AppHandle,
    game_id: String,
) -> Result<CasUninstallOutcome, String> {
    {
        let processes = process::PROCESS_MANAGER.lock();
        if processes.is_game_running(&game_id) { return Err("Close the game before uninstalling".into()); }
        if !CAS_UNINSTALLING.lock().unwrap_or_else(|e| e.into_inner()).insert(game_id.clone()) { return Err("Uninstallation is already running".into()); }
        emit_cas_transient_status(&app_handle, &game_id, ApplicationTransientStatus::Uninstalling {});
    }
    let _operation = UninstallGuard(game_id.clone());
    let result: Result<CasUninstallOutcome> = async {
        let completion = {
            let active = CAS_ACTIVE_DOWNLOADS.lock().unwrap_or_else(|e| e.into_inner());
            active.get(&game_id).map(|download| {
                download.cancel.store(true, Ordering::Relaxed);
                download.completed.clone()
            })
        };
        wait_for_cas_cleanup(completion).await?;
        let (destination, install_dir) = {
            let processes = process::PROCESS_MANAGER.lock();
            if processes.is_game_running(&game_id) { bail!("Close the game before uninstalling"); }
            emit_cas_transient_status(&app_handle, &game_id, ApplicationTransientStatus::Uninstalling {});
            let installs = load_cas_installs()?;
            if let Some(record) = installs.get(&game_id) {
                let path = Path::new(&record.install_dir);
                let lease = if path.exists() { Some(reserve_cas_destination(&game_id, path)?) } else { None };
                (lease, Some(record.install_dir.clone()))
            } else { (None, None) }
        };
        let id = game_id.clone();
        let outcome = tokio::task::spawn_blocking(move || -> Result<Option<cas_install::UninstallOutcome>> {
            let outcome = destination.map(|destination| destination.uninstall()).transpose()?;
            update_cas_installs(|installs| { installs.remove(&id); Ok(()) })?;
            remove_cas_pending(&id)?;
            Ok(outcome)
        }).await.context("Uninstallation worker failed")??;
        {
            let mut db = borrow_db_mut_checked();
            db.applications.installed_game_version.remove(&game_id);
            db.applications.game_versions.remove(&cas_version_id(&game_id));
        }
        sync_cas_game_status(&app_handle, &game_id, GameDownloadStatus::Remote {}, None);
        if let Some(outcome) = outcome {
            if !outcome.remaining_entries.is_empty() {
                log::info!(
                    "Uninstalled CAS game {game_id}: removed {} tracked file(s), preserved {} user entry/entries in {:?}",
                    outcome.removed_files,
                    outcome.remaining_entries.len(),
                    install_dir
                );
            }
            Ok(CasUninstallOutcome {
                install_dir,
                removed_files: outcome.removed_files,
                directory_removed: outcome.directory_removed,
                remaining_entries: outcome.remaining_entries,
            })
        } else {
            Ok(CasUninstallOutcome {
                install_dir,
                removed_files: 0,
                directory_removed: true,
                remaining_entries: Vec::new(),
            })
        }
    }.await;
    clear_cas_transient(&game_id, true);
    if result.is_err() { restore_persisted_cas_status(&app_handle, &game_id); }
    emit_cas_game_state(&app_handle, &game_id);
    result.map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub fn open_cas_install_dir(app_handle: AppHandle, game_id: String) -> Result<(), String> {
    let installs = load_cas_installs().map_err(|error| error.to_string())?;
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
    let installs = load_cas_installs()?;
    let Some(rec) = installs.get(game_id) else {
        return Ok(());
    };
    let enabled = borrow_db_checked().applications.game_versions
        .get(&cas_version_id(game_id))
        .is_some_and(|version| version.user_configuration.enable_updates);
    if !should_check_cas_updates(&rec.ref_kind, Path::new(&rec.install_dir).exists(), enabled) {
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

fn should_check_cas_updates(ref_kind: &str, installed: bool, enabled: bool) -> bool {
    ref_kind == "track" && installed && enabled
}

/// Check all CAS-installed track-following games for updates (used by the
/// periodic background scheduler as a fallback to live SSE notifications).
pub async fn check_all_cas_game_updates(app_handle: &AppHandle) {
    let installs = match load_cas_installs() { Ok(installs) => installs, Err(error) => { log::error!("Cannot check CAS updates: {error:#}"); return; } };
    let game_ids: Vec<String> = installs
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
    if let Some(rec) = load_cas_installs().map_err(|error| error.to_string())?.get(&game_id)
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
    let destination = {
        let processes = process::PROCESS_MANAGER.lock();
        if processes.is_game_running(&game_id) { return Err("Close the game before updating".into()); }
        if CAS_UNINSTALLING.lock().unwrap_or_else(|e| e.into_inner()).contains(&game_id) { return Err("Uninstallation is still running".into()); }
        let destination = reserve_cas_destination(&game_id, Path::new(&install_dir)).map_err(|error| error.to_string())?;
        emit_cas_transient_status(&app_handle, &game_id, ApplicationTransientStatus::Updating { version_id: tree_hash.clone() });
        destination
    };
    let result = cas_patch_game_inner(
        &app_handle,
        &game_id,
        &tree_hash,
        &destination.root,
        None,
        cas_install::ConflictPolicy::Backup,
    )
    .await;
    clear_cas_transient(&game_id, false);
    restore_persisted_cas_status(&app_handle, &game_id);
    result.map_err(|error| error.to_string())
}

fn blake3_hex(data: &[u8]) -> String {
    blake3::hash(data).to_hex().to_string()
}

fn normalize_rel_path(raw: &str) -> Result<String> {
    cas_install::normalize_relative_path(raw)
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
    let bytes = read_cas_response(resp, cas_install::TRANSFER_LIMITS.tree_json_bytes).await?;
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

async fn fetch_recipe(
    depot: &CasDepotClient,
    file_hash: &str,
) -> Result<FileRecipeRecord> {
    let bytes = request_depot(
        depot,
        &["recipes", file_hash],
        None,
        cas_install::TRANSFER_LIMITS.recipe_json_bytes,
        false,
    )
    .await?
    .ok_or_else(|| anyhow!("unexpected 413 for CAS recipe {file_hash}"))?;
    let rec: FileRecipeRecord = serde_json::from_slice(&bytes)?;
    if rec.file_hash != file_hash {
        bail!("CAS recipe file_hash mismatch for {file_hash}");
    }
    cas_install::validate_recipe(&rec, rec.size)?;
    Ok(rec)
}

const OBJECT_BATCH_SIZE: usize = 256;
const RECIPE_BATCH_SIZE: usize = 64;
const BATCH_PIPELINE_DEPTH: usize = 8;
const CHUNKED_FILE_CONCURRENCY: usize = 4;
const PER_FILE_PIPELINE_DEPTH: usize = 6;
const WRITER_CHANNEL_DEPTH: usize = 2;
const DEPOT_HEADER: &str = "x-drop-cas-depot";
const DEPOT_HEADER_VALUE: &str = "torrential";
const GRANT_REFRESH_LEEWAY_SECS: u64 = 60;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CasDownloadGrant {
    token: String,
    expires_at: u64,
    depot_path: String,
    #[allow(dead_code)]
    max_batch: usize,
    #[allow(dead_code)]
    max_batch_wire_bytes: u64,
}

fn validate_depot_path(path: &str) -> bool {
    path.starts_with("/api/v1/depot/")
        && !path.contains("://")
        && !path.contains("..")
        && !path.contains('\\')
        && !path.contains('?')
        && !path.contains('#')
}

fn grant_is_fresh(grant: &CasDownloadGrant, now_secs: u64) -> bool {
    grant.expires_at > now_secs.saturating_add(GRANT_REFRESH_LEEWAY_SECS)
}

fn response_is_torrential_depot(resp: &reqwest::Response) -> bool {
    resp.headers()
        .get(DEPOT_HEADER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == DEPOT_HEADER_VALUE)
}

struct CasDepotClient {
    game_id: String,
    tree_hash: String,
    grant: tokio::sync::Mutex<Option<CasDownloadGrant>>,
}

impl CasDepotClient {
    fn new(game_id: &str, tree_hash: &str) -> Self {
        Self {
            game_id: game_id.to_string(),
            tree_hash: tree_hash.to_string(),
            grant: tokio::sync::Mutex::new(None),
        }
    }

    async fn fetch_grant(&self) -> Result<CasDownloadGrant> {
        let url = generate_url(
            &["/api/v1/cas/client/games", &self.game_id, "grant"],
            &[],
        )
        .map_err(|e| anyhow!("{e:?}"))?;
        let auth = generate_authorization_header();
        let resp = DROP_CLIENT_ASYNC
            .post(url)
            .header("Authorization", auth)
            .json(&serde_json::json!({ "treeHash": self.tree_hash }))
            .send()
            .await?;
        if !resp.status().is_success() {
            bail!("grant endpoint returned {}", resp.status());
        }
        let grant: CasDownloadGrant = resp.json().await?;
        if !validate_depot_path(&grant.depot_path) {
            bail!("rejected unexpected depotPath '{}'", grant.depot_path);
        }
        Ok(grant)
    }

    async fn ensure_grant(&self) -> Result<()> {
        let _ = self.active_grant().await?;
        Ok(())
    }

    async fn active_grant(&self) -> Result<CasDownloadGrant> {
        let mut guard = self.grant.lock().await;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(u64::MAX);
        if let Some(existing) = guard.as_ref()
            && grant_is_fresh(existing, now)
        {
            return Ok(existing.clone());
        }
        let is_initial = guard.is_none();
        let fresh = self.fetch_grant().await?;
        if is_initial {
            log::info!(
                "Using Torrential CAS depot at {} for {}",
                fresh.depot_path,
                self.game_id
            );
        }
        *guard = Some(fresh.clone());
        Ok(fresh)
    }

    async fn refresh_after_unauthorized(&self, failed_token: &str) -> Result<CasDownloadGrant> {
        let mut guard = self.grant.lock().await;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(u64::MAX);
        if let Some(existing) = guard.as_ref()
            && existing.token != failed_token
            && grant_is_fresh(existing, now)
        {
            return Ok(existing.clone());
        }
        let fresh = self.fetch_grant().await?;
        *guard = Some(fresh.clone());
        Ok(fresh)
    }
}

struct AbortOnDropTask<T>(tokio::task::JoinHandle<T>);
impl<T> Drop for AbortOnDropTask<T> {
    fn drop(&mut self) { self.0.abort(); }
}
impl<T> AbortOnDropTask<T> {
    async fn join(mut self) -> Result<T, tokio::task::JoinError> { (&mut self.0).await }
}

async fn read_cas_response(mut response: reqwest::Response, maximum: u64) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|size| size > maximum) {
        bail!("CAS response exceeds its declared byte limit");
    }
    let mut output = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() as u64 > maximum.saturating_sub(output.len() as u64) {
            bail!("CAS response exceeds its declared byte limit");
        }
        output.try_reserve(chunk.len())?;
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

fn object_frame_limit(raw_maximum: u64) -> Result<u64> {
    let size = usize::try_from(raw_maximum)?;
    (zstd::zstd_safe::compress_bound(size) as u64).checked_add(HEADER_LEN as u64)
        .ok_or_else(|| anyhow!("CAS object size overflow"))
}

fn decode_framed_object(framed: &[u8], object_hash: &str, maximum: u64) -> Result<Vec<u8>> {
    if framed.len() < HEADER_LEN || &framed[0..4] != OBJECT_MAGIC || framed[4] != OBJECT_VERSION {
        bail!("invalid CAS object frame header for {object_hash}");
    }
    let payload = &framed[HEADER_LEN..];
    let raw = match framed[5] {
        ENCODING_RAW => cas_install::read_bounded(payload, maximum)?,
        ENCODING_ZSTD => {
            let mut decoder = zstd::stream::read::Decoder::new(payload)?;
            decoder.window_log_max((64 - maximum.saturating_sub(1).leading_zeros()).clamp(10, 27))?;
            cas_install::read_bounded(decoder, maximum)
                .with_context(|| format!("zstd decode failed for {object_hash}"))?
        },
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

async fn request_depot(
    depot: &CasDepotClient,
    depot_tail: &[&str],
    json_body: Option<&serde_json::Value>,
    max_bytes: u64,
    allow_413_split: bool,
) -> Result<Option<Vec<u8>>> {
    let mut grant = depot.active_grant().await?;
    for attempt in 0..2 {
        let mut parts = Vec::with_capacity(1 + depot_tail.len());
        parts.push(grant.depot_path.trim_end_matches('/'));
        parts.extend_from_slice(depot_tail);
        let depot_url = generate_url(&parts, &[]).map_err(|e| anyhow!("{e:?}"))?;
        let req = match json_body {
            Some(payload) => DROP_CLIENT_ASYNC.post(depot_url).json(payload),
            None => DROP_CLIENT_ASYNC.get(depot_url),
        }
        .bearer_auth(&grant.token);

        let resp = req.send().await.context("sending CAS request to Torrential depot")?;
        if resp.status().is_server_error() {
            bail!(
                "Torrential depot request {} failed: {}",
                depot_tail.join("/"),
                resp.status()
            );
        }
        if !response_is_torrential_depot(&resp) {
            bail!(
                "Torrential depot response for {} missing expected header ({})",
                depot_tail.join("/"),
                resp.status()
            );
        }
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            if attempt == 0 {
                grant = depot.refresh_after_unauthorized(&grant.token).await?;
                continue;
            }
            bail!(
                "Torrential depot rejected refreshed grant for {}",
                depot_tail.join("/")
            );
        }
        if allow_413_split && resp.status() == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
            return Ok(None);
        }
        if resp.status().is_success() {
            return Ok(Some(read_cas_response(resp, max_bytes).await?));
        }
        bail!(
            "Torrential depot request {} failed: {}",
            depot_tail.join("/"),
            resp.status()
        );
    }
    unreachable!("grant refresh loop exits in 2 iterations")
}

async fn fetch_recipes_batch(
    depot: &CasDepotClient,
    hashes: &[String],
) -> Result<HashMap<String, FileRecipeRecord>> {
    if hashes.is_empty() {
        return Ok(HashMap::new());
    }
    let payload = serde_json::json!({ "hashes": hashes });
    let bytes = request_depot(
        depot,
        &["recipes", "batch"],
        Some(&payload),
        cas_install::TRANSFER_LIMITS.recipe_batch_json_bytes,
        false,
    )
    .await?
    .ok_or_else(|| anyhow!("unexpected 413 for CAS recipe batch"))?;
    let parsed: RecipeBatchResponse = serde_json::from_slice(&bytes).with_context(|| {
        let preview = String::from_utf8_lossy(&bytes[..bytes.len().min(200)]);
        format!("parsing CAS recipe batch JSON (len={}, preview={preview:?})", bytes.len())
    })?;
    for (hash, record) in &parsed.recipes {
        if !hashes.contains(hash) || &record.file_hash != hash { bail!("Unexpected CAS recipe in batch"); }
        cas_install::validate_recipe(record, record.size)?;
    }
    Ok(parsed.recipes)
}

fn decode_object_batch_frames(
    body: Vec<u8>,
    hashes: Vec<String>,
    limits: Vec<u64>,
) -> Result<Vec<Vec<u8>>> {
    use rayon::prelude::*;

    if hashes.len() != limits.len() {
        bail!("CAS object limits do not match request");
    }
    let mut frames: Vec<(usize, usize)> = Vec::with_capacity(hashes.len());
    let mut offset = 0usize;
    for (expected_hash, maximum) in hashes.iter().zip(&limits) {
        if offset + 4 > body.len() {
            bail!("truncated CAS object batch length prefix for {expected_hash}");
        }
        let len = u32::from_le_bytes(body[offset..offset + 4].try_into().unwrap()) as usize;
        offset += 4;
        if offset + len > body.len() {
            bail!("truncated CAS object batch payload for {expected_hash}");
        }
        if len as u64 > object_frame_limit(*maximum)? {
            bail!("CAS frame exceeds recipe limit");
        }
        frames.push((offset, offset + len));
        offset += len;
    }
    if offset != body.len() {
        bail!("Trailing bytes in CAS object batch");
    }

    frames
        .into_par_iter()
        .zip(hashes.into_par_iter())
        .zip(limits.into_par_iter())
        .map(|(((start, end), expected_hash), maximum)| {
            decode_framed_object(&body[start..end], &expected_hash, maximum)
        })
        .collect()
}

async fn fetch_verified_objects_batch(
    depot: &CasDepotClient,
    hashes: &[String],
    limits: &[u64],
) -> Result<(Vec<Vec<u8>>, u64)> {
    if hashes.is_empty() {
        return Ok((Vec::new(), 0));
    }
    if hashes.len() != limits.len() { bail!("CAS object limits do not match request"); }
    let maximum = limits.iter().try_fold(0u64, |sum, limit| {
        sum.checked_add(object_frame_limit(*limit)?.checked_add(4).ok_or_else(|| anyhow!("CAS batch size overflow"))?)
            .ok_or_else(|| anyhow!("CAS batch size overflow"))
    })?;

    let payload = serde_json::json!({ "hashes": hashes });
    let body = match request_depot(
        depot,
        &["objects", "batch"],
        Some(&payload),
        maximum,
        true,
    )
    .await?
    {
        Some(body) => body,
        None => {
            if hashes.len() == 1 {
                let (raw, wire) = fetch_verified_object(depot, &hashes[0], limits[0]).await?;
                return Ok((vec![raw], wire));
            }
            let mid = hashes.len() / 2;
            let (mut first, first_wire) = Box::pin(fetch_verified_objects_batch(depot, &hashes[..mid], &limits[..mid])).await?;
            let (second, second_wire) = Box::pin(fetch_verified_objects_batch(depot, &hashes[mid..], &limits[mid..])).await?;
            first.extend(second);
            return Ok((first, first_wire + second_wire));
        }
    };
    let wire_len = body.len() as u64;
    let hashes_owned = hashes.to_vec();
    let limits_owned = limits.to_vec();
    let out = tokio::task::spawn_blocking(move || {
        decode_object_batch_frames(body, hashes_owned, limits_owned)
    })
    .await
    .map_err(|e| anyhow!("{e}"))??;
    Ok((out, wire_len))
}

async fn fetch_verified_object(
    depot: &CasDepotClient,
    object_hash: &str,
    maximum: u64,
) -> Result<(Vec<u8>, u64)> {
    let framed = request_depot(
        depot,
        &["objects", object_hash],
        None,
        object_frame_limit(maximum)?,
        false,
    )
    .await?
    .ok_or_else(|| anyhow!("unexpected 413 for CAS object {object_hash}"))?;
    let wire_len = framed.len() as u64;
    let raw = decode_framed_object(&framed, object_hash, maximum)?;
    Ok((raw, wire_len))
}

fn decode_zstd_patch(base: &[u8], delta: &[u8], expected: u64) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    output.try_reserve_exact(usize::try_from(expected)?)?;
    zstd::bulk::Decompressor::with_dictionary(base)?.decompress_to_buffer(delta, &mut output)?;
    if output.len() as u64 != expected { bail!("CAS delta output size mismatch"); }
    Ok(output)
}

async fn reconstruct_remote_file(
    depot: &CasDepotClient,
    filesys: &cas_install::Root,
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
        && filesys.hash_file(local_path)? == record.file_hash
    {
        let bytes = filesys.read(local_path)?;
        let len = bytes.len() as u64;
        return Ok((bytes, 0, len));
    }

    let (bytes, transferred, reused) = match &record.recipe {
        FileRecipe::Whole { object, .. } => {
            let (raw, wire) = fetch_verified_object(depot, object, record.size).await?;
            (raw, wire, 0)
        }
        FileRecipe::Chunked { chunks } => {
            let mut out = Vec::new();
            let mut wire_tot = 0u64;
            for batch in cas_install::byte_batches(chunks, OBJECT_BATCH_SIZE, cas_install::TRANSFER_LIMITS.client_batch_raw_bytes, |chunk| u64::from(chunk.raw_size)) {
                let hashes: Vec<String> = batch.iter().map(|c| c.object.clone()).collect();
                let limits: Vec<_> = batch.iter().map(|chunk| u64::from(chunk.raw_size)).collect();
                let (objs, wire) = fetch_verified_objects_batch(depot, &hashes, &limits).await?;
                wire_tot += wire;
                for raw in objs {
                    if (out.len() as u64).saturating_add(raw.len() as u64) > record.size { bail!("CAS chunks exceed file size"); }
                    out.try_reserve(raw.len())?;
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
            let base_rec = fetch_recipe(depot, base_file_hash).await?;
            let (base_bytes, base_wire, base_reused) = Box::pin(reconstruct_remote_file(
                depot,
                filesys,
                &base_rec,
                local_by_hash,
                depth + 1,
                visited,
            ))
            .await?;
            let (delta_bytes, delta_wire) = fetch_verified_object(depot, delta_object, zstd::zstd_safe::compress_bound(usize::try_from(record.size)?) as u64).await?;
            let target = match algo {
                DeltaAlgo::ZstdPatch => decode_zstd_patch(&base_bytes, &delta_bytes, record.size)?,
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

fn staging_part_path(staged_path: &Path) -> PathBuf {
    staged_path.with_file_name(format!(
        ".{}.drop-part",
        staged_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
    ))
}

struct CasProgressTracker {
    app_handle: AppHandle,
    game_id: String,
    total_files: usize,
    total_raw_bytes: u64,
    processed_bytes: AtomicU64,
    transferred_bytes: AtomicU64,
    reused_bytes: AtomicU64,
    done_files: AtomicUsize,
    files_written: AtomicUsize,
}

impl CasProgressTracker {
    fn new(app_handle: AppHandle, game_id: String, total_files: usize, total_raw_bytes: u64) -> Self {
        Self {
            app_handle,
            game_id,
            total_files,
            total_raw_bytes,
            processed_bytes: AtomicU64::new(0),
            transferred_bytes: AtomicU64::new(0),
            reused_bytes: AtomicU64::new(0),
            done_files: AtomicUsize::new(0),
            files_written: AtomicUsize::new(0),
        }
    }

    fn report(&self, current_file: &str, force_queue: bool) {
        let done = self.done_files.load(Ordering::Relaxed);
        let proc_bytes = self.processed_bytes.load(Ordering::Relaxed);
        let trans_bytes = self.transferred_bytes.load(Ordering::Relaxed);
        let reused_bytes = self.reused_bytes.load(Ordering::Relaxed);

        let mut should_emit = false;
        let mut speed = 0.0;
        let mut eta = 0.0;
        {
            let mut guard = CAS_ACTIVE_DOWNLOADS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(active) = guard.get_mut(&self.game_id) {
                let disk_progress = if self.total_raw_bytes > 0 {
                    (proc_bytes as f64 / self.total_raw_bytes as f64).min(0.99)
                } else if self.total_files > 0 {
                    (done as f64 / self.total_files as f64).min(0.99)
                } else {
                    0.99
                };
                if active.is_checking {
                    active.entry.dl_progress = Some(disk_progress);
                    active.entry.dl_current = proc_bytes;
                    active.entry.dl_max = self.total_raw_bytes;
                    active.entry.disk_progress = Some(disk_progress);
                    active.entry.disk_current = proc_bytes;
                    active.entry.disk_max = self.total_raw_bytes;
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
                    active.entry.disk_max = self.total_raw_bytes;
                }
                let now = Instant::now();
                let phase_bytes = proc_bytes.saturating_sub(active.phase_base_bytes);
                let phase_started = active.started_at;
                let bytes_per_sec = compute_rolling_speed(
                    &mut active.speed_samples,
                    now,
                    phase_bytes,
                    phase_started,
                );
                let remaining = self.total_raw_bytes.saturating_sub(proc_bytes) as f64;
                eta = if bytes_per_sec > 1.0 { remaining / bytes_per_sec } else { 0.0 };
                // queue.vue formats `stats.speed` with `formatKilobytes(stats.speed)` (KB/s)
                speed = bytes_per_sec / 1000.0;
                if force_queue || active.last_emit.elapsed() >= Duration::from_millis(250) {
                    active.last_emit = Instant::now();
                    should_emit = true;
                }
            }
        }
        if should_emit {
            emit_cas_queue(&self.app_handle, speed, eta);
            let _ = self.app_handle.emit(
                "cas/progress",
                CasProgressEvent {
                    game_id: self.game_id.clone(),
                    done,
                    total: self.total_files,
                    current_file: current_file.to_string(),
                    transferred_bytes: trans_bytes,
                    reused_bytes,
                },
            );
        }
    }
}

async fn cas_patch_game_inner(
    app_handle: &AppHandle,
    game_id: &str,
    tree_hash: &str,
    filesys: &cas_install::Root,
    cancel: Option<Arc<AtomicBool>>,
    conflict_policy: cas_install::ConflictPolicy,
) -> Result<CasPatchResult> {
    let is_cancelled = || cancel.as_ref().is_some_and(|c| c.load(Ordering::Relaxed));
    if is_cancelled() {
        bail!("Download cancelled");
    }
    let dest_dir = filesys.path();
    let staging_dir = dest_dir.join(STAGING_DIR_NAME);
    // Preserve existing verified staged files so interrupted downloads resume!
    filesys.create_dir_all(&staging_dir)?;

    let target_tree = retry_cas_request(app_handle, game_id, cancel.as_ref(), || {
        fetch_tree(game_id, tree_hash)
    })
    .await?;
    cas_install::validate_tree(&target_tree)?;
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

    let installed_tree = cas_install::load_installed_tree(&filesys)?;
    let installed_mtimes = cas_install::load_installed_mtimes(filesys);
    if let Some(previous) = &installed_tree {
        for prev in &previous.files {
            let full = dest_dir.join(&prev.path);
            if filesys
                .symlink_metadata(&full)
                .is_ok_and(|m| m.is_file() && m.len() == prev.size)
            {
                local_by_hash
                    .entry(prev.file_hash.clone())
                    .or_insert_with(|| full.clone());
                local_by_path_hash.insert(prev.path.clone(), prev.file_hash.clone());
            }
        }
    }

    let total = target_tree.files.len();
    let mut stats = CasPatchResult {
        files_total: total,
        ..Default::default()
    };
    let mut staged_swaps: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
    let tracker = Arc::new(CasProgressTracker::new(
        app_handle.clone(),
        game_id.to_string(),
        total,
        total_raw_bytes,
    ));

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
            && cas_install::verify_file_unmodified(
                filesys,
                &norm_path,
                file.size,
                &file.file_hash,
                installed_mtimes.as_ref(),
            )?
        {
            stats.files_unchanged += 1;
            stats.unchanged_bytes += file.size;
            tracker.processed_bytes.fetch_add(file.size, Ordering::Relaxed);
            tracker.reused_bytes.fetch_add(file.size, Ordering::Relaxed);
            tracker.done_files.fetch_add(1, Ordering::Relaxed);
            tracker.report(&norm_path, false);
            continue;
        }

        let staged_path = staging_dir.join(&norm_path);
        if let Some(parent) = staged_path.parent() {
            filesys.create_dir_all(parent)?;
        }

        // Resume path: if this file was already downloaded & verified in staging, reuse it!
        if staged_path.is_file()
            && filesys.metadata(&staged_path).map(|m| m.len()).unwrap_or(0) == file.size
            && filesys.hash_file(&staged_path)? == file.file_hash
        {
            stats.files_reused_locally += 1;
            stats.reused_local_bytes += file.size;
            staged_swaps.push((staged_path, target_path, file.executable));
            tracker.processed_bytes.fetch_add(file.size, Ordering::Relaxed);
            tracker.reused_bytes.fetch_add(file.size, Ordering::Relaxed);
            tracker.done_files.fetch_add(1, Ordering::Relaxed);
            tracker.report(&norm_path, false);
            continue;
        }

        if let Some(existing) = local_by_hash.get(&file.file_hash)
            && existing.is_file()
            && filesys.hash_file(existing)? == file.file_hash
        {
            filesys.copy(existing, &staged_path)?;
            stats.files_reused_locally += 1;
            stats.reused_local_bytes += file.size;
            staged_swaps.push((staged_path, target_path, file.executable));
            tracker.processed_bytes.fetch_add(file.size, Ordering::Relaxed);
            tracker.reused_bytes.fetch_add(file.size, Ordering::Relaxed);
            tracker.done_files.fetch_add(1, Ordering::Relaxed);
            tracker.report(&norm_path, false);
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
    let processed_after_check = tracker.processed_bytes.load(Ordering::Relaxed);
    let remote_total_bytes: u64 = remote_work.iter().map(|w| w.size).sum();
    if let Some(active) = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(game_id)
    {
        active.entry.status = "Downloading".to_string();
        active.is_checking = false;
        active.started_at = Instant::now();
        active.phase_base_bytes = processed_after_check;
        active.speed_samples.clear();
        active.entry.dl_current = 0;
        active.entry.dl_max = remote_total_bytes;
        active.entry.dl_progress = Some(if remote_total_bytes > 0 { 0.0 } else { 0.99 });
        active.entry.disk_current = processed_after_check;
        active.entry.disk_max = total_raw_bytes;
        active.entry.disk_progress = Some(if total_raw_bytes > 0 {
            (processed_after_check as f64 / total_raw_bytes as f64).min(0.99)
        } else {
            0.99
        });
    }
    emit_cas_queue(app_handle, 0.0, 0.0);

    // Acquire Torrential download grant before Pass 2
    let depot = Arc::new(CasDepotClient::new(game_id, tree_hash));
    if !remote_work.is_empty() {
        retry_cas_request(app_handle, game_id, cancel.as_ref(), || {
            depot.ensure_grant()
        })
        .await?;
    }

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
    let mut in_flight_recipes: VecDeque<AbortOnDropTask<Result<HashMap<String, FileRecipeRecord>>>> =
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
            let depot_cl = Arc::clone(&depot);
            in_flight_recipes.push_back(AbortOnDropTask(tokio::spawn(async move {
                retry_cas_request(&app, &gid, cancel_cl.as_ref(), || {
                    fetch_recipes_batch(&depot_cl, &hashes)
                })
                .await
            })));
        }
        let Some(handle) = in_flight_recipes.pop_front() else {
            break;
        };
        let map = handle.join().await.map_err(|e| anyhow!("{e}"))??;
        recipes.extend(map);
    }

    // Reset speed window cleanly before actual object transfers start
    let processed_before_objects = tracker.processed_bytes.load(Ordering::Relaxed);
    if let Some(active) = CAS_ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(game_id)
    {
        active.started_at = Instant::now();
        active.phase_base_bytes = processed_before_objects;
        active.speed_samples.clear();
    }

    let filesys_arc = Arc::new(filesys.try_clone()?);

    // Pass 3: batch-fetch Whole files (8x256 pipelined + parallel staging writes),
    // fetch Chunked files with up to 4 concurrent file workers sharing 8 batch permits,
    // and reconstruct any Delta files.
    let mut whole_queue: Vec<&RemoteFileWork> = Vec::new();
    let mut chunked_queue: Vec<(&RemoteFileWork, Vec<droplet_types::ChunkRef>)> = Vec::new();
    let mut delta_queue: Vec<(&RemoteFileWork, &FileRecipeRecord)> = Vec::new();
    for w in &remote_work {
        let rec = recipes
            .get(&w.file_hash)
            .ok_or_else(|| anyhow!("missing recipe for {}", w.file_hash))?;
        cas_install::validate_recipe(rec, w.size)?;
        match &rec.recipe {
            FileRecipe::Whole { .. } => whole_queue.push(w),
            FileRecipe::Chunked { chunks } => chunked_queue.push((w, chunks.clone())),
            FileRecipe::Delta { .. } => delta_queue.push((w, rec)),
        }
    }

    // 3a: Whole files pipelined (8x256 bounded batches in flight) + parallel disk writes
    struct WholeWriteItem {
        target_path: PathBuf,
        staged_path: PathBuf,
        file_hash: String,
        object_hash: String,
        size: u64,
        executable: bool,
    }
    let mut whole_batches = cas_install::byte_batches(
        &whole_queue,
        OBJECT_BATCH_SIZE,
        cas_install::TRANSFER_LIMITS.client_batch_raw_bytes,
        |work| work.size,
    );
    let mut whole_pipeline: VecDeque<(
        Vec<WholeWriteItem>,
        String,
        u64,
        AbortOnDropTask<Result<(Vec<Vec<u8>>, u64)>>,
    )> = VecDeque::new();
    loop {
        if is_cancelled() {
            bail!("Download cancelled");
        }
        while whole_pipeline.len() < BATCH_PIPELINE_DEPTH {
            let Some(batch) = whole_batches.next() else {
                break;
            };
            let gid = game_id.to_string();
            let mut hashes = Vec::with_capacity(batch.len());
            let mut limits = Vec::with_capacity(batch.len());
            let mut write_meta = Vec::with_capacity(batch.len());
            for w in batch {
                let object_hash = match &recipes[&w.file_hash].recipe {
                    FileRecipe::Whole { object, .. } => object.clone(),
                    _ => unreachable!(),
                };
                hashes.push(object_hash.clone());
                limits.push(w.size);
                write_meta.push(WholeWriteItem {
                    target_path: w.target_path.clone(),
                    staged_path: w.staged_path.clone(),
                    file_hash: w.file_hash.clone(),
                    object_hash,
                    size: w.size,
                    executable: w.executable,
                });
            }
            let batch_raw_bytes: u64 = batch.iter().map(|w| w.size).sum();
            let last_path = batch
                .last()
                .map(|w| w.norm_path.clone())
                .unwrap_or_default();
            let app = app_handle.clone();
            let cancel_cl = cancel.clone();
            let depot_cl = Arc::clone(&depot);
            whole_pipeline.push_back((
                write_meta,
                last_path,
                batch_raw_bytes,
                AbortOnDropTask(tokio::spawn(async move {
                    retry_cas_request(&app, &gid, cancel_cl.as_ref(), || {
                        fetch_verified_objects_batch(&depot_cl, &hashes, &limits)
                    })
                    .await
                })),
            ));
        }
        let Some((write_meta, last_path, batch_raw_bytes, handle)) = whole_pipeline.pop_front()
        else {
            break;
        };
        let (objs, wire) = handle.join().await.map_err(|e| anyhow!("{e}"))??;
        let written_count = write_meta.len();
        let fs_write = Arc::clone(&filesys_arc);
        let new_swaps = tokio::task::spawn_blocking(move || -> Result<Vec<(PathBuf, PathBuf, bool)>> {
            use rayon::prelude::*;
            let pairs: Vec<(WholeWriteItem, Vec<u8>)> = write_meta.into_iter().zip(objs).collect();
            pairs
                .into_par_iter()
                .map(|(item, bytes)| {
                    if bytes.len() as u64 != item.size
                        || (item.object_hash != item.file_hash
                            && blake3_hex(&bytes) != item.file_hash)
                    {
                        bail!("reconstructed file verification failed for {}", item.file_hash);
                    }
                    let part_path = staging_part_path(&item.staged_path);
                    fs_write.write(&part_path, &bytes)?;
                    fs_write.rename(&part_path, &item.staged_path)?;
                    Ok((item.staged_path, item.target_path, item.executable))
                })
                .collect()
        })
        .await
        .map_err(|e| anyhow!("{e}"))??;

        staged_swaps.extend(new_swaps);
        tracker.files_written.fetch_add(written_count, Ordering::Relaxed);
        tracker.done_files.fetch_add(written_count, Ordering::Relaxed);
        tracker.transferred_bytes.fetch_add(wire, Ordering::Relaxed);
        tracker.processed_bytes.fetch_add(batch_raw_bytes, Ordering::Relaxed);
        if !last_path.is_empty() {
            tracker.report(&last_path, false);
        }
    }

    // 3b: Chunked files — up to 4 concurrent file workers sharing 8 global batch permits
    struct ChunkedFileTask {
        norm_path: String,
        target_path: PathBuf,
        staged_path: PathBuf,
        file_hash: String,
        size: u64,
        executable: bool,
        chunks: Vec<droplet_types::ChunkRef>,
    }
    let mut chunked_tasks: Vec<ChunkedFileTask> = chunked_queue
        .into_iter()
        .map(|(w, chunks)| ChunkedFileTask {
            norm_path: w.norm_path.clone(),
            target_path: w.target_path.clone(),
            staged_path: w.staged_path.clone(),
            file_hash: w.file_hash.clone(),
            size: w.size,
            executable: w.executable,
            chunks,
        })
        .collect();
    chunked_tasks.sort_by(|a, b| b.size.cmp(&a.size));

    let worker_count = chunked_tasks.len().min(CHUNKED_FILE_CONCURRENCY);
    if worker_count > 0 {
        let work_queue = Arc::new(Mutex::new(VecDeque::from(chunked_tasks)));
        let batch_sem = Arc::new(tokio::sync::Semaphore::new(BATCH_PIPELINE_DEPTH));
        let abort_flag = Arc::new(AtomicBool::new(false));
        let mut join_set: tokio::task::JoinSet<Result<Vec<(PathBuf, PathBuf, bool)>>> =
            tokio::task::JoinSet::new();

        for _ in 0..worker_count {
            let queue_cl = Arc::clone(&work_queue);
            let batch_sem_cl = Arc::clone(&batch_sem);
            let abort_cl = Arc::clone(&abort_flag);
            let fs_worker = Arc::clone(&filesys_arc);
            let depot_worker = Arc::clone(&depot);
            let tracker_worker = Arc::clone(&tracker);
            let app_worker = app_handle.clone();
            let cancel_worker = cancel.clone();
            let gid_worker = game_id.to_string();

            join_set.spawn(async move {
                let mut worker_swaps = Vec::new();
                loop {
                    if abort_cl.load(Ordering::Relaxed)
                        || cancel_worker.as_ref().is_some_and(|c| c.load(Ordering::Relaxed))
                    {
                        bail!("Download cancelled");
                    }
                    let next_file = {
                        queue_cl
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .pop_front()
                    };
                    let Some(work) = next_file else {
                        break;
                    };

                    let part_path = staging_part_path(&work.staged_path);
                    let out_file = fs_worker.create_file(&part_path)?;
                    let (writer_tx, mut writer_rx) =
                        tokio::sync::mpsc::channel::<Vec<Vec<u8>>>(WRITER_CHANNEL_DEPTH);
                    let fetcher_ok = Arc::new(AtomicBool::new(false));

                    let fs_writer = Arc::clone(&fs_worker);
                    let part_writer = part_path.clone();
                    let staged_writer = work.staged_path.clone();
                    let expected_size = work.size;
                    let expected_hash = work.file_hash.clone();
                    let abort_writer = Arc::clone(&abort_cl);
                    let cancel_writer = cancel_worker.clone();
                    let fetcher_ok_writer = Arc::clone(&fetcher_ok);

                    let writer_handle = tokio::task::spawn_blocking(move || -> Result<()> {
                        let write_res = (|| -> Result<()> {
                            let mut writer = BufWriter::with_capacity(4 * 1024 * 1024, out_file);
                            let mut hasher = blake3::Hasher::new();
                            let mut written_len = 0u64;

                            while let Some(objs) = writer_rx.blocking_recv() {
                                for raw in objs {
                                    if abort_writer.load(Ordering::Relaxed)
                                        || cancel_writer
                                            .as_ref()
                                            .is_some_and(|c| c.load(Ordering::Relaxed))
                                    {
                                        bail!("Download cancelled");
                                    }
                                    hasher.update(&raw);
                                    writer.write_all(&raw)?;
                                    written_len = written_len.saturating_add(raw.len() as u64);
                                }
                            }
                            if !fetcher_ok_writer.load(Ordering::Acquire)
                                || abort_writer.load(Ordering::Relaxed)
                                || cancel_writer
                                    .as_ref()
                                    .is_some_and(|c| c.load(Ordering::Relaxed))
                            {
                                bail!("Download aborted");
                            }
                            writer.flush()?;
                            drop(writer);
                            let actual_hash = hasher.finalize().to_hex().to_string();
                            if written_len != expected_size || actual_hash != expected_hash {
                                bail!("reconstructed file verification failed for {expected_hash}");
                            }
                            fs_writer.rename(&part_writer, &staged_writer)?;
                            Ok(())
                        })();
                        if write_res.is_err() {
                            let _ = fs_writer.remove_file(&part_path);
                        }
                        write_res
                    });

                    let mut batch_iter = cas_install::byte_batches(
                        &work.chunks,
                        OBJECT_BATCH_SIZE,
                        cas_install::TRANSFER_LIMITS.client_batch_raw_bytes,
                        |chunk| u64::from(chunk.raw_size),
                    )
                    .peekable();
                    let mut pipeline: VecDeque<AbortOnDropTask<Result<(Vec<Vec<u8>>, u64)>>> =
                        VecDeque::new();

                    let fetch_res: Result<()> = (async {
                        loop {
                            if abort_cl.load(Ordering::Relaxed)
                                || cancel_worker.as_ref().is_some_and(|c| c.load(Ordering::Relaxed))
                            {
                                bail!("Download cancelled");
                            }
                            while pipeline.len() < PER_FILE_PIPELINE_DEPTH {
                                if batch_iter.peek().is_none() {
                                    break;
                                }
                                // Deadlock-free permit acquisition: block only when this worker's
                                // local pipeline is empty; top up opportunistically otherwise.
                                let permit = if pipeline.is_empty() {
                                    Arc::clone(&batch_sem_cl)
                                        .acquire_owned()
                                        .await
                                        .map_err(|_| anyhow!("CAS batch semaphore closed"))?
                                } else {
                                    match Arc::clone(&batch_sem_cl).try_acquire_owned() {
                                        Ok(p) => p,
                                        Err(_) => break,
                                    }
                                };
                                let batch = batch_iter.next().expect("peeked non-empty batch");
                                let gid = gid_worker.clone();
                                let hashes: Vec<String> =
                                    batch.iter().map(|c| c.object.clone()).collect();
                                let limits: Vec<u64> =
                                    batch.iter().map(|chunk| u64::from(chunk.raw_size)).collect();
                                let app = app_worker.clone();
                                let cancel_cl = cancel_worker.clone();
                                let depot_cl = Arc::clone(&depot_worker);
                                pipeline.push_back(AbortOnDropTask(tokio::spawn(async move {
                                    let res = retry_cas_request(
                                        &app,
                                        &gid,
                                        cancel_cl.as_ref(),
                                        || fetch_verified_objects_batch(&depot_cl, &hashes, &limits),
                                    )
                                    .await;
                                    drop(permit);
                                    res
                                })));
                            }
                            let Some(handle) = pipeline.pop_front() else {
                                break;
                            };
                            let (objs, wire) = handle.join().await.map_err(|e| anyhow!("{e}"))??;
                            let raw_len: u64 = objs.iter().map(|v| v.len() as u64).sum();
                            tracker_worker
                                .transferred_bytes
                                .fetch_add(wire, Ordering::Relaxed);
                            tracker_worker
                                .processed_bytes
                                .fetch_add(raw_len, Ordering::Relaxed);
                            tracker_worker.report(&work.norm_path, false);
                            writer_tx
                                .send(objs)
                                .await
                                .map_err(|_| anyhow!("CAS chunked file writer stopped unexpectedly"))?;
                        }
                        Ok(())
                    })
                    .await;

                    if let Err(err) = fetch_res {
                        drop(pipeline);
                        drop(writer_tx);
                        let _ = writer_handle.await;
                        return Err(err);
                    }

                    fetcher_ok.store(true, Ordering::Release);
                    drop(writer_tx);
                    writer_handle.await.map_err(|e| anyhow!("{e}"))??;

                    tracker_worker.files_written.fetch_add(1, Ordering::Relaxed);
                    tracker_worker.done_files.fetch_add(1, Ordering::Relaxed);
                    tracker_worker.report(&work.norm_path, false);
                    worker_swaps.push((work.staged_path, work.target_path, work.executable));
                }
                Ok(worker_swaps)
            });
        }

        let mut first_err: Option<anyhow::Error> = None;
        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok(swaps)) => staged_swaps.extend(swaps),
                Ok(Err(err)) => {
                    abort_flag.store(true, Ordering::Relaxed);
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                    join_set.abort_all();
                }
                Err(join_err) if !join_err.is_cancelled() => {
                    abort_flag.store(true, Ordering::Relaxed);
                    if first_err.is_none() {
                        first_err = Some(anyhow!("{join_err}"));
                    }
                    join_set.abort_all();
                }
                Err(_) => {}
            }
        }
        if let Some(err) = first_err {
            return Err(err);
        }
    }

    // 3c: Delta files (reconstructed cleanly with base lookup)
    for (w, rec) in delta_queue {
        if is_cancelled() {
            bail!("Download cancelled");
        }
        let local_ref = &local_by_hash;
        let filesys_ref = &filesys;
        let (bytes, wire, reused) = retry_cas_request(
            app_handle,
            game_id,
            cancel.as_ref(),
            || {
                let mut visited = HashSet::new();
                let depot_ref = depot.as_ref();
                async move {
                    reconstruct_remote_file(
                        depot_ref,
                        filesys_ref,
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
        let part_path = staging_part_path(&w.staged_path);
        filesys.write(&part_path, &bytes)?;
        filesys.rename(&part_path, &w.staged_path)?;
        tracker.files_written.fetch_add(1, Ordering::Relaxed);
        tracker.transferred_bytes.fetch_add(wire, Ordering::Relaxed);
        tracker.reused_bytes.fetch_add(reused, Ordering::Relaxed);
        stats.reused_local_bytes += reused;
        staged_swaps.push((w.staged_path.clone(), w.target_path.clone(), w.executable));
        tracker.processed_bytes.fetch_add(w.size, Ordering::Relaxed);
        tracker.done_files.fetch_add(1, Ordering::Relaxed);
        tracker.report(&w.norm_path, false);
    }

    stats.files_written = tracker.files_written.load(Ordering::Relaxed);
    stats.transferred_bytes = tracker.transferred_bytes.load(Ordering::Relaxed);

    tracker.report("Finalizing", true);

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
    let date_stamp = chrono::Local::now().format("%Y%m%d").to_string();
    for (staged_path, target_path, executable) in staged_swaps {
        if let Some(parent) = target_path.parent() {
            filesys.create_dir_all(parent)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if executable { 0o755 } else { 0o644 };
            let _ = filesys.set_permissions(&staged_path, fs::Permissions::from_mode(mode));
        }
        #[cfg(not(unix))]
        let _ = executable;

        let relative = target_path.strip_prefix(dest_dir)?.to_str().context("Non-UTF-8 install path")?;
        match cas_install::replace_file_with_policy(
            filesys,
            relative,
            &staged_path,
            installed_tree.as_ref(),
            conflict_policy,
            Some(&date_stamp),
        )? {
            cas_install::ReplaceOutcome::Replaced => {}
            cas_install::ReplaceOutcome::BackedUp(_) => {
                stats.files_backed_up += 1;
                log::info!("Preserved locally changed file in .drop-cas-backups: {relative}");
            }
            cas_install::ReplaceOutcome::Renamed(sibling) => {
                stats.files_backed_up += 1;
                log::info!(
                    "Renamed locally changed file {relative} -> {}",
                    sibling.display()
                );
            }
            cas_install::ReplaceOutcome::Overwritten => {
                log::info!("Overwrote locally changed file per user choice: {relative}");
            }
        }
    }
    stats.files_removed = cas_install::remove_obsolete(&filesys, installed_tree.as_ref(), &target_tree)?;

    // Persist `.drop-cas-tree.json` marker and `.drop-cas-mtimes.json` cache, then clean up staging
    let marker_tmp = staging_dir.join(INSTALLED_TREE_FILE);
    filesys.write(&marker_tmp, &serde_json::to_vec(&target_tree)?)?;
    filesys.rename(&marker_tmp, &dest_dir.join(INSTALLED_TREE_FILE))?;
    if let Err(error) = cas_install::write_installed_mtimes(filesys, &target_tree) {
        log::warn!(
            "Failed to write {}: {error:#}",
            cas_install::INSTALLED_MTIMES
        );
        let _ = filesys.remove_file(&dest_dir.join(cas_install::INSTALLED_MTIMES));
    }
    let _ = filesys.remove_dir_all(&staging_dir);

    Ok(stats)
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    #[tokio::test]
    async fn http_limits_check_declared_and_chunked_response_bodies() {
        use tokio::io::AsyncWriteExt;
        for body in [
            "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndata",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\ndata\r\n0\r\n\r\n",
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                socket.write_all(body.as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
            });
            let response = reqwest::get(format!("http://{address}")).await.unwrap();
            assert!(read_cas_response(response, 3).await.is_err());
            server.await.unwrap();
        }
    }

    #[test]
    fn compressed_objects_cannot_expand_past_the_recipe_size() {
        let raw = vec![0; 1024 * 1024];
        let mut frame = b"DCAS\x01\x01\x00\x00".to_vec();
        frame.extend(zstd::bulk::compress(&raw, 3).unwrap());
        let hash = blake3_hex(&raw);
        assert!(decode_framed_object(&frame, &hash, 100).is_err());
        assert_eq!(decode_framed_object(&frame, &hash, raw.len() as u64).unwrap(), raw);
    }

    #[tokio::test]
    async fn abandoning_a_batch_cancels_its_background_request() {
        let (finished, waiting) = tokio::sync::oneshot::channel::<()>();
        let task = AbortOnDropTask(tokio::spawn(async move {
            let _finished = finished;
            std::future::pending::<()>().await;
        }));
        drop(task);
        assert!(waiting.await.is_err());
    }

    #[test]
    fn automatic_requests_respect_update_preferences_and_pinning() {
        assert!(should_check_cas_updates("track", true, true));
        assert!(!should_check_cas_updates("track", true, false));
        assert!(!should_check_cas_updates("track", false, true));
        assert!(!should_check_cas_updates("snapshot", true, true));
        assert!(!should_check_cas_updates("tag", true, true));
    }

    #[tokio::test]
    async fn uninstall_waits_for_confirmed_cleanup_and_observes_prior_completion() {
        let (finished, waiting) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(wait_for_cas_cleanup(Some(waiting.clone())));
        tokio::task::yield_now().await;
        assert!(!task.is_finished());
        finished.send_replace(true);
        task.await.unwrap().unwrap();
        wait_for_cas_cleanup(Some(waiting)).await.unwrap();
    }

    #[tokio::test]
    async fn a_failed_downloader_cannot_authorize_destructive_cleanup() {
        let (finished, waiting) = tokio::sync::watch::channel(false);
        drop(finished);
        assert!(wait_for_cas_cleanup(Some(waiting)).await.is_err());
    }

    #[test]
    fn pending_download_defaults_conflict_policy_when_omitted() {
        let legacy_json = r#"{
            "gameId": "game-1",
            "gameName": "Test",
            "treeHash": "abc",
            "refKind": "track",
            "refName": "stable",
            "destDir": "/tmp/game"
        }"#;
        let parsed: CasPendingDownload = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.conflict_policy, cas_install::ConflictPolicy::Backup);
    }

    #[test]
    fn depot_grant_path_validation_and_refresh_window() {
        assert!(validate_depot_path("/api/v1/depot/cas"));
        assert!(!validate_depot_path("/api/v1/cas/client/games/1"));
        assert!(!validate_depot_path("https://evil.example/api/v1/depot/cas"));
        assert!(!validate_depot_path("/api/v1/depot/../admin"));
        assert!(!validate_depot_path("/api/v1/depot/cas?foo=bar"));

        let grant = CasDownloadGrant {
            token: "t".into(),
            expires_at: 1_000,
            depot_path: "/api/v1/depot/cas".into(),
            max_batch: 512,
            max_batch_wire_bytes: 134_217_728,
        };
        assert!(grant_is_fresh(&grant, 939));
        assert!(!grant_is_fresh(&grant, 940));
        assert!(!grant_is_fresh(&grant, 1_005));
    }

    #[test]
    fn rolling_speed_ignores_stale_idle_time() {
        let mut samples = VecDeque::new();
        let start = Instant::now();
        // Initial stall: 0 bytes for 60 seconds
        assert_eq!(compute_rolling_speed(&mut samples, start, 0, start), 0.0);
        let t1 = start + Duration::from_secs(60);
        assert!(compute_rolling_speed(&mut samples, t1, 0, start) < 1.0);
        // Fast burst over 1 second (100 MB/s) -> rolling window ignores the 60s stall
        let t2 = t1 + Duration::from_secs(1);
        let speed = compute_rolling_speed(&mut samples, t2, 100_000_000, start);
        assert!(
            speed > 90_000_000.0 && speed < 110_000_000.0,
            "unexpected rolling speed: {speed}"
        );
    }

    #[test]
    fn parallel_batch_decode_preserves_order_and_rejects_corruption() {
        let raw_items: Vec<Vec<u8>> = vec![
            b"first raw object payload".to_vec(),
            vec![b'z'; 65_536],
            b"third small payload".to_vec(),
        ];
        let mut hashes = Vec::new();
        let mut limits = Vec::new();
        let mut body = Vec::new();

        for (idx, raw) in raw_items.iter().enumerate() {
            hashes.push(blake3_hex(raw));
            limits.push(raw.len() as u64);
            let mut frame = Vec::new();
            if idx == 1 {
                frame.extend_from_slice(b"DCAS\x01\x01\x00\x00");
                frame.extend_from_slice(&zstd::bulk::compress(raw, 3).unwrap());
            } else {
                frame.extend_from_slice(b"DCAS\x01\x00\x00\x00");
                frame.extend_from_slice(raw);
            }
            body.extend_from_slice(&(frame.len() as u32).to_le_bytes());
            body.extend_from_slice(&frame);
        }

        let decoded = decode_object_batch_frames(body.clone(), hashes.clone(), limits.clone()).unwrap();
        assert_eq!(decoded, raw_items);

        let mut bad_hashes = hashes.clone();
        bad_hashes[1] = "0".repeat(64);
        assert!(decode_object_batch_frames(body.clone(), bad_hashes, limits.clone()).is_err());

        let mut too_small_limits = limits;
        too_small_limits[0] = 4;
        assert!(decode_object_batch_frames(body, hashes, too_small_limits).is_err());
    }
}
