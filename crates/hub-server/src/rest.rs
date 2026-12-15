use crate::{error_response, hub_error_response, json_ok, require_admin, AppState, VERSION};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use hub_core::*;
use serde::Deserialize;
use serde_json::{json, Value};

type ApiResult = Result<Response, Response>;

fn ok(value: Value) -> ApiResult {
    Ok(json_ok(StatusCode::OK, value))
}
fn created(value: Value) -> ApiResult {
    Ok(json_ok(StatusCode::CREATED, value))
}
fn map<T>(r: HubResult<T>, f: impl FnOnce(T) -> Value) -> ApiResult {
    match r {
        Ok(v) => ok(f(v)),
        Err(e) => Err(hub_error_response(e)),
    }
}

#[derive(Deserialize, Default)]
pub struct LimitQuery {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub before_id: Option<i64>,
    pub q: Option<String>,
}

pub async fn health(State(state): State<AppState>) -> Response {
    json_ok(
        StatusCode::OK,
        json!({
            "status": "ok",
            "version": VERSION,
            "backend": "rust",
            "uptime_secs": state.uptime_secs(),
            "capabilities": {
                "attachments": true,
                "static_deploy": true,
                "avatar_upload": true,
                "mcp": true,
                "realtime": "websocket",
                "backup": true,
                "backup_max_bytes": crate::backup::BACKUP_MAX_BYTES,
                "attachment_max_bytes": 25 * 1024 * 1024,
                "site_total_max_bytes": 50 * 1024 * 1024
            }
        }),
    )
}

pub async fn auth_check(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    ok(json!({
        "authenticated": true,
        "user": { "id": "admin", "name": "Astr", "role": "admin" }
    }))
}

pub async fn dashboard(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.dashboard() {
        Ok(d) => {
            let mut v = serde_json::to_value(d).unwrap();
            v["uptime_secs"] = json!(state.uptime_secs());
            v["version"] = json!(VERSION);
            ok(v)
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

// ---------- agents ----------

pub async fn list_agents(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.list_agents(), |agents| json!({ "agents": agents }))
}

pub async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateAgentInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.create_agent(input) {
        Ok((agent, token)) => {
            state.emit("agent_status", json!({ "agent": agent }));
            // Token shown exactly once, in this response only.
            created(json!({ "agent": agent, "token": token }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn get_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.get_agent(&id), |agent| json!({ "agent": agent }))
}

pub async fn update_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<UpdateAgentInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.update_agent(&id, input) {
        Ok(agent) => {
            state.emit("agent_status", json!({ "agent": agent }));
            ok(json!({ "agent": agent }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn delete_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.delete_agent(&id), |_| json!({ "deleted": true, "id": id }))
}

pub async fn rotate_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    // New token shown exactly once, in this response only.
    map(state.hub.rotate_agent_token(&id), |token| {
        json!({ "agent_id": id, "token": token })
    })
}

pub async fn enable_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.set_agent_enabled(&id, true) {
        Ok(agent) => {
            state.emit("agent_status", json!({ "agent": agent }));
            ok(json!({ "agent": agent }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn disable_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.set_agent_enabled(&id, false) {
        Ok(agent) => {
            state.emit("agent_status", json!({ "agent": agent }));
            ok(json!({ "agent": agent }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn agent_activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.agent_activity(&id), |a| serde_json::to_value(a).unwrap())
}

// ---------- channels ----------

pub async fn list_channels(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.list_channels_admin(), |channels| json!({ "channels": channels }))
}

pub async fn create_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateChannelInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.create_channel(input, "Astr") {
        Ok(channel) => created(json!({ "channel": channel })),
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn get_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.get_channel(&id), |channel| json!({ "channel": channel }))
}

pub async fn update_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<UpdateChannelInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.update_channel(&id, input), |channel| json!({ "channel": channel }))
}

pub async fn delete_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.delete_channel(&id), |_| json!({ "deleted": true, "id": id }))
}

#[derive(Deserialize)]
pub struct MemberInput {
    pub agent_id: String,
}

pub async fn add_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<MemberInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.add_member(&id, &input.agent_id, "admin"), |channel| {
        json!({ "channel": channel })
    })
}

pub async fn remove_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, agent_id)): Path<(String, String)>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.remove_member(&id, &agent_id), |channel| json!({ "channel": channel }))
}

