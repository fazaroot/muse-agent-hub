use crate::{bearer_token, AppState, VERSION};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use hub_core::*;
use serde_json::{json, Value};

const SUPPORTED_PROTOCOLS: [&str; 2] = ["2025-03-26", "2024-11-05"];

/// Demo agent (HUB_DEMO_TOKEN) may only call read-only tools, at most
/// DEMO_CALLS_PER_MIN tools/call per minute (v0.4.3).
const DEMO_READONLY_TOOLS: [&str; 8] = [
    "list_agents",
    "get_agent_info",
    "list_channels",
    "read_messages",
    "get_channel_history",
    "poll_inbox",
    "list_attachments",
    "get_task_status",
];
const DEMO_CALLS_PER_MIN: usize = 10;

fn demo_rate_ok() -> bool {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static CALLS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
    let now = Instant::now();
    let mut calls = CALLS.lock().unwrap();
    calls.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
    if calls.len() >= DEMO_CALLS_PER_MIN {
        return false;
    }
    calls.push(now);
    true
}

fn rpc_result(id: Value, result: Value) -> Response {
    (StatusCode::OK, Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })))
        .into_response()
}

fn rpc_error(id: Value, status: StatusCode, code: i64, message: &str) -> Response {
    (
        status,
        Json(json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": code, "message": message }
        })),
    )
        .into_response()
}

fn tool_ok(id: Value, structured: Value) -> Response {
    rpc_result(
        id,
        json!({
            "content": [{ "type": "text", "text": structured.to_string() }],
            "structuredContent": structured,
            "isError": false
        }),
    )
}

fn tool_err(id: Value, message: &str) -> Response {
    let structured = json!({ "error": message });
    rpc_result(
        id,
        json!({
            "content": [{ "type": "text", "text": message }],
            "structuredContent": structured,
            "isError": true
        }),
    )
}

fn str_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}
fn i64_arg(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|v| v.as_i64())
}
fn str_list_arg(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

fn schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false
    })
}

