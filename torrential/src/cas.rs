//! Self-contained CAS object serving module mounted on `/api/v1/depot/cas/*`.
//!
//! Drop's Node server remains the control plane (authentication, age checks,
//! snapshots, tracks) and mints short-lived HMAC-SHA256 download grants.
//! Torrential verifies the grant, caches the reachable object closure for the
//! granted tree hash, and streams batches directly from disk in Rust.

use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read as _,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    body::Body,
    extract::{Path as AxumPath, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::{BufMut, Bytes, BytesMut};
use dashmap::DashMap;
use droplet_types::{CAS_TREE_FORMAT, FileRecipe, FileRecipeRecord, TreeManifest};
use futures_util::stream;
use log::{debug, warn};
use pin_project_lite::pin_project;
use ring::hmac;
use serde::Deserialize;
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore};
use tokio_util::io::ReaderStream;

pub const DEPOT_HEADER: &str = "x-drop-cas-depot";
pub const DEPOT_HEADER_VALUE: &str = "torrential";

const MAX_BATCH: usize = 512;
const MAX_DELTA_DEPTH: u8 = 32;
const CLOSURE_CACHE_TTL: Duration = Duration::from_mins(10);
const CLOSURE_CACHE_MAX_ENTRIES: usize = 64;
const MAX_CONCURRENT_BATCHES: usize = 8;
const MAX_IO_WORKERS: usize = 8;

#[allow(clippy::struct_field_names)]
#[derive(Deserialize)]
struct TransferLimits {
    #[serde(rename = "tree_json_bytes")]
    tree_json_max: u64,
    #[serde(rename = "recipe_json_bytes")]
    recipe_json_max: u64,
    #[serde(rename = "recipe_batch_json_bytes")]
    recipe_batch_json_max: u64,
    #[serde(rename = "object_batch_wire_bytes")]
    object_batch_wire_max: u64,
}

impl Default for TransferLimits {
    fn default() -> Self {
        Self {
            tree_json_max: 268_435_456,
            recipe_json_max: 16_777_216,
            recipe_batch_json_max: 134_217_728,
            object_batch_wire_max: 134_217_728,
        }
    }
}

static TRANSFER_LIMITS: LazyLock<TransferLimits> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../libraries/cas_install/transfer-limits.json"))
        .unwrap_or_default()
});

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CasGrantPayload {
    v: u8,
    #[allow(dead_code)]
    game_id: String,
    tree_hash: String,
    cas_dir: String,
    exp: u64,
}

#[derive(Deserialize)]
struct BatchHashRequest {
    hashes: Vec<String>,
}

struct CachedClosure {
    objects: HashSet<[u8; 32]>,
    recipes: HashSet<[u8; 32]>,
    loaded_at: Instant,
}

struct ClosureSlot {
    cell: OnceCell<Arc<CachedClosure>>,
}

pub struct CasDepotState {
    hmac_key: Option<hmac::Key>,
    closures: DashMap<(PathBuf, String), Arc<ClosureSlot>>,
    batch_semaphore: Arc<Semaphore>,
}

