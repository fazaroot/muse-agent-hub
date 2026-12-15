//! hub-server: Axum HTTP/WebSocket/MCP front-end for MUSE AGENT HUB.
//!
//! Env: HUB_BIND (default 0.0.0.0:8787), HUB_DATA_DIR (default ./data),
//! HUB_ADMIN_TOKEN (if empty: read data/admin-token.txt, or generate a random
//! one, write it there with mode 0600, and log only the path),
//! HUB_FRONTEND_DIR (default frontend/dist; set empty to disable static
//! frontend serving, e.g. on-device where the APK bundles the UI).

mod backup;
mod mcp;
mod rest;
mod uploads;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use hub_core::{Hub, HubError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;
use tower_http::cors::CorsLayer;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
pub struct AppState {
    pub hub: Arc<Hub>,
    pub admin_token: String,
    pub tx: broadcast::Sender<Value>,
    pub started: Instant,
    /// Static frontend directory; `None` disables static serving (non-API
    /// paths answer an honest JSON 404). Defaults to `frontend/dist` so the
    /// host binary keeps its v0.1.0 behaviour.
    pub frontend_dir: Option<PathBuf>,
    /// Demo token (HUB_DEMO_TOKEN) for read-only directory testing.
    /// None in production homes: the demo agent does not exist there.
    pub demo_token: Option<String>,
    /// Direktori data (SQLite + avatars/attachments/sites). Default ./data;
    /// ServerConfig::start mengisinya dari konfigurasi server.
    pub data_dir: PathBuf,
    /// Flipped to `true` on graceful shutdown so open WebSocket loops close
    /// instead of blocking the shutdown forever.
    pub shutdown_tx: watch::Sender<bool>,
    pub shutdown_rx: watch::Receiver<bool>,
}

impl AppState {
    pub fn new(hub: Hub, admin_token: String) -> Self {
        let (tx, _) = broadcast::channel(256);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        AppState {
            hub: Arc::new(hub),
            admin_token,
            tx,
            started: Instant::now(),
            frontend_dir: Some(PathBuf::from("frontend/dist")),
            demo_token: None,
            data_dir: PathBuf::from("./data"),
            shutdown_tx,
            shutdown_rx,
        }
    }
    pub fn emit(&self, event_type: &str, payload: Value) {
        let _ = self.tx.send(json!({ "type": event_type, "payload": payload }));
    }
    pub fn uptime_secs(&self) -> u64 {
        self.started.elapsed().as_secs()
    }
}

pub fn build_app(state: AppState) -> Router {
    // Endpoint JSON dibatasi 1 MB; hanya endpoint upload yang boleh sampai
    // 30 MB (lampiran/zip situs maks 25 MB + overhead multipart).
    let upload_routes = Router::new()
        .route("/api/agents/{id}/avatar", post(uploads::upload_avatar))
        .route(
            "/api/channels/{id}/attachments",
            post(uploads::upload_attachment),
        )
        .route("/api/sites", post(uploads::create_site))
        .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024));
    let backup_routes = Router::new()
        .route("/api/backup/preview", post(backup::preview_backup))
        .route("/api/backup/import", post(backup::import_backup))
        .layer(axum::extract::DefaultBodyLimit::max(
            backup::BACKUP_MAX_BYTES + 1024 * 1024,
        ));
    Router::new()
        .route("/api/health", get(rest::health))
        .route("/api/auth/check", get(rest::auth_check))
        .route("/api/dashboard", get(rest::dashboard))
        .route("/api/agents", get(rest::list_agents).post(rest::create_agent))
        .route(
            "/api/agents/{id}",
            get(rest::get_agent).patch(rest::update_agent).delete(rest::delete_agent),
        )
        .route("/api/agents/{id}/rotate-token", post(rest::rotate_token))
        .route("/api/agents/{id}/enable", post(rest::enable_agent))
        .route("/api/agents/{id}/disable", post(rest::disable_agent))
        .route("/api/agents/{id}/activity", get(rest::agent_activity))
        .route("/api/avatars/{filename}", get(uploads::serve_avatar))
        .route("/api/channels", get(rest::list_channels).post(rest::create_channel))
        .route(
            "/api/channels/{id}",
            get(rest::get_channel).patch(rest::update_channel).delete(rest::delete_channel),
        )
        .route("/api/channels/{id}/members", post(rest::add_member))
        .route("/api/channels/{id}/members/{agent_id}", delete(rest::remove_member))
        .route(
            "/api/channels/{id}/messages",
            get(rest::list_messages).post(rest::post_message),
        )
        .route(
            "/api/attachments/{id}/download",
            get(uploads::download_attachment),
        )
        .route("/api/messages/search", get(rest::search_messages))
        .route("/api/messages/{id}/read", post(rest::mark_read))
        .route("/api/tasks", get(rest::list_tasks).post(rest::create_task))
        .route(
            "/api/tasks/{id}",
            get(rest::get_task).patch(rest::update_task).delete(rest::delete_task),
        )
        .route("/api/tasks/{id}/assign", post(rest::assign_task))
        .route(
            "/api/tasks/{id}/status",
            patch(rest::set_task_status).post(rest::set_task_status),
        )
        .route(
            "/api/tasks/{id}/results",
            get(rest::list_results).post(rest::add_result),
        )
        .route("/api/tasks/{id}/report", get(rest::task_report))
        .route("/api/logs", get(rest::list_logs))
        .route("/api/settings", get(rest::get_settings).put(rest::put_settings))
        .route("/api/backup/export", post(backup::export_backup))
        .route("/api/mcp/connections", get(rest::list_connections))
        .route("/api/sites", get(uploads::list_sites))
        .route("/api/sites/{slug}", delete(uploads::delete_site))
        // Situs static publik; route eksplisit ini menang dari fallback SPA.
        .route("/sites/{slug}", get(uploads::serve_site_root))
        .route("/sites/{slug}/", get(uploads::serve_site_root))
        .route("/sites/{slug}/{*path}", get(uploads::serve_site_file))
        .route("/mcp", post(mcp::mcp_handler))
        .route("/ws", get(ws_handler))
        .merge(upload_routes)
        .merge(backup_routes)
        .fallback(static_fallback)
        .layer(axum::extract::DefaultBodyLimit::max(1_048_576))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