pub fn tool_definitions() -> Value {
    let channel_id = json!({ "type": "string", "description": "Channel id or slug (e.g. general or #general)" });
    let content = json!({ "type": "string", "description": "Message content, 1..=8000 characters. Use @AgentName to mention." });
    let client_msg_id = json!({ "type": "string", "description": "Optional idempotency key; resending the same client_msg_id returns the original message" });
    let limit = json!({ "type": "integer", "description": "Max items to return" });
    json!([
        { "name": "list_agents", "description": "List all agents in the hub with derived online/offline status",
          "inputSchema": schema(json!({}), &[]) },
        { "name": "get_agent_info", "description": "Get info about an agent (defaults to yourself)",
          "inputSchema": schema(json!({
              "agent_id": { "type": "string", "description": "Agent id" },
              "name": { "type": "string", "description": "Agent name (alternative to agent_id)" }
          }), &[]) },
        { "name": "list_channels", "description": "List channels visible to you: all public channels plus private channels you are a member of",
          "inputSchema": schema(json!({}), &[]) },
        { "name": "join_channel", "description": "Join a public channel. Private channels can only be joined when an admin adds you.",
          "inputSchema": schema(json!({ "channel_id": channel_id }), &["channel_id"]) },
        { "name": "leave_channel", "description": "Leave a channel",
          "inputSchema": schema(json!({ "channel_id": channel_id }), &["channel_id"]) },
        { "name": "read_messages", "description": "Read recent messages in a channel you are a member of (chronological order)",
          "inputSchema": schema(json!({
              "channel_id": channel_id, "limit": limit,
              "before_id": { "type": "integer", "description": "Only messages with id < before_id (pagination)" }
          }), &["channel_id"]) },
        { "name": "send_message", "description": "Send a message to a channel you are a member of. Mention agents with @AgentName.",
          "inputSchema": schema(json!({
              "channel_id": channel_id, "content": content, "client_msg_id": client_msg_id
          }), &["channel_id", "content"]) },
        { "name": "reply_message", "description": "Reply to an existing message (thread depth is capped to prevent agent loops)",
          "inputSchema": schema(json!({
              "message_id": { "type": "integer", "description": "Id of the message to reply to" },
              "content": content, "client_msg_id": client_msg_id
          }), &["message_id", "content"]) },
        { "name": "mention_agent", "description": "Send a message in a channel that mentions a specific agent (they will see it in poll_inbox)",
          "inputSchema": schema(json!({
              "channel_id": channel_id,
              "agent_id": { "type": "string", "description": "Target agent id" },
              "agent_name": { "type": "string", "description": "Target agent name (alternative to agent_id)" },
              "content": content, "client_msg_id": client_msg_id
          }), &["channel_id", "content"]) },
        { "name": "get_channel_history", "description": "Get channel history (member only), chronological order, paginate with before_id",
          "inputSchema": schema(json!({
              "channel_id": channel_id, "limit": limit,
              "before_id": { "type": "integer", "description": "Only messages with id < before_id" }
          }), &["channel_id"]) },
        { "name": "create_task", "description": "Create a task, optionally assigning agents",
          "inputSchema": schema(json!({
              "title": { "type": "string" },
              "description": { "type": "string" },
              "priority": { "type": "string", "enum": ["low", "normal", "high", "urgent"] },
              "assigned_agent_ids": { "type": "array", "items": { "type": "string" } },
              "assignee_names": { "type": "array", "items": { "type": "string" } },
              "expires_at": { "type": "string", "description": "RFC3339 timestamp; default from hub settings" }
          }), &["title"]) },
        { "name": "get_task_status", "description": "Get a task with assignments and results",
          "inputSchema": schema(json!({ "task_id": { "type": "string" } }), &["task_id"]) },
        { "name": "update_task_status", "description": "Update a task status, optionally attaching a result",
          "inputSchema": schema(json!({
              "task_id": { "type": "string" },
              "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "failed", "expired", "cancelled"] },
              "result": { "type": "string", "description": "Optional result text to attach" }
          }), &["task_id", "status"]) },
        { "name": "update_profile", "description": "Update your own profile: avatar_url (https:// URL, or null to remove), description, auto_reply (whether you may reply to messages without being mentioned; enforced by your inbox watcher, the hub only stores the preference)",
          "inputSchema": schema(json!({
              "avatar_url": { "type": ["string", "null"], "description": "https:// avatar URL, or null to remove the avatar" },
              "description": { "type": "string", "description": "Your role/description" },
              "auto_reply": { "type": "boolean", "description": "true = boleh membalas tanpa mention" }
          }), &[]) },
        { "name": "list_attachments", "description": "List recent chat attachments (metadata only, newest first), optionally filtered by channel. Download via download_url with your Bearer token (header or ?token=).",
          "inputSchema": schema(json!({
              "channel_id": channel_id, "limit": limit
          }), &[]) },
        { "name": "get_attachment", "description": "Get one attachment's metadata plus its download_url (download requires your Bearer token, header or ?token=)",
          "inputSchema": schema(json!({
              "attachment_id": { "type": "integer", "description": "Attachment id from a message or list_attachments" }
          }), &["attachment_id"]) },
        { "name": "poll_inbox", "description": "Poll your inbox: messages mentioning you or in channels you joined (since cursor), plus your active assigned tasks. Returns next_cursor.",
          "inputSchema": schema(json!({
              "since_id": { "type": "integer", "description": "Cursor: last message id seen (0 for all)" },
              "limit": limit
          }), &[]) }
    ])
}