impl CasDepotState {
    #[must_use]
    pub fn from_env() -> Arc<Self> {
        let hmac_key = std::env::var("DROP_CAS_GRANT_SECRET")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| value.len() >= 32)
            .map(|secret| hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()));
        if hmac_key.is_none() {
            warn!("DROP_CAS_GRANT_SECRET is unset or too short; Torrential CAS routes will return 503");
        }
        Arc::new(Self {
            hmac_key,
            closures: DashMap::new(),
            batch_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_BATCHES)),
        })
    }

    #[must_use]
    pub fn with_secret(secret: &[u8]) -> Arc<Self> {
        Arc::new(Self {
            hmac_key: Some(hmac::Key::new(hmac::HMAC_SHA256, secret)),
            closures: DashMap::new(),
            batch_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_BATCHES)),
        })
    }

    fn verify_grant(&self, headers: &HeaderMap) -> Result<CasGrantPayload, StatusCode> {
        let Some(key) = &self.hmac_key else {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        };
        let Some(raw_auth) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        else {
            return Err(StatusCode::UNAUTHORIZED);
        };
        let Some(token) = raw_auth.strip_prefix("Bearer ").map(str::trim) else {
            return Err(StatusCode::UNAUTHORIZED);
        };

        let mut parts = token.split('.');
        let (Some(version), Some(payload_b64), Some(sig_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(StatusCode::UNAUTHORIZED);
        };
        if version != "v1" {
            return Err(StatusCode::UNAUTHORIZED);
        }

        let sig_bytes = URL_SAFE_NO_PAD
            .decode(sig_b64.as_bytes())
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
        let signing_input = format!("{version}.{payload_b64}");
        if hmac::verify(key, signing_input.as_bytes(), &sig_bytes).is_err() {
            return Err(StatusCode::UNAUTHORIZED);
        }

        let payload_bytes = URL_SAFE_NO_PAD
            .decode(payload_b64.as_bytes())
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
        let payload: CasGrantPayload =
            serde_json::from_slice(&payload_bytes).map_err(|_| StatusCode::UNAUTHORIZED)?;

        if payload.v != 1
            || parse_cas_hash(&payload.tree_hash).is_none()
            || payload.cas_dir.is_empty()
            || !Path::new(&payload.cas_dir).is_absolute()
        {
            return Err(StatusCode::UNAUTHORIZED);
        }

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .as_secs();
        if now > payload.exp {
            return Err(StatusCode::UNAUTHORIZED);
        }

        Ok(payload)
    }

    async fn get_closure(
        &self,
        cas_dir: &Path,
        tree_hash: &str,
    ) -> Result<Arc<CachedClosure>, StatusCode> {
        let key = (cas_dir.to_path_buf(), tree_hash.to_owned());
        if let Some(existing) = self.closures.get(&key)
            && let Some(cached) = existing.cell.get()
        {
            if cached.loaded_at.elapsed() < CLOSURE_CACHE_TTL {
                return Ok(Arc::clone(cached));
            }
            drop(existing);
            self.closures.remove(&key);
        }

        if self.closures.len() >= CLOSURE_CACHE_MAX_ENTRIES {
            let stale_keys: Vec<(PathBuf, String)> = self
                .closures
                .iter()
                .filter_map(|entry| {
                    let cached = entry.value().cell.get()?;
                    (cached.loaded_at.elapsed() >= CLOSURE_CACHE_TTL)
                        .then(|| entry.key().clone())
                })
                .collect();
            for stale in stale_keys {
                self.closures.remove(&stale);
            }
            if self.closures.len() >= CLOSURE_CACHE_MAX_ENTRIES
                && let Some(evict) = self.closures.iter().next().map(|e| e.key().clone())
            {
                self.closures.remove(&evict);
            }
        }

        let slot = self
            .closures
            .entry(key.clone())
            .or_insert_with(|| {
                Arc::new(ClosureSlot {
                    cell: OnceCell::new(),
                })
            })
            .clone();

        let cas_dir_owned = cas_dir.to_path_buf();
        let tree_hash_owned = tree_hash.to_owned();
        let loaded = slot
            .cell
            .get_or_try_init(|| async move {
                let (objects, recipes) = tokio::task::spawn_blocking(move || {
                    load_tree_closure(&cas_dir_owned, &tree_hash_owned)
                })
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;
                Ok(Arc::new(CachedClosure {
                    objects,
                    recipes,
                    loaded_at: Instant::now(),
                }))
            })
            .await;

        if loaded.is_err() {
            self.closures.remove(&key);
        }
        loaded.cloned()
    }
}

pub fn router(state: Arc<CasDepotState>) -> Router {
    Router::new()
        .route("/api/v1/depot/cas/objects/batch", post(serve_object_batch))
        .route("/api/v1/depot/cas/objects/{hash}", get(serve_single_object))
        .route("/api/v1/depot/cas/recipes/batch", post(serve_recipe_batch))
        .route("/api/v1/depot/cas/recipes/{hash}", get(serve_single_recipe))
        .with_state(state)
        .layer(middleware::map_response(attach_depot_headers))
}

async fn attach_depot_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static(DEPOT_HEADER),
        HeaderValue::from_static(DEPOT_HEADER_VALUE),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

fn parse_cas_hash(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || raw.bytes().any(|b| !matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let mut out = [0u8; 32];
    hex::decode_to_slice(raw.as_bytes(), &mut out).ok()?;
    Some(out)
}

fn object_path(cas_dir: &Path, hash: &str) -> PathBuf {
    cas_dir
        .join("objects")
        .join(&hash[..2])
        .join(&hash[2..4])
        .join(hash)
}

fn recipe_path(cas_dir: &Path, hash: &str) -> PathBuf {
    cas_dir
        .join("recipes")
        .join(&hash[..2])
        .join(format!("{hash}.json.zst"))
}

fn tree_path(cas_dir: &Path, hash: &str) -> PathBuf {
    cas_dir
        .join("trees")
        .join(&hash[..2])
        .join(format!("{hash}.json.zst"))
}

fn open_regular_nofollow(path: &Path) -> Result<(fs::File, u64), StatusCode> {
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt as _;
        match fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
        {
            Ok(file) => file,
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    || error.raw_os_error() == Some(libc::ELOOP) =>
            {
                return Err(StatusCode::NOT_FOUND);
            }
            Err(_) => return Err(StatusCode::INTERNAL_SERVER_ERROR),
        }
    };
    #[cfg(not(unix))]
    let file = {
        let sym_meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(StatusCode::NOT_FOUND);
            }
            Err(_) => return Err(StatusCode::INTERNAL_SERVER_ERROR),
        };
        if !sym_meta.is_file() {
            return Err(StatusCode::NOT_FOUND);
        }
        match fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(StatusCode::NOT_FOUND);
            }
            Err(_) => return Err(StatusCode::INTERNAL_SERVER_ERROR),
        }
    };

    let meta = file
        .metadata()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !meta.is_file() {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok((file, meta.len()))
}

