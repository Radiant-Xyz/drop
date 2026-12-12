use std::{sync::nonpoison::Mutex, time::Duration};

use client::{app_state::AppState, app_status::AppStatus};
use log::{debug, info, warn};
use remote::{
    auth::generate_authorization_header,
    requests::generate_url,
    utils::DROP_CLIENT_ASYNC,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerLiveEvent {
    VersionAvailable {
        #[serde(rename = "gameId")]
        game_id: String,
        #[serde(rename = "versionId")]
        #[allow(dead_code)]
        version_id: Option<String>,
    },
    GameUpdated {
        #[serde(rename = "gameId")]
        game_id: String,
    },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientEventPayload {
    game_id: String,
}

/// Spawn a lightweight background SSE listener connected to
/// `GET /api/v1/client/events` so the server can push new-version and
/// metadata-change notifications to the desktop client in real time.
pub fn spawn_client_event_listener(app_handle: AppHandle) {
    tauri::async_runtime::spawn(async move {
        const BACKOFF_SECS: &[u64] = &[2, 4, 8, 15, 30];
        let mut attempt = 0usize;

        loop {
            let signed_in = match app_handle.try_state::<Mutex<AppState>>() {
                Some(state) => state.lock().status == AppStatus::SignedIn,
                None => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    continue;
                }
            };

            if !signed_in {
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }

            match listen_once(&app_handle).await {
                Ok(()) => {
                    attempt = 0;
                    debug!("client event stream closed cleanly; reconnecting");
                }
                Err(err) => {
                    let delay = BACKOFF_SECS[attempt.min(BACKOFF_SECS.len() - 1)];
                    warn!(
                        "client event stream disconnected ({err}); reconnecting in {delay}s"
                    );
                    attempt = attempt.saturating_add(1);
                    tokio::time::sleep(Duration::from_secs(delay)).await;
                }
            }
        }
    });
}

async fn listen_once(app_handle: &AppHandle) -> Result<(), anyhow::Error> {
    let url = generate_url(&["/api/v1/client/events"], &[])?;
    let mut resp = DROP_CLIENT_ASYNC
        .get(url)
        .header("Authorization", generate_authorization_header())
        .header("Accept", "text/event-stream")
        .send()
        .await?;

    if !resp.status().is_success() {
        anyhow::bail!("unexpected status {}", resp.status());
    }

    info!("connected to server live event stream");
    let mut buffer = String::new();

    while let Some(chunk) = resp.chunk().await? {
        buffer.push_str(&String::from_utf8_lossy(&chunk));

        while let Some(nl_idx) = buffer.find('\n') {
            let line = buffer[..nl_idx].trim_end_matches('\r').to_string();
            buffer.drain(..=nl_idx);

            let Some(payload) = line.strip_prefix("data:") else {
                continue;
            };
            let trimmed = payload.trim();
            if trimmed.is_empty() {
                continue;
            }

            match serde_json::from_str::<ServerLiveEvent>(trimmed) {
                Ok(ServerLiveEvent::VersionAvailable { game_id, .. }) => {
                    debug!("received version_available event for game {game_id}");
                    if let Err(err) =
                        crate::updates::check_game_update(app_handle, &game_id).await
                    {
                        warn!(
                            "failed to refresh update status for game {game_id}: {err:?}"
                        );
                    }
                    let _ = app_handle.emit(
                        "client_event/version_available",
                        ClientEventPayload { game_id },
                    );
                }
                Ok(ServerLiveEvent::GameUpdated { game_id }) => {
                    debug!("received game_updated event for game {game_id}");
                    let _ = app_handle.emit(
                        "client_event/game_updated",
                        ClientEventPayload { game_id },
                    );
                }
                Err(err) => {
                    debug!("ignoring unrecognized server event '{trimmed}': {err}");
                }
            }
        }
    }

    Ok(())
}