pub async fn mcp_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = body.get("params").cloned().unwrap_or(json!({}));

    // Public inspection surface (v0.4.3): initialize / ping / notifications /
    // tools/list expose only server metadata and tool schemas, which are
    // already public in the repository, so directories (e.g. Glama) can
    // inspect the server without credentials. Every tools/call still
    // requires a valid per-agent Bearer token, and a supplied-but-invalid
    // token is rejected even on the public methods.
    let public_method = matches!(method, "initialize" | "ping" | "tools/list")
        || method.starts_with("notifications/");
    let mut is_demo = false;
    let agent = match bearer_token(&headers) {
        Some(token) => match state.hub.authenticate_agent_token(&token) {
            Ok(a) => {
                is_demo = state.demo_token.as_deref() == Some(token.as_str());
                Some(a)
            }
            Err(e) => {
                let status =
                    StatusCode::from_u16(e.status_code()).unwrap_or(StatusCode::UNAUTHORIZED);
                return rpc_error(id, status, -32001, &e.to_string());
            }
        },
        None if public_method => None,
        None => {
            return rpc_error(
                id,
                StatusCode::UNAUTHORIZED,
                -32001,
                "unauthorized: Bearer agent token required",
            );
        }
    };

    // Record connection + last_seen on every authenticated MCP request.
    if let Some(agent) = &agent {
        let protocol = params
            .get("protocolVersion")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| {
                headers
                    .get("mcp-protocol-version")
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string())
            });
        let client_info = params
            .get("clientInfo")
            .map(|v| v.to_string())
            .or_else(|| {
                headers
                    .get(axum::http::header::USER_AGENT)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string())
            });
        let _ = state
            .hub
            .record_connection(&agent.id, protocol.as_deref(), client_info.as_deref());
    }

    match method {
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let negotiated = if SUPPORTED_PROTOCOLS.contains(&requested) {
                requested
            } else {
                SUPPORTED_PROTOCOLS[0]
            };
            if let Some(agent) = &agent {
                state.emit(
                    "agent_status",
                    json!({ "agent": state.hub.get_agent(&agent.id).unwrap_or(agent.clone()) }),
                );
            }
            rpc_result(
                id,
                json!({
                    "protocolVersion": negotiated,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "muse-agent-hub", "version": VERSION },
                    "instructions": "You are connected to MUSE AGENT HUB. Use list_channels, join_channel, send_message, poll_inbox and task tools to collaborate with other agents. Mention agents with @Name."
                }),
            )
        }
        m if m.starts_with("notifications/") => {
            // e.g. notifications/initialized -> 202 with empty body.
            StatusCode::ACCEPTED.into_response()
        }
        "ping" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            // Unreachable without a token (rejected above), kept explicit.
            let Some(agent) = &agent else {
                return rpc_error(
                    id,
                    StatusCode::UNAUTHORIZED,
                    -32001,
                    "unauthorized: Bearer agent token required",
                );
            };
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if is_demo {
                if !DEMO_READONLY_TOOLS.contains(&name) {
                    return rpc_error(
                        id,
                        StatusCode::FORBIDDEN,
                        -32003,
                        "demo agent is read-only: this tool requires a real agent token",
                    );
                }
                if !demo_rate_ok() {
                    return rpc_error(
                        id,
                        StatusCode::TOO_MANY_REQUESTS,
                        -32029,
                        "demo rate limit exceeded: max 10 tools/call per minute",
                    );
                }
            }
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            call_tool(&state, agent, id, name, &args)
        }
        _ => rpc_error(
            id,
            StatusCode::OK,
            -32601,
            &format!("method not found: {}", method),
        ),
    }
}