// ---------- messages ----------

pub async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<LimitQuery>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(
        state.hub.list_messages_admin(&id, q.limit.unwrap_or(100), q.before_id),
        |messages| json!({ "messages": messages }),
    )
}

#[derive(Deserialize)]
pub struct PostMessageInput {
    pub content: String,
    #[serde(default)]
    pub reply_to_id: Option<i64>,
    #[serde(default)]
    pub client_msg_id: Option<String>,
}

pub async fn post_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<PostMessageInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let result = state.hub.post_message_admin(PostMessage {
        channel_ref: id,
        content: input.content,
        reply_to_id: input.reply_to_id,
        client_msg_id: input.client_msg_id,
        force_mention_agent_id: None,
    });
    match result {
        Ok(message) => {
            state.emit("message_created", json!({ "message": message }));
            created(json!({ "message": message }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn search_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LimitQuery>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let query = q.q.unwrap_or_default();
    map(state.hub.search_messages(&query, q.limit.unwrap_or(100)), |messages| {
        json!({ "messages": messages, "query": query })
    })
}

pub async fn mark_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.mark_message_read_admin(id), |_| {
        json!({ "read": true, "message_id": id })
    })
}

// ---------- tasks ----------

pub async fn list_tasks(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.list_tasks(), |tasks| json!({ "tasks": tasks }))
}

pub async fn create_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateTaskInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.create_task(input, "Astr") {
        Ok(task) => {
            state.emit("task_updated", json!({ "task": task }));
            created(json!({ "task": task }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn get_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.get_task(&id), |task| json!({ "task": task }))
}

pub async fn update_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<UpdateTaskInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.update_task(&id, input, "admin") {
        Ok(task) => {
            state.emit("task_updated", json!({ "task": task }));
            ok(json!({ "task": task }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn delete_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.delete_task(&id), |_| json!({ "deleted": true, "id": id }))
}

#[derive(Deserialize, Default)]
pub struct AssignInput {
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub agent_ids: Vec<String>,
    #[serde(default)]
    pub assigned_agent_ids: Vec<String>,
}

pub async fn assign_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<AssignInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let mut ids = input.agent_ids;
    ids.extend(input.assigned_agent_ids);
    if let Some(one) = input.agent_id {
        ids.push(one);
    }
    if ids.is_empty() {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "agent_id or agent_ids is required",
        ));
    }
    match state.hub.assign_task(&id, &ids, "admin") {
        Ok(task) => {
            state.emit("task_updated", json!({ "task": task }));
            ok(json!({ "task": task }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

#[derive(Deserialize)]
pub struct StatusInput {
    pub status: String,
}

pub async fn set_task_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<StatusInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.set_task_status(&id, &input.status, "admin") {
        Ok(task) => {
            state.emit("task_updated", json!({ "task": task }));
            ok(json!({ "task": task }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

#[derive(Deserialize)]
pub struct ResultInput {
    pub content: String,
}

pub async fn add_result(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<ResultInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.add_task_result(&id, None, &input.content) {
        Ok(result) => {
            if let Ok(task) = state.hub.get_task(&id) {
                state.emit("task_updated", json!({ "task": task }));
            }
            created(json!({ "result": result }))
        }
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn list_results(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.list_task_results(&id), |results| json!({ "results": results }))
}

/// Report is JSON `{ task_id, markdown }` (chosen over text/markdown so the
/// frontend can render it without a second content-type path).
pub async fn task_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.task_report_markdown(&id), |markdown| {
        json!({ "task_id": id, "markdown": markdown })
    })
}

// ---------- logs / settings / connections ----------

pub async fn list_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LimitQuery>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);
    let offset = q.offset.unwrap_or(0).max(0);
    map(
        state.hub.list_logs_page(limit, offset, q.q.as_deref()),
        |(logs, total)| json!({ "logs": logs, "total": total, "limit": limit, "offset": offset }),
    )
}

pub async fn get_settings(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.settings(), |s| serde_json::to_value(s).unwrap())
}

pub async fn put_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Settings>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.update_settings(input), |s| serde_json::to_value(s).unwrap())
}

pub async fn list_connections(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LimitQuery>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    map(state.hub.list_connections(q.limit.unwrap_or(100)), |connections| {
        json!({ "connections": connections })
    })
}