// ---------- shared helpers ----------

pub fn error_response(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

pub fn hub_error_response(e: HubError) -> Response {
    let status = StatusCode::from_u16(e.status_code()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if status.is_server_error() {
        tracing::error!("hub error: {}", e);
    }
    error_response(status, e.to_string())
}

pub fn json_ok(status: StatusCode, value: Value) -> Response {
    (status, Json(value)).into_response()
}

pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer "))?;
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// REST/WS admin auth: Bearer admin token.
pub fn require_admin(state: &AppState, headers: &HeaderMap) -> Result<(), Response> {
    match bearer_token(headers) {
        Some(t) if t == state.admin_token => Ok(()),
        _ => Err(error_response(StatusCode::UNAUTHORIZED, "unauthorized: valid admin Bearer token required")),
    }
}

// ---------- WebSocket ----------

#[derive(Deserialize)]
struct WsQuery {
    token: Option<String>,
}

async fn ws_handler(
    State(state): State<AppState>,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    if q.token.as_deref() != Some(state.admin_token.as_str()) {
        return error_response(StatusCode::UNAUTHORIZED, "unauthorized: valid ?token= required");
    }
    ws.on_upgrade(move |socket| ws_loop(socket, state))
}

async fn ws_loop(mut socket: WebSocket, state: AppState) {
    let mut rx = state.tx.subscribe();
    let mut shutdown_rx = state.shutdown_rx.clone();
    let hello = json!({ "type": "connected", "payload": { "version": VERSION } });
    if socket.send(Message::Text(hello.to_string().into())).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            event = rx.recv() => {
                match event {
                    Ok(v) => {
                        if socket.send(Message::Text(v.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Ping(p))) => {
                        if socket.send(Message::Pong(p)).await.is_err() { break; }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
            // Graceful shutdown: close instead of holding the server open.
            _ = wait_for_shutdown(&mut shutdown_rx) => break,
        }
    }
}

// ---------- static frontend ----------

/// Resolve the configured frontend dir. Absolute paths are used as-is;
/// relative paths are tried against the current directory and next to the
/// executable (the v0.1.0 host behaviour for the default `frontend/dist`).
fn frontend_dist_candidates(frontend_dir: &std::path::Path) -> Vec<PathBuf> {
    if frontend_dir.is_absolute() {
        return vec![frontend_dir.to_path_buf()];
    }
    let mut out = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join(frontend_dir));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join(frontend_dir));
        }
    }
    out.push(frontend_dir.to_path_buf());
    out
}

fn mime_for(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" => "text/plain; charset=utf-8",
        "map" => "application/json",
        _ => "application/octet-stream",
    }
}