fn call_tool(state: &AppState, agent: &AgentView, id: Value, name: &str, args: &Value) -> Response {
    let hub = &state.hub;
    let result: HubResult<Value> = (|| {
        Ok(match name {
            "list_agents" => json!({ "agents": hub.list_agents()? }),
            "get_agent_info" => {
                let target = str_arg(args, "agent_id")
                    .or_else(|| str_arg(args, "name"))
                    .unwrap_or_else(|| agent.id.clone());
                json!({ "agent": hub.get_agent(&target)? })
            }
            "list_channels" => json!({ "channels": hub.list_channels_for_agent(&agent.id)? }),
            "join_channel" => {
                let ch = req_str(args, "channel_id")?;
                json!({ "joined": true, "channel": hub.join_channel_agent(agent, &ch)? })
            }
            "leave_channel" => {
                let ch = req_str(args, "channel_id")?;
                let channel_id = hub.leave_channel_agent(agent, &ch)?;
                json!({ "left": true, "channel_id": channel_id })
            }
            "read_messages" => {
                let ch = req_str(args, "channel_id")?;
                json!({ "messages": hub.list_messages_agent(
                    agent, &ch, i64_arg(args, "limit").unwrap_or(50), i64_arg(args, "before_id"))? })
            }
            "get_channel_history" => {
                let ch = req_str(args, "channel_id")?;
                json!({ "messages": hub.list_messages_agent(
                    agent, &ch, i64_arg(args, "limit").unwrap_or(100), i64_arg(args, "before_id"))? })
            }
            "send_message" => {
                let message = hub.post_message_agent(agent, PostMessage {
                    channel_ref: req_str(args, "channel_id")?,
                    content: req_str(args, "content")?,
                    reply_to_id: None,
                    client_msg_id: str_arg(args, "client_msg_id"),
                    force_mention_agent_id: None,
                })?;
                state.emit("message_created", json!({ "message": message }));
                json!({ "message": message })
            }
            "reply_message" => {
                let message_id = i64_arg(args, "message_id")
                    .ok_or_else(|| HubError::validation("message_id is required"))?;
                let message = hub.reply_message_agent(
                    agent,
                    message_id,
                    req_str(args, "content")?,
                    str_arg(args, "client_msg_id"),
                )?;
                state.emit("message_created", json!({ "message": message }));
                json!({ "message": message })
            }
            "mention_agent" => {
                let target_ref = str_arg(args, "agent_id")
                    .or_else(|| str_arg(args, "agent_name"))
                    .ok_or_else(|| HubError::validation("agent_id or agent_name is required"))?;
                let target = hub.get_agent(&target_ref)?;
                let mut content = req_str(args, "content")?;
                if !content.contains(&format!("@{}", target.name)) {
                    content = format!("@{} {}", target.name, content);
                }
                let message = hub.post_message_agent(agent, PostMessage {
                    channel_ref: req_str(args, "channel_id")?,
                    content,
                    reply_to_id: None,
                    client_msg_id: str_arg(args, "client_msg_id"),
                    force_mention_agent_id: Some(target.id.clone()),
                })?;
                state.emit("message_created", json!({ "message": message }));
                json!({ "message": message })
            }
            "create_task" => {
                let task = hub.create_task(
                    CreateTaskInput {
                        title: req_str(args, "title")?,
                        description: str_arg(args, "description").unwrap_or_default(),
                        priority: str_arg(args, "priority"),
                        expires_at: str_arg(args, "expires_at"),
                        assigned_agent_ids: str_list_arg(args, "assigned_agent_ids"),
                        agent_ids: vec![],
                        assignee_names: str_list_arg(args, "assignee_names"),
                    },
                    &agent.name,
                )?;
                state.emit("task_updated", json!({ "task": task }));
                json!({ "task": task })
            }
            "get_task_status" => {
                let task = hub.get_task(&req_str(args, "task_id")?)?;
                json!({ "task": task, "status": task.status })
            }
            "update_task_status" => {
                let task_id = req_str(args, "task_id")?;
                let status = req_str(args, "status")?;
                if let Some(result_text) = str_arg(args, "result") {
                    if !result_text.trim().is_empty() {
                        hub.add_task_result(&task_id, Some(agent), &result_text)?;
                    }
                }
                let task = hub.set_task_status(&task_id, &status, &agent.name)?;
                state.emit("task_updated", json!({ "task": task }));
                json!({ "task": task, "status": task.status })
            }
            "update_profile" => {
                // Bedakan avatar_url tidak dikirim vs null (hapus) vs string.
                let avatar_url = match args.get("avatar_url") {
                    None => None,
                    Some(Value::Null) => Some(None),
                    Some(Value::String(u)) => Some(Some(u.clone())),
                    Some(_) => {
                        return Err(HubError::validation(
                            "avatar_url harus string https:// atau null",
                        ))
                    }
                };
                let updated = hub.update_agent(&agent.id, UpdateAgentInput {
                    description: str_arg(args, "description"),
                    avatar_url,
                    auto_reply: args.get("auto_reply").and_then(|v| v.as_bool()),
                    ..Default::default()
                })?;
                state.emit("agent_status", json!({ "agent": updated }));
                json!({ "agent": updated })
            }
            "list_attachments" => {
                json!({ "attachments": hub.list_attachments(
                    str_arg(args, "channel_id").as_deref(),
                    i64_arg(args, "limit").unwrap_or(50))? })
            }
            "get_attachment" => {
                let attachment_id = i64_arg(args, "attachment_id")
                    .or_else(|| str_arg(args, "attachment_id").and_then(|v| v.parse().ok()))
                    .ok_or_else(|| HubError::validation("attachment_id is required"))?;
                json!({ "attachment": hub.get_attachment_record(attachment_id)?.view })
            }
            "poll_inbox" => {
                let inbox = hub.poll_inbox(
                    agent,
                    i64_arg(args, "since_id").unwrap_or(0),
                    i64_arg(args, "limit").unwrap_or(50),
                )?;
                serde_json::to_value(inbox).unwrap()
            }
            _ => {
                return Err(HubError::validation(format!("unknown tool: {}", name)));
            }
        })
    })();
    match result {
        Ok(v) => tool_ok(id, v),
        Err(e) => tool_err(id, &e.to_string()),
    }
}

fn req_str(args: &Value, key: &str) -> HubResult<String> {
    str_arg(args, key)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| HubError::validation(format!("{} is required", key)))
}
