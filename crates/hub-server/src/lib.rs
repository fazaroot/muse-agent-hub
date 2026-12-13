//! hub-server: Axum HTTP/WebSocket/MCP front-end for MUSE AGENT HUB.
//!
//! Env: HUB_BIND (default 0.0.0.0:8787), HUB_DATA_DIR (default ./data),
//! HUB_ADMIN_TOKEN (if empty: read data/admin-token.txt, or generate a random
//! one, write it there with mode 0600, and log only the path).

mod mcp;
mod rest;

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
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
pub struct AppState {
    pub hub: Arc<Hub>,
    pub admin_token: String,
    pub tx: broadcast::Sender<Value>,
    pub started: Instant,
}

impl AppState {
    pub fn new(hub: Hub, admin_token: String) -> Self {
        let (tx, _) = broadcast::channel(256);
        AppState { hub: Arc::new(hub), admin_token, tx, started: Instant::now() }
    }
    pub fn emit(&self, event_type: &str, payload: Value) {
        let _ = self.tx.send(json!({ "type": event_type, "payload": payload }));
    }
    pub fn uptime_secs(&self) -> u64 {
        self.started.elapsed().as_secs()
    }
}

pub fn build_app(state: AppState) -> Router {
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
        .route("/api/mcp/connections", get(rest::list_connections))
        .route("/mcp", post(mcp::mcp_handler))
        .route("/ws", get(ws_handler))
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
        }
    }
}

// ---------- static frontend ----------

fn frontend_dist_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join("frontend").join("dist"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("frontend").join("dist"));
        }
    }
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

/// SPA fallback: serve frontend/dist if present; never swallow /api, /mcp, /ws.
/// Server starts fine when the frontend has not been built yet.
async fn static_fallback(uri: Uri) -> Response {
    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") || path == "/mcp" || path == "/ws" {
        return error_response(StatusCode::NOT_FOUND, "not found");
    }
    let dist = frontend_dist_candidates().into_iter().find(|d| d.join("index.html").is_file());
    let Some(dist) = dist else {
        return error_response(
            StatusCode::NOT_FOUND,
            "frontend not built (frontend/dist missing); API is available under /api",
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
}

impl ServerConfig {
    pub fn from_env() -> Self {
        ServerConfig {
            bind: std::env::var("HUB_BIND").unwrap_or_else(|_| "0.0.0.0:8787".to_string()),
            data_dir: PathBuf::from(
                std::env::var("HUB_DATA_DIR").unwrap_or_else(|_| "./data".to_string()),
            ),
            admin_token: std::env::var("HUB_ADMIN_TOKEN").ok().filter(|t| !t.trim().is_empty()),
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

pub async fn run(config: ServerConfig) -> anyhow::Result<()> {
    let admin_token = resolve_admin_token(&config)?;
    let hub = Hub::open(&config.data_dir)?;
    let state = AppState::new(hub, admin_token);
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind(&config.bind).await?;
    tracing::info!(
        "muse-agent-hub v{} listening on {} (data dir {})",
        VERSION,
        config.bind,
        config.data_dir.display()
    );
    axum::serve(listener, app).await?;
    Ok(())
}