/// SPA fallback: serve the configured frontend dir if present; never swallow
/// /api, /mcp, /ws. With `frontend_dir: None` (on-device mode) non-API paths
/// get an honest JSON 404. Server starts fine when the frontend is missing.
async fn static_fallback(State(state): State<AppState>, uri: Uri) -> Response {
    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") || path == "/mcp" || path == "/ws" || path == "/sites" || path.starts_with("/sites/") {
        return error_response(StatusCode::NOT_FOUND, "not found");
    }
    let Some(frontend_dir) = &state.frontend_dir else {
        return error_response(
            StatusCode::NOT_FOUND,
            "frontend not served by this instance; API is available under /api",
        );
    };
    let dist = frontend_dist_candidates(frontend_dir)
        .into_iter()
        .find(|d| d.join("index.html").is_file());
    let Some(dist) = dist else {
        return error_response(
            StatusCode::NOT_FOUND,
            format!(
                "frontend not built ({} missing); API is available under /api",
                frontend_dir.display()
            ),
        );
    };
    let rel = path.trim_start_matches('/');
    let candidate = dist.join(rel);
    // Path traversal guard: canonical target must stay inside canonical dist.
    let serve = if !rel.is_empty() && candidate.is_file() {
        match (candidate.canonicalize(), dist.canonicalize()) {
            (Ok(c), Ok(d)) if c.starts_with(&d) => Some(c),
            _ => None,
        }
    } else {
        None
    };
    let file = serve.unwrap_or_else(|| dist.join("index.html"));
    match tokio::fs::read(&file).await {
        Ok(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, mime_for(&file))],
            bytes,
        )
            .into_response(),
        Err(_) => error_response(StatusCode::NOT_FOUND, "not found"),
    }
}

// ---------- run ----------

pub struct ServerConfig {
    pub bind: String,
    pub data_dir: PathBuf,
    pub admin_token: Option<String>,
    /// Static frontend directory to serve. `None` disables static serving
    /// (on-device mode: the APK bundles the UI, the server is API-only).
    pub frontend_dir: Option<PathBuf>,
    /// HUB_DEMO_TOKEN: enables the read-only Demo agent for directory
    /// testing (e.g. Glama). Leave unset in production.
    pub demo_token: Option<String>,
}

impl ServerConfig {
    pub fn from_env() -> Self {
        ServerConfig {
            bind: std::env::var("HUB_BIND").unwrap_or_else(|_| "0.0.0.0:8787".to_string()),
            data_dir: PathBuf::from(
                std::env::var("HUB_DATA_DIR").unwrap_or_else(|_| "./data".to_string()),
            ),
            admin_token: std::env::var("HUB_ADMIN_TOKEN").ok().filter(|t| !t.trim().is_empty()),
            // HUB_FRONTEND_DIR set (non-empty) wins; set-but-empty disables
            // static serving; unset keeps the v0.1.0 host default.
            demo_token: std::env::var("HUB_DEMO_TOKEN")
                .ok()
                .map(|t| t.trim().to_string())
                .filter(|t| t.len() >= 12),
            frontend_dir: match std::env::var("HUB_FRONTEND_DIR") {
                Ok(dir) if dir.trim().is_empty() => None,
                Ok(dir) => Some(PathBuf::from(dir)),
                Err(_) => Some(PathBuf::from("frontend/dist")),
            },
        }
    }
}

/// Resolve admin token: env wins; else reuse data/admin-token.txt; else
/// generate random, write mode 0600, log only the path (never the token).
pub fn resolve_admin_token(config: &ServerConfig) -> anyhow::Result<String> {
    if let Some(t) = &config.admin_token {
        return Ok(t.clone());
    }
    std::fs::create_dir_all(&config.data_dir)?;
    let path = config.data_dir.join("admin-token.txt");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let existing = existing.trim().to_string();
        if !existing.is_empty() {
            tracing::info!("admin token loaded from {}", path.display());
            return Ok(existing);
        }
    }
    use rand::RngCore;
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    let token: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
    std::fs::write(&path, format!("{}\n", token))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    tracing::info!("generated admin token written to {} (mode 0600)", path.display());
    Ok(token)
}

/// Resolve once shutdown is requested. Wraps `watch::Receiver::wait_for`
/// (whose `Ref` output is not `Send`) so callers' futures stay `Send`.
async fn wait_for_shutdown(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|stopping| *stopping).await;
}

/// Handle to a running server started with [`start`].
pub struct ServerHandle {
    local_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    task: JoinHandle<std::io::Result<()>>,
}

impl ServerHandle {
    /// Address the listener actually bound (resolves port 0).
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// True once the serve task has finished (stopped or failed).
    pub fn is_finished(&self) -> bool {
        self.task.is_finished()
    }

