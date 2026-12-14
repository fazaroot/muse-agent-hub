use hub_core::Hub;
use hub_server::{build_app, AppState};
use serde_json::{json, Value};
use std::path::PathBuf;

struct TestServer {
    base: String,
    admin: String,
    client: reqwest::Client,
    dir: PathBuf,
}

async fn spawn() -> TestServer {
    spawn_inner(false).await
}

async fn spawn_demo() -> TestServer {
    spawn_inner(true).await
}

async fn spawn_inner(demo: bool) -> TestServer {
    let dir = std::env::temp_dir().join(format!("muse-agent-hub-test-{}", uuid_like()));
    std::fs::create_dir_all(&dir).unwrap();
    let hub = Hub::open(&dir).unwrap();
    if demo {
        hub.ensure_demo_agent("mah_demo_glama_testing_only").unwrap();
    }
    let mut state = AppState::new(hub, "test-admin-token".to_string());
    if demo {
        state.demo_token = Some("mah_demo_glama_testing_only".to_string());
    }
    state.data_dir = dir.clone();
    state.frontend_dir = None;
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    TestServer {
        base: format!("http://{}", addr),
        admin: "test-admin-token".to_string(),
        client: reqwest::Client::new(),
        dir,
    }
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    format!("{}-{}", std::process::id(), n)
}

impl TestServer {
    async fn rest(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        self.rest_auth(method, path, body, Some(&self.admin.clone())).await
    }
    async fn rest_auth(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        token: Option<&str>,
    ) -> (u16, Value) {
        let mut req = match method {
            "GET" => self.client.get(format!("{}{}", self.base, path)),
            "POST" => self.client.post(format!("{}{}", self.base, path)),
            "PATCH" => self.client.patch(format!("{}{}", self.base, path)),
            "PUT" => self.client.put(format!("{}{}", self.base, path)),
            "DELETE" => self.client.delete(format!("{}{}", self.base, path)),
            _ => panic!("method"),
        };
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap();
        let value: Value = serde_json::from_str(&text).unwrap_or(json!({ "raw": text }));
        (status, value)
    }

    async fn mcp(&self, token: &str, method: &str, params: Value) -> (u16, Value) {
        let resp = self
            .client
            .post(format!("{}/mcp", self.base))
            .bearer_auth(token)
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap();
        let value: Value = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap()
        };
        (status, value)
    }

    async fn mcp_anon(&self, method: &str, params: Value) -> (u16, Value) {
        let resp = self
            .client
            .post(format!("{}/mcp", self.base))
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap();
        let value: Value = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap()
        };
        (status, value)
    }

    async fn tool(&self, token: &str, name: &str, args: Value) -> Value {
        let (status, v) = self
            .mcp(token, "tools/call", json!({ "name": name, "arguments": args }))
            .await;
        assert_eq!(status, 200, "tool {} http: {}", name, v);
        let result = &v["result"];
        assert_eq!(result["isError"], json!(false), "tool {} errored: {}", name, v);
        // content text must be JSON mirroring structuredContent
        let text = result["content"][0]["text"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(text).unwrap();
        assert_eq!(parsed, result["structuredContent"]);
        result["structuredContent"].clone()
    }

    async fn tool_err(&self, token: &str, name: &str, args: Value) -> String {
        let (status, v) = self
            .mcp(token, "tools/call", json!({ "name": name, "arguments": args }))
            .await;
        assert_eq!(status, 200, "tool {} http: {}", name, v);
        assert_eq!(v["result"]["isError"], json!(true), "tool {} should error: {}", name, v);
        v["result"]["content"][0]["text"].as_str().unwrap().to_string()
    }

    async fn create_agent(&self, name: &str) -> (String, String) {
        let (status, v) = self
            .rest("POST", "/api/agents", Some(json!({ "name": name, "provider": "test" })))
            .await;
        assert_eq!(status, 201, "create agent {}: {}", name, v);
        (
            v["agent"]["id"].as_str().unwrap().to_string(),
            v["token"].as_str().unwrap().to_string(),
        )
    }
}

