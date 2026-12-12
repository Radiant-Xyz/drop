use std::sync::nonpoison::Mutex;

use async_trait::async_trait;
use client::{app_state::AppState, app_status::AppStatus};
use database::{
    GameDownloadStatus, GameVersion, borrow_db_checked, borrow_db_mut_checked,
    models::data::ApplicationTransientStatus,
};
use log::warn;
use process::PROCESS_MANAGER;
use remote::utils::DROP_APP_HANDLE;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    games::{VersionDownloadOption, fetch_game_version_options},
    scheduler::ScheduleTask,
};

#[derive(Clone, Serialize)]
struct UpdateStatusEventPayload {
    status: (
        Option<GameDownloadStatus>,
        Option<ApplicationTransientStatus>,
    ),
}

/// Immediately check whether a newer version is available for a single
/// installed game and emit `update_game/<game_id>` if the status changed.
pub async fn check_game_update(
    app_handle: &AppHandle,
    game_id: &str,
) -> Result<(), anyhow::Error> {
    let installed_version: Option<GameVersion> = {
        let db_lock = borrow_db_checked();
        db_lock
            .applications
            .game_statuses
            .get(game_id)
            .and_then(|v| match v {
                GameDownloadStatus::Installed { version_id, .. } => Some(version_id),
                _ => None,
            })
            .and_then(|version_id| db_lock.applications.game_versions.get(version_id))
            .filter(|v| v.user_configuration.enable_updates)
            .cloned()
    };

    let Some(version) = installed_version else {
        return crate::cas::check_cas_game_update(app_handle, game_id).await;
    };

    if version.version_id.starts_with("cas:") {
        return crate::cas::check_cas_game_update(app_handle, game_id).await;
    }

    let state = app_handle.state::<Mutex<AppState>>();
    let version_options = fetch_game_version_options(version.game_id.clone(), state).await?;

    let valid_options: Vec<VersionDownloadOption> = {
        let process_manager_lock = PROCESS_MANAGER.lock();
        version_options
            .into_iter()
            .filter(|v| process_manager_lock.valid_platform(&v.platform))
            .collect()
    };

    let Some(latest) = valid_options.first() else {
        warn!("found no versions for game id: {}", version.game_id);
        return Ok(());
    };

    let updated_status = {
        let mut db_lock = borrow_db_mut_checked();
        let game_status = db_lock
            .applications
            .game_statuses
            .get_mut(&version.game_id)
            .ok_or_else(|| anyhow::anyhow!("missing game status for {}", version.game_id))?;

        let mut changed = false;
        if let GameDownloadStatus::Installed {
            update_available, ..
        } = game_status
        {
            let next = latest.version_id != version.version_id;
            if *update_available != next {
                *update_available = next;
                changed = true;
            }
        }
        if changed {
            Some(game_status.clone())
        } else {
            None
        }
    };

    if let Some(status) = updated_status {
        let _ = app_handle.emit(
            &format!("update_game/{}", version.game_id),
            UpdateStatusEventPayload {
                status: (Some(status), None),
            },
        );
    }

    Ok(())
}

pub struct GameUpdater {
    no_internet: bool,
}

impl GameUpdater {
    pub fn new() -> Self {
        GameUpdater { no_internet: false }
    }
}

/*
This implementation is kinda inefficient because we can't hold the locks across await boundaries,
which means we constantly lock and unlock certain objects. It doesn't matter though, because this
doesn't have to be fast.
*/
#[async_trait]
impl ScheduleTask for GameUpdater {
    fn timeframe(&mut self) -> usize {
        if self.no_internet { 5 } else { 30 }
    }

    async fn call(&mut self) -> Result<(), anyhow::Error> {
        let app_handle = DROP_APP_HANDLE.lock().await;
        let app_handle = app_handle
            .as_ref()
            .ok_or(anyhow::anyhow!("game update task ran before setup"))?;
        let state = app_handle.state::<Mutex<AppState>>();
        {
            let state_lock = state.lock();
            if state_lock.status == AppStatus::Offline {
                self.no_internet = true;
                return Ok(());
            };
        };

        self.no_internet = false;

        let to_check: Vec<GameVersion> = {
            let db_lock = borrow_db_checked();

            

            db_lock
                .applications
                .game_statuses
                .values()
                .map(|v| match v {
                    GameDownloadStatus::Installed { version_id, .. } => Some(version_id),
                    _ => None,
                })
                .map(|v| {
                    v.and_then(|version_id| db_lock.applications.game_versions.get(version_id))
                })
                .filter(|v| {
                    v.map(|v| v.user_configuration.enable_updates)
                        .unwrap_or(false)
                })
                .map(|v| v.cloned().unwrap())
                .collect()
        };

        for version in to_check {
            if let Err(err) = check_game_update(app_handle, &version.game_id).await {
                warn!(
                    "failed to check for update for game id {}: {:?}",
                    version.game_id, err
                );
            }
        }

        crate::cas::check_all_cas_game_updates(app_handle).await;

        Ok(())
    }
}