fn read_bounded_zstd_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>, StatusCode> {
    let (file, file_len) = open_regular_nofollow(path)?;
    let compressed_limit = max_bytes
        .saturating_add(max_bytes / 128)
        .saturating_add(1024);
    if file_len > compressed_limit {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let decoder = zstd::stream::read::Decoder::new(file.take(compressed_limit.saturating_add(1)))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut buf = Vec::new();
    decoder
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if u64::try_from(buf.len()).unwrap_or(u64::MAX) > max_bytes {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    Ok(buf)
}

fn io_worker_count(task_len: usize) -> usize {
    std::thread::available_parallelism()
        .map_or(1, std::num::NonZero::get)
        .min(MAX_IO_WORKERS)
        .min(task_len)
        .max(1)
}

fn parse_recipe_wave(
    cas_dir: &Path,
    wave: &[(String, [u8; 32])],
) -> Result<(Vec<[u8; 32]>, Vec<String>), StatusCode> {
    let workers = io_worker_count(wave.len());
    let next_idx = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<StatusCode>> = Mutex::new(None);
    let recipe_max = TRANSFER_LIMITS.recipe_json_max;

    let mut objects = Vec::new();
    let mut next_bases = Vec::new();

    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            handles.push(scope.spawn(|| {
                let mut local_objs = Vec::new();
                let mut local_bases = Vec::new();
                while !failed.load(Ordering::Relaxed) {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    let Some((file_hash, _)) = wave.get(idx) else {
                        break;
                    };
                    let res = (|| -> Result<(), StatusCode> {
                        let recipe_bytes =
                            read_bounded_zstd_file(&recipe_path(cas_dir, file_hash), recipe_max)?;
                        let record: FileRecipeRecord = serde_json::from_slice(&recipe_bytes)
                            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
                        if record.file_hash != *file_hash {
                            return Err(StatusCode::INTERNAL_SERVER_ERROR);
                        }
                        match record.recipe {
                            FileRecipe::Whole { object, .. } => {
                                let raw = parse_cas_hash(&object)
                                    .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
                                local_objs.push(raw);
                            }
                            FileRecipe::Chunked { chunks } => {
                                for chunk in chunks {
                                    let raw = parse_cas_hash(&chunk.object)
                                        .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
                                    local_objs.push(raw);
                                }
                            }
                            FileRecipe::Delta {
                                base_file_hash,
                                delta_object,
                                ..
                            } => {
                                let raw = parse_cas_hash(&delta_object)
                                    .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
                                local_objs.push(raw);
                                local_bases.push(base_file_hash);
                            }
                        }
                        Ok(())
                    })();
                    if let Err(code) = res {
                        failed.store(true, Ordering::Relaxed);
                        if let Ok(mut guard) = first_err.lock()
                            && guard.is_none()
                        {
                            *guard = Some(code);
                        }
                        break;
                    }
                }
                (local_objs, local_bases)
            }));
        }

        for handle in handles {
            if let Ok((local_objs, local_bases)) = handle.join() {
                objects.extend(local_objs);
                next_bases.extend(local_bases);
            } else {
                failed.store(true, Ordering::Relaxed);
                if let Ok(mut guard) = first_err.lock()
                    && guard.is_none()
                {
                    *guard = Some(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
    });

    if let Ok(guard) = first_err.lock()
        && let Some(err) = *guard
    {
        return Err(err);
    }
    Ok((objects, next_bases))
}

type ClosureSets = (HashSet<[u8; 32]>, HashSet<[u8; 32]>);

fn load_tree_closure(
    cas_dir: &Path,
    tree_hash: &str,
) -> Result<ClosureSets, StatusCode> {
    let tree_bytes =
        read_bounded_zstd_file(&tree_path(cas_dir, tree_hash), TRANSFER_LIMITS.tree_json_max)?;
    let tree: TreeManifest =
        serde_json::from_slice(&tree_bytes).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if tree.format != CAS_TREE_FORMAT {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }

    let mut objects = HashSet::new();
    let mut visited_recipes = HashSet::new();
    let mut wave: Vec<(String, [u8; 32])> = Vec::with_capacity(tree.files.len());
    for file in tree.files {
        let Some(digest) = parse_cas_hash(&file.file_hash) else {
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        };
        if visited_recipes.insert(digest) {
            wave.push((file.file_hash, digest));
        }
    }

    for depth in 0..=MAX_DELTA_DEPTH {
        if wave.is_empty() {
            break;
        }
        let (wave_objects, next_bases) = parse_recipe_wave(cas_dir, &wave)?;
        objects.extend(wave_objects);
        if next_bases.is_empty() {
            break;
        }
        if depth == MAX_DELTA_DEPTH {
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
        let mut next_wave = Vec::new();
        for base_hash in next_bases {
            let Some(digest) = parse_cas_hash(&base_hash) else {
                return Err(StatusCode::INTERNAL_SERVER_ERROR);
            };
            if visited_recipes.insert(digest) {
                next_wave.push((base_hash, digest));
            }
        }
        wave = next_wave;
    }

    debug!(
        "cached CAS closure for tree {tree_hash} ({} recipes, {} reachable objects)",
        visited_recipes.len(),
        objects.len()
    );
    Ok((objects, visited_recipes))
}

pin_project! {
    struct PermitStream<S> {
        #[pin]
        inner: S,
        _permit: OwnedSemaphorePermit,
    }
}

impl<S, T> futures_util::Stream for PermitStream<S>
where
    S: futures_util::Stream<Item = T>,
{
    type Item = T;

    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.project().inner.poll_next(cx)
    }
}

fn read_object_batch_parallel(
    paths: &[PathBuf],
    max_wire_bytes: u64,
) -> Result<(Vec<Bytes>, u64), StatusCode> {
    let workers = io_worker_count(paths.len());
    let next_idx = AtomicUsize::new(0);
    let wire_len = AtomicU64::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<StatusCode>> = Mutex::new(None);
    let mut results: Vec<(usize, Bytes)> = Vec::with_capacity(paths.len());

    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            handles.push(scope.spawn(|| {
                let mut local = Vec::new();
                while !failed.load(Ordering::Relaxed) {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    let Some(path) = paths.get(idx) else {
                        break;
                    };
                    let res = (|| -> Result<Bytes, StatusCode> {
                        let (mut file, file_len) = open_regular_nofollow(path)?;
                        let len_u32 =
                            u32::try_from(file_len).map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
                        let frame_len = 4u64.saturating_add(u64::from(len_u32));
                        let prev = wire_len.fetch_add(frame_len, Ordering::Relaxed);
                        if prev.saturating_add(frame_len) > max_wire_bytes {
                            return Err(StatusCode::PAYLOAD_TOO_LARGE);
                        }
                        let expected_usize =
                            usize::try_from(len_u32).map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
                        let mut out = BytesMut::with_capacity(4 + expected_usize);
                        out.put_u32_le(len_u32);
                        out.resize(4 + expected_usize, 0);
                        file.read_exact(&mut out[4..4 + expected_usize])
                            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
                        Ok(out.freeze())
                    })();
                    match res {
                        Ok(bytes) => local.push((idx, bytes)),
                        Err(code) => {
                            failed.store(true, Ordering::Relaxed);
                            if let Ok(mut guard) = first_err.lock()
                                && guard.is_none()
                            {
                                *guard = Some(code);
                            }
                            break;
                        }
                    }
                }
                local
            }));
        }

        for handle in handles {
            if let Ok(local) = handle.join() {
                results.extend(local);
            } else {
                failed.store(true, Ordering::Relaxed);
                if let Ok(mut guard) = first_err.lock()
                    && guard.is_none()
                {
                    *guard = Some(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
    });

    if let Ok(guard) = first_err.lock()
        && let Some(err) = *guard
    {
        return Err(err);
    }

    let mut ordered = vec![Bytes::new(); paths.len()];
    for (idx, chunk) in results {
        if let Some(slot) = ordered.get_mut(idx) {
            *slot = chunk;
        }
    }
    Ok((ordered, wire_len.load(Ordering::Relaxed)))
}

async fn serve_object_batch(
    State(state): State<Arc<CasDepotState>>,
    headers: HeaderMap,
    Json(body): Json<BatchHashRequest>,
) -> Result<Response, StatusCode> {
    let grant = state.verify_grant(&headers)?;

    if body.hashes.is_empty() {
        return Ok((
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/octet-stream")],
            Body::empty(),
        )
            .into_response());
    }
    if body.hashes.len() > MAX_BATCH {
        return Err(StatusCode::BAD_REQUEST);
    }

    let mut decoded_hashes = Vec::with_capacity(body.hashes.len());
    for raw in &body.hashes {
        let Some(parsed) = parse_cas_hash(raw) else {
            return Err(StatusCode::BAD_REQUEST);
        };
        decoded_hashes.push(parsed);
    }

    let cas_dir = PathBuf::from(&grant.cas_dir);
    let closure = state.get_closure(&cas_dir, &grant.tree_hash).await?;
    for digest in &decoded_hashes {
        if !closure.objects.contains(digest) {
            return Err(StatusCode::NOT_FOUND);
        }
    }

    let paths: Vec<PathBuf> = body
        .hashes
        .iter()
        .map(|h| object_path(&cas_dir, h))
        .collect();
    let max_wire_bytes = TRANSFER_LIMITS.object_batch_wire_max;

    let permit = Arc::clone(&state.batch_semaphore)
        .acquire_owned()
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;

    let (chunks, total_wire_len) =
        tokio::task::spawn_blocking(move || read_object_batch_parallel(&paths, max_wire_bytes))
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    let len_header = HeaderValue::from_str(&total_wire_len.to_string())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    resp_headers.insert(header::CONTENT_LENGTH, len_header);

    let body_stream = PermitStream {
        inner: stream::iter(chunks.into_iter().map(Ok::<Bytes, std::io::Error>)),
        _permit: permit,
    };
    Ok((resp_headers, Body::from_stream(body_stream)).into_response())
}

async fn serve_single_object(
    State(state): State<Arc<CasDepotState>>,
    headers: HeaderMap,
    AxumPath(hash): AxumPath<String>,
) -> Result<Response, StatusCode> {
    let grant = state.verify_grant(&headers)?;
    let Some(digest) = parse_cas_hash(&hash) else {
        return Err(StatusCode::BAD_REQUEST);
    };

    let cas_dir = PathBuf::from(&grant.cas_dir);
    let closure = state.get_closure(&cas_dir, &grant.tree_hash).await?;
    if !closure.objects.contains(&digest) {
        return Err(StatusCode::NOT_FOUND);
    }

    let path = object_path(&cas_dir, &hash);
    let (std_file, file_len) =
        tokio::task::spawn_blocking(move || open_regular_nofollow(&path))
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;
    let file = tokio::fs::File::from_std(std_file);

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    let len_header = HeaderValue::from_str(&file_len.to_string())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    resp_headers.insert(header::CONTENT_LENGTH, len_header);

    Ok((resp_headers, Body::from_stream(ReaderStream::new(file))).into_response())
}

fn read_recipe_batch_parallel(
    cas_dir: &Path,
    hashes: &[String],
    max_batch_bytes: u64,
) -> Result<Bytes, StatusCode> {
    let workers = io_worker_count(hashes.len());
    let next_idx = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<StatusCode>> = Mutex::new(None);
    let mut decoded: Vec<Vec<u8>> = vec![Vec::new(); hashes.len()];
    let results: Mutex<HashMap<usize, Vec<u8>>> = Mutex::new(HashMap::with_capacity(hashes.len()));
    let recipe_max = TRANSFER_LIMITS.recipe_json_max;

    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            handles.push(scope.spawn(|| {
                let mut local = Vec::new();
                while !failed.load(Ordering::Relaxed) {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    let Some(hash) = hashes.get(idx) else {
                        break;
                    };
                    match read_bounded_zstd_file(&recipe_path(cas_dir, hash), recipe_max) {
                        Ok(json) => local.push((idx, json)),
                        Err(code) => {
                            failed.store(true, Ordering::Relaxed);
                            if let Ok(mut guard) = first_err.lock()
                                && guard.is_none()
                            {
                                *guard = Some(code);
                            }
                            break;
                        }
                    }
                }
                if !local.is_empty()
                    && let Ok(mut guard) = results.lock()
                {
                    for (idx, json) in local {
                        guard.insert(idx, json);
                    }
                }
            }));
        }
        for handle in handles {
            if handle.join().is_err() {
                failed.store(true, Ordering::Relaxed);
                if let Ok(mut guard) = first_err.lock()
                    && guard.is_none()
                {
                    *guard = Some(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
    });

    if let Ok(guard) = first_err.lock()
        && let Some(err) = *guard
    {
        return Err(err);
    }

    if let Ok(mut map) = results.lock() {
        for (idx, slot) in decoded.iter_mut().enumerate() {
            let Some(json) = map.remove(&idx) else {
                return Err(StatusCode::INTERNAL_SERVER_ERROR);
            };
            *slot = json;
        }
    }

    let mut total_len = 14usize; // {"recipes":{}}
    for (idx, (hash, json)) in hashes.iter().zip(decoded.iter()).enumerate() {
        let key_overhead = usize::from(idx > 0) + 1 + hash.len() + 2; // ,"hash":
        total_len = total_len
            .checked_add(key_overhead)
            .and_then(|v| v.checked_add(json.len()))
            .ok_or(StatusCode::PAYLOAD_TOO_LARGE)?;
    }
    if u64::try_from(total_len).unwrap_or(u64::MAX) > max_batch_bytes {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }

    let mut out = BytesMut::with_capacity(total_len);
    out.extend_from_slice(br#"{"recipes":{"#);
    for (idx, (hash, json)) in hashes.iter().zip(decoded.iter()).enumerate() {
        if idx > 0 {
            out.put_u8(b',');
        }
        out.put_u8(b'"');
        out.extend_from_slice(hash.as_bytes());
        out.extend_from_slice(br#"":"#);
        out.extend_from_slice(json);
    }
    out.extend_from_slice(b"}}");
    Ok(out.freeze())
}

async fn serve_recipe_batch(
    State(state): State<Arc<CasDepotState>>,
    headers: HeaderMap,
    Json(body): Json<BatchHashRequest>,
) -> Result<Response, StatusCode> {
    let grant = state.verify_grant(&headers)?;

    if body.hashes.is_empty() {
        let empty = Bytes::from_static(br#"{"recipes":{}}"#);
        let mut resp_headers = HeaderMap::new();
        resp_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        resp_headers.insert(header::CONTENT_LENGTH, HeaderValue::from(empty.len()));
        return Ok((resp_headers, Body::from(empty)).into_response());
    }
    if body.hashes.len() > MAX_BATCH {
        return Err(StatusCode::BAD_REQUEST);
    }

    let mut seen = HashSet::with_capacity(body.hashes.len());
    let mut unique_hashes = Vec::with_capacity(body.hashes.len());
    let mut unique_digests = Vec::with_capacity(body.hashes.len());
    for raw in &body.hashes {
        let Some(digest) = parse_cas_hash(raw) else {
            return Err(StatusCode::BAD_REQUEST);
        };
        if seen.insert(digest) {
            unique_hashes.push(raw.clone());
            unique_digests.push(digest);
        }
    }

    let cas_dir = PathBuf::from(&grant.cas_dir);
    let closure = state.get_closure(&cas_dir, &grant.tree_hash).await?;
    for digest in &unique_digests {
        if !closure.recipes.contains(digest) {
            return Err(StatusCode::NOT_FOUND);
        }
    }

    let _permit = Arc::clone(&state.batch_semaphore)
        .acquire_owned()
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let max_batch_bytes = TRANSFER_LIMITS.recipe_batch_json_max;
    let body_bytes = tokio::task::spawn_blocking(move || {
        read_recipe_batch_parallel(&cas_dir, &unique_hashes, max_batch_bytes)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let len_header = HeaderValue::from_str(&body_bytes.len().to_string())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    resp_headers.insert(header::CONTENT_LENGTH, len_header);

    Ok((resp_headers, Body::from(body_bytes)).into_response())
}

async fn serve_single_recipe(
    State(state): State<Arc<CasDepotState>>,
    headers: HeaderMap,
    AxumPath(hash): AxumPath<String>,
) -> Result<Response, StatusCode> {
    let grant = state.verify_grant(&headers)?;
    let Some(digest) = parse_cas_hash(&hash) else {
        return Err(StatusCode::BAD_REQUEST);
    };

    let cas_dir = PathBuf::from(&grant.cas_dir);
    let closure = state.get_closure(&cas_dir, &grant.tree_hash).await?;
    if !closure.recipes.contains(&digest) {
        return Err(StatusCode::NOT_FOUND);
    }

    let recipe_max = TRANSFER_LIMITS.recipe_json_max;
    let json_bytes = tokio::task::spawn_blocking(move || {
        read_bounded_zstd_file(&recipe_path(&cas_dir, &hash), recipe_max)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let len_header = HeaderValue::from_str(&json_bytes.len().to_string())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    resp_headers.insert(header::CONTENT_LENGTH, len_header);

    Ok((resp_headers, Body::from(Bytes::from(json_bytes))).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use droplet_types::{ChunkRef, DeltaAlgo, TreeFileEntry};
    use serde::Serialize;

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct TestGrant<'a> {
        v: u8,
        game_id: &'a str,
        tree_hash: &'a str,
        cas_dir: &'a str,
        exp: u64,
    }

    fn sign_test_token(secret: &[u8], payload: &TestGrant<'_>) -> String {
        let payload_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).unwrap());
        let signing_input = format!("v1.{payload_b64}");
        let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
        let sig = hmac::sign(&key, signing_input.as_bytes());
        format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()))
    }

    fn hex_hash(label: u8) -> String {
        format!("{:02x}", label).repeat(32)
    }

    fn write_zstd_json_file<T: Serialize>(path: &Path, value: &T) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let json = serde_json::to_vec(value).unwrap();
        let compressed = zstd::bulk::compress(&json, 3).unwrap();
        fs::write(path, compressed).unwrap();
    }

    fn write_object_file(cas_dir: &Path, hash: &str, bytes: &[u8]) {
        let path = object_path(cas_dir, hash);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn grant_verification_rejects_tampered_expired_and_missing_tokens() {
        let secret = b"0123456789abcdef0123456789abcdef";
        let state = CasDepotState::with_secret(secret);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let tree_hash = hex_hash(0xaa);

        let valid_token = sign_test_token(
            secret,
            &TestGrant {
                v: 1,
                game_id: "game-1",
                tree_hash: &tree_hash,
                cas_dir: "/tmp/cas-test",
                exp: now + 300,
            },
        );

        let mut headers = HeaderMap::new();
        assert_eq!(state.verify_grant(&headers).unwrap_err(), StatusCode::UNAUTHORIZED);

        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {valid_token}")).unwrap(),
        );
        let verified = state.verify_grant(&headers).unwrap();
        assert_eq!(verified.tree_hash, tree_hash);

        let mut tampered = valid_token.clone();
        tampered.pop();
        tampered.push(if valid_token.ends_with('A') { 'B' } else { 'A' });
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {tampered}")).unwrap(),
        );
        assert_eq!(state.verify_grant(&headers).unwrap_err(), StatusCode::UNAUTHORIZED);

        let expired_token = sign_test_token(
            secret,
            &TestGrant {
                v: 1,
                game_id: "game-1",
                tree_hash: &tree_hash,
                cas_dir: "/tmp/cas-test",
                exp: now.saturating_sub(5),
            },
        );
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {expired_token}")).unwrap(),
        );
        assert_eq!(state.verify_grant(&headers).unwrap_err(), StatusCode::UNAUTHORIZED);

        let relative_dir_token = sign_test_token(
            secret,
            &TestGrant {
                v: 1,
                game_id: "game-1",
                tree_hash: &tree_hash,
                cas_dir: "relative/cas-dir",
                exp: now + 300,
            },
        );
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {relative_dir_token}")).unwrap(),
        );
        assert_eq!(state.verify_grant(&headers).unwrap_err(), StatusCode::UNAUTHORIZED);

        let unconfigured = CasDepotState {
            hmac_key: None,
            closures: DashMap::new(),
            batch_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_BATCHES)),
        };
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {valid_token}")).unwrap(),
        );
        assert_eq!(
            unconfigured.verify_grant(&headers).unwrap_err(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn batch_and_single_routes_enforce_closure_framing_and_limits() {
        let dir = tempfile::tempdir().unwrap();
        let cas_dir = dir.path();

        let game_a_tree = hex_hash(0x10);
        let file_whole_hash = hex_hash(0x11);
        let obj_whole_hash = hex_hash(0x12);
        let file_chunked_hash = hex_hash(0x13);
        let obj_chunk_1_hash = hex_hash(0x14);
        let file_delta_hash = hex_hash(0x15);
        let file_delta_base_hash = hex_hash(0x16);
        let obj_delta_hash = hex_hash(0x17);
        let obj_delta_base_hash = hex_hash(0x18);

        let foreign_object_hash = hex_hash(0x99);

        let whole_bytes = b"DCAS\x01\x00\x00\x00whole-payload";
        let chunk_bytes = b"DCAS\x01\x00\x00\x00chunk-payload";
        let delta_bytes = b"DCAS\x01\x00\x00\x00delta-payload";
        let base_bytes = b"DCAS\x01\x00\x00\x00base-payload";
        let foreign_bytes = b"DCAS\x01\x00\x00\x00foreign-secret";

        write_object_file(cas_dir, &obj_whole_hash, whole_bytes);
        write_object_file(cas_dir, &obj_chunk_1_hash, chunk_bytes);
        write_object_file(cas_dir, &obj_delta_hash, delta_bytes);
        write_object_file(cas_dir, &obj_delta_base_hash, base_bytes);
        write_object_file(cas_dir, &foreign_object_hash, foreign_bytes);

        write_zstd_json_file(
            &recipe_path(cas_dir, &file_whole_hash),
            &FileRecipeRecord {
                file_hash: file_whole_hash.clone(),
                size: 13,
                recipe: FileRecipe::Whole {
                    object: obj_whole_hash.clone(),
                    compressed: false,
                    stored_size: 21,
                },
                sketch: None,
            },
        );
        write_zstd_json_file(
            &recipe_path(cas_dir, &file_chunked_hash),
            &FileRecipeRecord {
                file_hash: file_chunked_hash.clone(),
                size: 13,
                recipe: FileRecipe::Chunked {
                    chunks: vec![ChunkRef {
                        object: obj_chunk_1_hash.clone(),
                        raw_size: 13,
                        compressed: false,
                        stored_size: 21,
                    }],
                },
                sketch: None,
            },
        );
        write_zstd_json_file(
            &recipe_path(cas_dir, &file_delta_base_hash),
            &FileRecipeRecord {
                file_hash: file_delta_base_hash.clone(),
                size: 12,
                recipe: FileRecipe::Whole {
                    object: obj_delta_base_hash.clone(),
                    compressed: false,
                    stored_size: 20,
                },
                sketch: None,
            },
        );
        write_zstd_json_file(
            &recipe_path(cas_dir, &file_delta_hash),
            &FileRecipeRecord {
                file_hash: file_delta_hash.clone(),
                size: 13,
                recipe: FileRecipe::Delta {
                    algo: DeltaAlgo::ZstdPatch,
                    base_file_hash: file_delta_base_hash.clone(),
                    delta_object: obj_delta_hash.clone(),
                    delta_stored_size: 21,
                    chain_depth: 1,
                },
                sketch: None,
            },
        );

        write_zstd_json_file(
            &tree_path(cas_dir, &game_a_tree),
            &TreeManifest {
                format: CAS_TREE_FORMAT.into(),
                total_size: 39,
                files: vec![
                    TreeFileEntry {
                        path: "whole.bin".into(),
                        size: 13,
                        executable: false,
                        file_hash: file_whole_hash.clone(),
                    },
                    TreeFileEntry {
                        path: "chunked.bin".into(),
                        size: 13,
                        executable: false,
                        file_hash: file_chunked_hash.clone(),
                    },
                    TreeFileEntry {
                        path: "delta.bin".into(),
                        size: 13,
                        executable: false,
                        file_hash: file_delta_hash.clone(),
                    },
                ],
            },
        );

        let secret = b"0123456789abcdef0123456789abcdef";
        let state = CasDepotState::with_secret(secret);
        let app = router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let token = sign_test_token(
            secret,
            &TestGrant {
                v: 1,
                game_id: "game-a",
                tree_hash: &game_a_tree,
                cas_dir: cas_dir.to_str().unwrap(),
                exp: now + 300,
            },
        );

        let client = reqwest::Client::new();
        let base_url = format!("http://{addr}/api/v1/depot/cas");

        // 1. Authorized batch spanning Whole + Chunked + Delta + Delta-base returns exact framing
        let resp = client
            .post(format!("{base_url}/objects/batch"))
            .bearer_auth(&token)
            .json(&serde_json::json!({
                "hashes": [
                    obj_whole_hash,
                    obj_chunk_1_hash,
                    obj_delta_hash,
                    obj_delta_base_hash
                ]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(DEPOT_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some(DEPOT_HEADER_VALUE)
        );
        let body = resp.bytes().await.unwrap();
        let expected_frames: [&[u8]; 4] = [whole_bytes, chunk_bytes, delta_bytes, base_bytes];
        let mut cursor = 0usize;
        for expected in expected_frames {
            let len = u32::from_le_bytes(body[cursor..cursor + 4].try_into().unwrap()) as usize;
            cursor += 4;
            assert_eq!(&body[cursor..cursor + len], expected);
            cursor += len;
        }
        assert_eq!(cursor, body.len());

        // 2. Authorized single-object route returns object bytes cleanly
        let single_resp = client
            .get(format!("{base_url}/objects/{obj_whole_hash}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(single_resp.status(), StatusCode::OK);
        assert_eq!(single_resp.bytes().await.unwrap().as_ref(), whole_bytes);

        // 3. Cross-game foreign hash present on disk is rejected with 404 (still carries depot header!)
        let foreign_resp = client
            .post(format!("{base_url}/objects/batch"))
            .bearer_auth(&token)
            .json(&serde_json::json!({ "hashes": [foreign_object_hash] }))
            .send()
            .await
            .unwrap();
        assert_eq!(foreign_resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            foreign_resp
                .headers()
                .get(DEPOT_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some(DEPOT_HEADER_VALUE)
        );

        let foreign_single = client
            .get(format!("{base_url}/objects/{foreign_object_hash}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(foreign_single.status(), StatusCode::NOT_FOUND);

        // 4. Invalid hash rejected with 400; > 512 hashes rejected with 400
        let bad_hash_resp = client
            .post(format!("{base_url}/objects/batch"))
            .bearer_auth(&token)
            .json(&serde_json::json!({ "hashes": ["../etc/passwd"] }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_hash_resp.status(), StatusCode::BAD_REQUEST);

        let over_batch: Vec<String> = vec![obj_whole_hash.clone(); MAX_BATCH + 1];
        let over_resp = client
            .post(format!("{base_url}/objects/batch"))
            .bearer_auth(&token)
            .json(&serde_json::json!({ "hashes": over_batch }))
            .send()
            .await
            .unwrap();
        assert_eq!(over_resp.status(), StatusCode::BAD_REQUEST);

        // 5. Recipe batch + single routes return authorized JSON and reject foreign recipes
        let foreign_recipe_hash = hex_hash(0x9a);
        write_zstd_json_file(
            &recipe_path(cas_dir, &foreign_recipe_hash),
            &FileRecipeRecord {
                file_hash: foreign_recipe_hash.clone(),
                size: 14,
                recipe: FileRecipe::Whole {
                    object: foreign_object_hash.clone(),
                    compressed: false,
                    stored_size: 22,
                },
                sketch: None,
            },
        );

        let rec_batch_resp = client
            .post(format!("{base_url}/recipes/batch"))
            .bearer_auth(&token)
            .json(&serde_json::json!({
                "hashes": [&file_whole_hash, &file_delta_base_hash, &file_whole_hash]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(rec_batch_resp.status(), StatusCode::OK);
        let rec_json: serde_json::Value = rec_batch_resp.json().await.unwrap();
        let rec_map = rec_json["recipes"].as_object().unwrap();
        assert_eq!(rec_map.len(), 2);
        assert_eq!(rec_map[&file_whole_hash]["file_hash"], file_whole_hash);
        assert_eq!(
            rec_map[&file_delta_base_hash]["file_hash"],
            file_delta_base_hash
        );

        let rec_single_resp = client
            .get(format!("{base_url}/recipes/{file_delta_hash}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(rec_single_resp.status(), StatusCode::OK);
        let single_rec: FileRecipeRecord = rec_single_resp.json().await.unwrap();
        assert_eq!(single_rec.file_hash, file_delta_hash);

        let foreign_rec_resp = client
            .post(format!("{base_url}/recipes/batch"))
            .bearer_auth(&token)
            .json(&serde_json::json!({ "hashes": [&foreign_recipe_hash] }))
            .send()
            .await
            .unwrap();
        assert_eq!(foreign_rec_resp.status(), StatusCode::NOT_FOUND);

        let foreign_rec_single = client
            .get(format!("{base_url}/recipes/{foreign_recipe_hash}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(foreign_rec_single.status(), StatusCode::NOT_FOUND);

        // 6. Symlink object inside CAS directory must never be followed (returns 404)
        #[cfg(unix)]
        {
            let link_target = dir.path().join("outside-secret");
            fs::write(&link_target, b"outside").unwrap();
            let obj_path = object_path(cas_dir, &obj_whole_hash);
            fs::remove_file(&obj_path).unwrap();
            std::os::unix::fs::symlink(&link_target, &obj_path).unwrap();

            let sym_resp = client
                .get(format!("{base_url}/objects/{obj_whole_hash}"))
                .bearer_auth(&token)
                .send()
                .await
                .unwrap();
            assert_eq!(sym_resp.status(), StatusCode::NOT_FOUND);

            let sym_batch_resp = client
                .post(format!("{base_url}/objects/batch"))
                .bearer_auth(&token)
                .json(&serde_json::json!({ "hashes": [&obj_whole_hash] }))
                .send()
                .await
                .unwrap();
            assert_eq!(sym_batch_resp.status(), StatusCode::NOT_FOUND);
        }
    }
}