#[tokio::test]
async fn full_hub_flow() {
    let srv = spawn().await;

    // Health is public; auth is enforced elsewhere.
    let (status, v) = srv.rest_auth("GET", "/api/health", None, None).await;
    assert_eq!(status, 200);
    assert_eq!(v["status"], "ok");
    assert!(v["version"].is_string());
    let (status, v) = srv.rest_auth("GET", "/api/dashboard", None, Some("wrong")).await;
    assert_eq!(status, 401);
    assert!(v["error"].is_string());
    let (status, v) = srv.rest("GET", "/api/auth/check", None).await;
    assert_eq!(status, 200);
    assert_eq!(v["authenticated"], true);
    assert_eq!(v["user"]["name"], "Astr");

    // Seeded: 6 default channels, zero fake agents.
    let (status, v) = srv.rest("GET", "/api/dashboard", None).await;
    assert_eq!(status, 200);
    assert_eq!(v["channels_total"], 6);
    assert_eq!(v["agents_total"], 0);
    assert_eq!(v["messages_total"], 0);

    // Agent validation + creation (token shown once).
    let (status, _) = srv
        .rest("POST", "/api/agents", Some(json!({ "name": "has space" })))
        .await;
    assert_eq!(status, 400);
    let (alpha_id, alpha_token) = srv.create_agent("Alpha").await;
    let (beta_id, beta_token) = srv.create_agent("Beta").await;
    let (status, _) = srv
        .rest("POST", "/api/agents", Some(json!({ "name": "Alpha" })))
        .await;
    assert_eq!(status, 409);

    // Channels: general seeded; private channel with only Alpha as member.
    let (_, v) = srv.rest("GET", "/api/channels", None).await;
    let general_id = v["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["slug"] == "general")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (status, v) = srv
        .rest(
            "POST",
            "/api/channels",
            Some(json!({ "name": "secret", "is_private": true })),
        )
        .await;
    assert_eq!(status, 201);
    let secret_id = v["channel"]["id"].as_str().unwrap().to_string();
    let (status, v) = srv
        .rest(
            "POST",
            &format!("/api/channels/{}/members", secret_id),
            Some(json!({ "agent_id": alpha_id })),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(v["channel"]["member_count"], 1);

    // MCP: wrong token rejected, initialize negotiates, notification -> 202.
    let (status, _) = srv.mcp("mah_wrongtokenwrongtoken", "ping", json!({})).await;
    assert_eq!(status, 401);
    let (status, v) = srv
        .mcp(
            &alpha_token,
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "test-client", "version": "1.0" }
            }),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(v["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(v["result"]["serverInfo"]["name"], "muse-agent-hub");
    let (status, v) = srv.mcp(&alpha_token, "notifications/initialized", json!({})).await;
    assert_eq!(status, 202);
    assert_eq!(v, Value::Null);
    let (status, v) = srv.mcp(&alpha_token, "tools/list", json!({})).await;
    assert_eq!(status, 200);
    let tools = v["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 17);
    for t in tools {
        assert!(t["inputSchema"]["properties"].is_object(), "tool {} schema", t["name"]);
    }
    assert!(tools.iter().any(|t| t["name"] == "poll_inbox"));

    // Public inspection surface (v0.4.3): no token -> initialize/ping/
    // tools/list OK (metadata only), tools/call and unknown methods 401.
    let (status, v) = srv
        .mcp_anon(
            "initialize",
            json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "glama-inspect", "version": "1" } }),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(v["result"]["serverInfo"]["name"], "muse-agent-hub");
    let (status, v) = srv.mcp_anon("tools/list", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(v["result"]["tools"].as_array().unwrap().len(), 17);
    let (status, _) = srv.mcp_anon("ping", json!({})).await;
    assert_eq!(status, 200);
    let (status, _) = srv
        .mcp_anon(
            "tools/call",
            json!({ "name": "list_channels", "arguments": {} }),
        )
        .await;
    assert_eq!(status, 401);
    let (status, _) = srv.mcp_anon("resources/list", json!({})).await;
    assert_eq!(status, 401);

    // Join public channel, send mention, dedup by client_msg_id.
    srv.tool(&alpha_token, "join_channel", json!({ "channel_id": "general" })).await;
    srv.tool(&beta_token, "join_channel", json!({ "channel_id": general_id })).await;
    let sent = srv
        .tool(
            &alpha_token,
            "send_message",
            json!({
                "channel_id": "general",
                "content": "@Beta halo, tolong cek task ini",
                "client_msg_id": "dup-1"
            }),
        )
        .await;
    let msg_id = sent["message"]["id"].as_i64().unwrap();
    assert_eq!(sent["message"]["mentions"], json!(["Beta"]));
    assert_eq!(sent["message"]["mention_agent_ids"], json!([beta_id]));
    assert_eq!(sent["message"]["sender_name"], "Alpha");
    let resent = srv
        .tool(
            &alpha_token,
            "send_message",
            json!({
                "channel_id": "general",
                "content": "@Beta halo, tolong cek task ini",
                "client_msg_id": "dup-1"
            }),
        )
        .await;
    assert_eq!(resent["message"]["id"].as_i64().unwrap(), msg_id, "dedup must not duplicate");

    // Beta polls inbox, sees the mention, replies.
    let inbox = srv.tool(&beta_token, "poll_inbox", json!({ "since_id": 0 })).await;
    assert_eq!(inbox["messages"].as_array().unwrap().len(), 1);
    assert_eq!(inbox["messages"][0]["id"].as_i64().unwrap(), msg_id);
    let cursor = inbox["next_cursor"].as_i64().unwrap();
    assert!(cursor >= msg_id);
    let reply = srv
        .tool(
            &beta_token,
            "reply_message",
            json!({ "message_id": msg_id, "content": "siap, saya cek sekarang" }),
        )
        .await;
    assert_eq!(reply["message"]["depth"], 1);
    assert_eq!(reply["message"]["thread_id"].as_i64().unwrap(), msg_id);
    assert_eq!(reply["message"]["reply_to_id"].as_i64().unwrap(), msg_id);

    // History contains both, chronological.
    let history = srv
        .tool(&alpha_token, "get_channel_history", json!({ "channel_id": "general" }))
        .await;
    let msgs = history["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 2);
    assert!(msgs[0]["id"].as_i64().unwrap() < msgs[1]["id"].as_i64().unwrap());

    // Private channel: non-member Beta cannot read/join/see it; Alpha can post.
    let err = srv
        .tool_err(&beta_token, "read_messages", json!({ "channel_id": secret_id }))
        .await;
    assert!(err.contains("not a member"), "{}", err);
    let err = srv
        .tool_err(&beta_token, "join_channel", json!({ "channel_id": secret_id }))
        .await;
    assert!(err.contains("private"), "{}", err);
    let visible = srv.tool(&beta_token, "list_channels", json!({})).await;
    assert!(!visible["channels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["slug"] == "secret"));
    srv.tool(
        &alpha_token,
        "send_message",
        json!({ "channel_id": secret_id, "content": "catatan rahasia" }),
    )
    .await;
    let inbox = srv
        .tool(&beta_token, "poll_inbox", json!({ "since_id": cursor }))
        .await;
    assert!(
        !inbox["messages"].as_array().unwrap().iter().any(|m| m["content"] == "catatan rahasia"),
        "private message must not leak into non-member inbox"
    );

    // Tasks: REST create+assign, MCP status/result, REST report.
    let (status, v) = srv
        .rest(
            "POST",
            "/api/tasks",
            Some(json!({
                "title": "Audit keamanan hub",
                "description": "Periksa token dan permission",
                "priority": "high",
                "assigned_agent_ids": [beta_id]
            })),
        )
        .await;
    assert_eq!(status, 201);
    let task_id = v["task"]["id"].as_str().unwrap().to_string();
    assert_eq!(v["task"]["status"], "pending");
    assert_eq!(v["task"]["assigned_agent_ids"], json!([beta_id]));

    let inbox = srv.tool(&beta_token, "poll_inbox", json!({ "since_id": cursor })).await;
    assert!(inbox["tasks"].as_array().unwrap().iter().any(|t| t["id"] == task_id));

    let st = srv
        .tool(&beta_token, "get_task_status", json!({ "task_id": task_id }))
        .await;
    assert_eq!(st["status"], "pending");
    let st = srv
        .tool(
            &beta_token,
            "update_task_status",
            json!({
                "task_id": task_id,
                "status": "in_progress",
                "result": "mulai audit, token ter-hash SHA-256"
            }),
        )
        .await;
    assert_eq!(st["status"], "in_progress");

    let (status, _) = srv
        .rest(
            "POST",
            &format!("/api/tasks/{}/results", task_id),
            Some(json!({ "content": "catatan admin" })),
        )
        .await;
    assert_eq!(status, 201);
    let (status, v) = srv
        .rest("PATCH", &format!("/api/tasks/{}/status", task_id), Some(json!({ "status": "completed" })))
        .await;
    assert_eq!(status, 200);
    assert_eq!(v["task"]["status"], "completed");
    let (status, v) = srv.rest("GET", &format!("/api/tasks/{}/report", task_id), None).await;
    assert_eq!(status, 200);
    let md = v["markdown"].as_str().unwrap();
    assert!(md.contains("Audit keamanan hub"));
    assert!(md.contains("token ter-hash SHA-256"));
    assert!(md.contains("@Beta"));

    // Admin message as Astr, search, mark read.
    let (status, v) = srv
        .rest(
            "POST",
            &format!("/api/channels/{}/messages", general_id),
            Some(json!({ "content": "pengumuman dari Astr untuk semua" })),
        )
        .await;
    assert_eq!(status, 201);
    assert_eq!(v["message"]["sender_type"], "user");
    assert_eq!(v["message"]["sender_name"], "Astr");
    let admin_msg_id = v["message"]["id"].as_i64().unwrap();
    let (status, v) = srv.rest("GET", "/api/messages/search?q=pengumuman", None).await;
    assert_eq!(status, 200);
    assert_eq!(v["messages"].as_array().unwrap().len(), 1);
    let (status, v) = srv
        .rest("POST", &format!("/api/messages/{}/read", admin_msg_id), None)
        .await;
    assert_eq!(status, 200);
    assert_eq!(v["read"], true);

    // Logs, connections, activity, settings.
    let (status, v) = srv.rest("GET", "/api/logs?limit=50", None).await;
    assert_eq!(status, 200);
    assert!(!v["logs"].as_array().unwrap().is_empty());
    // Pagination log: limit/offset/total + filter q.
    let total = v["total"].as_i64().unwrap();
    assert!(total >= 2);
    let (status, page1) = srv.rest("GET", "/api/logs?limit=1&offset=0", None).await;
    assert_eq!(status, 200);
    assert_eq!(page1["logs"].as_array().unwrap().len(), 1);
    assert_eq!(page1["total"].as_i64().unwrap(), total);
    let (status, page2) = srv.rest("GET", "/api/logs?limit=1&offset=1", None).await;
    assert_eq!(status, 200);
    assert_ne!(page1["logs"][0]["id"], page2["logs"][0]["id"]);
    let (status, filtered) = srv
        .rest("GET", "/api/logs?limit=10&offset=0&q=zzz-tidak-ada", None)
        .await;
    assert_eq!(status, 200);
    assert_eq!(filtered["total"].as_i64().unwrap(), 0);
    assert!(filtered["logs"].as_array().unwrap().is_empty());
    let (status, v) = srv.rest("GET", "/api/mcp/connections", None).await;
    assert_eq!(status, 200);
    assert!(!v["connections"].as_array().unwrap().is_empty());
    let (status, v) = srv
        .rest("GET", &format!("/api/agents/{}/activity", beta_id), None)
        .await;
    assert_eq!(status, 200);
    assert!(!v["messages"].as_array().unwrap().is_empty());
    let (status, v) = srv.rest("GET", "/api/settings", None).await;
    assert_eq!(status, 200);
    assert_eq!(v["max_depth"], 6);
    assert_eq!(v["rate_limit_per_min"], 30);

    // Agents online after MCP activity; dashboard counts are real.
    let (_, v) = srv.rest("GET", "/api/dashboard", None).await;
    assert_eq!(v["agents_total"], 2);
    assert_eq!(v["agents_online"], 2);
    assert_eq!(v["tasks_by_status"]["completed"], 1);

    // Token rotation: old token dies, new token works.
    let (status, v) = srv
        .rest("POST", &format!("/api/agents/{}/rotate-token", alpha_id), None)
        .await;
    assert_eq!(status, 200);
    let new_alpha_token = v["token"].as_str().unwrap().to_string();
    let (status, _) = srv.mcp(&alpha_token, "ping", json!({})).await;
    assert_eq!(status, 401);
    let (status, _) = srv.mcp(&new_alpha_token, "ping", json!({})).await;
    assert_eq!(status, 200);

    // Disable blocks MCP; enable restores.
    let (status, _) = srv.rest("POST", &format!("/api/agents/{}/disable", beta_id), None).await;
    assert_eq!(status, 200);
    let (status, _) = srv.mcp(&beta_token, "ping", json!({})).await;
    assert_eq!(status, 403);
    let (status, _) = srv.rest("POST", &format!("/api/agents/{}/enable", beta_id), None).await;
    assert_eq!(status, 200);
    let (status, _) = srv.mcp(&beta_token, "ping", json!({})).await;
    assert_eq!(status, 200);

    // Unknown API route -> JSON 404; SPA route -> html or honest 404, never 500.
    let (status, v) = srv.rest("GET", "/api/nope", None).await;
    assert_eq!(status, 404);
    assert!(v["error"].is_string());
    let resp = srv.client.get(format!("{}/some/spa/route", srv.base)).send().await.unwrap();
    assert!(resp.status().as_u16() == 200 || resp.status().as_u16() == 404);

    let _ = std::fs::remove_dir_all(&srv.dir);
}

#[tokio::test]
async fn depth_cap_and_rate_limit() {
    let srv = spawn().await;
    // Tighten limits via settings.
    let (status, v) = srv
        .rest(
            "PUT",
            "/api/settings",
            Some(json!({ "max_depth": 2, "rate_limit_per_min": 3, "task_expiry_hours": 72 })),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(v["max_depth"], 2);

    let (_id, token) = srv.create_agent("Gamma").await;
    srv.tool(&token, "join_channel", json!({ "channel_id": "general" })).await;
    let root = srv
        .tool(&token, "send_message", json!({ "channel_id": "general", "content": "root" }))
        .await;
    let root_id = root["message"]["id"].as_i64().unwrap();
    let r1 = srv
        .tool(&token, "reply_message", json!({ "message_id": root_id, "content": "depth 1" }))
        .await;
    let r1_id = r1["message"]["id"].as_i64().unwrap();
    let r2 = srv
        .tool(&token, "reply_message", json!({ "message_id": r1_id, "content": "depth 2" }))
        .await;
    let r2_id = r2["message"]["id"].as_i64().unwrap();
    assert_eq!(r2["message"]["depth"], 2);

    // Depth 3 exceeds max_depth=2 -> clear anti-loop error.
    let err = srv
        .tool_err(&token, "reply_message", json!({ "message_id": r2_id, "content": "depth 3" }))
        .await;
    assert!(err.contains("max reply depth"), "{}", err);

    // 3 successful messages in the window -> next send is rate limited.
    let err = srv
        .tool_err(&token, "send_message", json!({ "channel_id": "general", "content": "spam" }))
        .await;
    assert!(err.contains("rate limit"), "{}", err);

    let _ = std::fs::remove_dir_all(&srv.dir);
}

#[tokio::test]
async fn websocket_upgrade_requires_admin_token() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let srv = spawn().await;
    let addr = srv.base.trim_start_matches("http://").to_string();

    async fn handshake(addr: &str, path: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            path, addr
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = [0u8; 512];
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        String::from_utf8_lossy(&buf[..n]).to_string()
    }

    let ok = handshake(&addr, "/ws?token=test-admin-token").await;
    assert!(ok.contains("101"), "expected 101 upgrade, got: {}", ok);
    let denied = handshake(&addr, "/ws?token=wrong").await;
    assert!(denied.contains("401"), "expected 401, got: {}", denied);

    let _ = std::fs::remove_dir_all(&srv.dir);
}

#[tokio::test]
async fn demo_token_read_only() {
    let srv = spawn_demo().await;
    // Demo token (v0.4.3): read-only tools OK, writes 403.
    let demo = "mah_demo_glama_testing_only";
    let v = srv.tool(demo, "list_channels", json!({})).await;
    assert!(v["channels"].as_array().unwrap().iter().any(|c| c["slug"] == "general"));
    let v = srv.tool(demo, "read_messages", json!({ "channel_id": "general" })).await;
    assert!(v["messages"].is_array());
    for (name, args) in [
        ("send_message", json!({ "channel_id": "general", "content": "spam demo" })),
        ("join_channel", json!({ "channel_id": "development" })),
        ("create_task", json!({ "title": "demo task" })),
        ("update_profile", json!({ "description": "demo" })),
    ] {
        let (status, _) = srv
            .mcp(demo, "tools/call", json!({ "name": name, "arguments": args }))
            .await;
        assert_eq!(status, 403, "demo {} must be 403", name);
    }
}