    /// Ask the server to shut down gracefully without waiting for it.
    pub fn request_stop(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// Graceful shutdown: stop accepting, close open WebSockets, let
    /// in-flight requests finish, then wait for the serve task. If the task
    /// still has not finished after 5s it is aborted so the port is freed.
    pub async fn stop(mut self) -> anyhow::Result<()> {
        self.request_stop();
        self.finish().await
    }

    /// Wait until the server finishes on its own or a stop is requested
    /// (via [`ServerHandle::request_stop`] / Ctrl-C in [`run`]).
    pub async fn wait(mut self) -> anyhow::Result<()> {
        let stop_requested = {
            let mut rx = self.shutdown_rx.clone();
            tokio::select! {
                result = &mut self.task => return join_result(result),
                _ = wait_for_shutdown(&mut rx) => true,
            }
        };
        if stop_requested {
            self.finish().await
        } else {
            Ok(())
        }
    }

    async fn finish(&mut self) -> anyhow::Result<()> {
        match tokio::time::timeout(Duration::from_secs(5), &mut self.task).await {
            Ok(result) => join_result(result),
            Err(_) => {
                tracing::warn!("graceful shutdown timed out after 5s; aborting serve task");
                self.task.abort();
                let _ = (&mut self.task).await;
                Ok(())
            }
        }
    }
}

fn join_result(
    result: Result<std::io::Result<()>, tokio::task::JoinError>,
) -> anyhow::Result<()> {
    match result {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(anyhow::Error::new(e).context("server task failed")),
        Err(e) if e.is_cancelled() => Ok(()),
        Err(e) => Err(anyhow::Error::new(e).context("server task panicked")),
    }
}

/// Bind the listener first (bind errors return immediately, before any data
/// dir side effects), then spawn the Axum server with graceful shutdown.
pub async fn start(config: ServerConfig) -> anyhow::Result<ServerHandle> {
    let listener = tokio::net::TcpListener::bind(&config.bind)
        .await
        .map_err(|e| anyhow::Error::new(e).context(format!("failed to bind {}", config.bind)))?;
    let local_addr = listener.local_addr()?;
    let admin_token = resolve_admin_token(&config)?;
    let hub = Hub::open(&config.data_dir)?;
    if let Some(demo) = &config.demo_token {
        hub.ensure_demo_agent(demo)?;
        tracing::info!("demo agent enabled (read-only, HUB_DEMO_TOKEN set)");
    }
    let mut state = AppState::new(hub, admin_token);
    state.demo_token = config.demo_token.clone();
    state.frontend_dir = config.frontend_dir.clone();
    state.data_dir = config.data_dir.clone();
    let shutdown_tx = state.shutdown_tx.clone();
    let shutdown_rx = state.shutdown_rx.clone();
    let app = build_app(state);
    tracing::info!(
        "muse-agent-hub v{} listening on {} (data dir {})",
        VERSION,
        local_addr,
        config.data_dir.display()
    );
    let mut serve_shutdown_rx = shutdown_rx.clone();
    let task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                wait_for_shutdown(&mut serve_shutdown_rx).await;
            })
            .await
    });
    Ok(ServerHandle { local_addr, shutdown_tx, shutdown_rx, task })
}

/// Host binary entry point: start and serve until Ctrl-C or failure.
pub async fn run(config: ServerConfig) -> anyhow::Result<()> {
    let handle = start(config).await?;
    let shutdown_tx = handle.shutdown_tx.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            tracing::info!("Ctrl-C received; shutting down");
            let _ = shutdown_tx.send(true);
        }
    });
    handle.wait().await
}

/// Stdio MCP transport (v0.4.4): JSON-RPC lines on stdin/stdout, for
/// directory inspection (Glama runs servers over stdio via mcp-proxy) and
/// local MCP clients. Same dispatch and auth as HTTP POST /mcp: public
/// inspection methods need no token; tools/call uses HUB_AGENT_TOKEN if
/// set, else the read-only demo token (HUB_DEMO_TOKEN) if set, else 401.
/// Logs must go to stderr in this mode (stdout is the protocol channel).
pub async fn run_stdio(config: ServerConfig) -> anyhow::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    std::fs::create_dir_all(&config.data_dir)?;
    let hub = Hub::open(&config.data_dir)?;
    if let Some(demo) = &config.demo_token {
        hub.ensure_demo_agent(demo)?;
    }
    let admin_token = resolve_admin_token(&config)?;
    let mut state = AppState::new(hub, admin_token);
    state.demo_token = config.demo_token.clone();
    state.data_dir = config.data_dir.clone();
    state.frontend_dir = None;
    let bearer = std::env::var("HUB_AGENT_TOKEN")
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| config.demo_token.clone());
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Some(line) = lines.next_line().await? {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let body: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                let err = json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}});
                out.write_all(format!("{}\n", err).as_bytes()).await?;
                out.flush().await?;
                continue;
            }
        };
        let mut headers = HeaderMap::new();
        if let Some(token) = &bearer {
            if let Ok(v) = header::HeaderValue::from_str(&format!("Bearer {}", token)) {
                headers.insert(header::AUTHORIZATION, v);
            }
        }
        let resp = mcp::mcp_handler(State(state.clone()), headers, Json(body)).await;
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await?;
        if !bytes.is_empty() {
            out.write_all(&bytes).await?;
            out.write_all(b"\n").await?;
            out.flush().await?;
        }
    }
    Ok(())
}
