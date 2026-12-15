//! Integration test v0.5.0: backup terenkripsi, preview, import merge
//! idempotent, token agent tetap bekerja di rumah tujuan, lampiran/avatar/
//! situs ikut pindah, passphrase salah ditolak, dan import replace.

use hub_core::Hub;
use hub_server::{build_app, AppState};
use reqwest::multipart::{Form, Part};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;

struct TestServer {
    base: String,
    admin: String,
    client: reqwest::Client,
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{}-{}", std::process::id(), n)
}

async fn spawn(label: &str) -> TestServer {
    let dir: PathBuf = std::env::temp_dir().join(format!(
        "muse-agent-hub-backup-{}-{}",
        label,
        uuid_like()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let hub = Hub::open(&dir).unwrap();
    let mut state = AppState::new(hub, "test-admin-token".to_string());
    state.data_dir = dir;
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
    }
}

impl TestServer {
    async fn rest(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let mut req = match method {
            "GET" => self.client.get(format!("{}{}", self.base, path)),
            "POST" => self.client.post(format!("{}{}", self.base, path)),
            "PATCH" => self.client.patch(format!("{}{}", self.base, path)),
            "DELETE" => self.client.delete(format!("{}{}", self.base, path)),
            _ => panic!("method"),
        }
        .bearer_auth(&self.admin);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap();
        (
            status,
            serde_json::from_str(&text).unwrap_or(json!({ "raw": text })),
        )
    }

    async fn upload(
        &self,
        path: &str,
        filename: &str,
        bytes: Vec<u8>,
        fields: &[(&str, &str)],
    ) -> (u16, Value) {
        let mut form = Form::new().part("file", Part::bytes(bytes).file_name(filename.to_string()));
        for (k, v) in fields {
            form = form.text(k.to_string(), v.to_string());
        }
        let resp = self
            .client
            .post(format!("{}{}", self.base, path))
            .bearer_auth(&self.admin)
            .multipart(form)
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap();
        (
            status,
            serde_json::from_str(&text).unwrap_or(json!({ "raw": text })),
        )
    }

    async fn export(&self, passphrase: &str) -> Vec<u8> {
        let resp = self
            .client
            .post(format!("{}/api/backup/export", self.base))
            .bearer_auth(&self.admin)
            .json(&json!({ "passphrase": passphrase }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        assert!(resp.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .contains(".hubbackup"));
        resp.bytes().await.unwrap().to_vec()
    }

    async fn general_channel_id(&self) -> String {
        let (status, v) = self.rest("GET", "/api/channels", None).await;
        assert_eq!(status, 200, "channels: {}", v);
        v["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["slug"] == json!("general"))
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    }
}

fn png_bytes() -> Vec<u8> {
    let mut v = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend_from_slice(&[7u8; 64]);
    v
}

fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut buf = Vec::new();
    {
        let mut zw = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap();
    }
    buf
}

#[tokio::test]
async fn encrypted_backup_merge_replace_round_trip() {
    let source = spawn("source").await;
    let target = spawn("target").await;
    let passphrase = "passphrase-backup-yang-kuat";

    let (status, v) = source
        .rest(
            "POST",
            "/api/agents",
            Some(json!({ "name": "Nami", "provider": "test", "description": "Navigator" })),
        )
        .await;
    assert_eq!(status, 201, "create agent: {}", v);
    let agent_id = v["agent"]["id"].as_str().unwrap().to_string();
    let agent_token = v["token"].as_str().unwrap().to_string();

    let (status, v) = source
        .upload(
            &format!("/api/agents/{}/avatar", agent_id),
            "nami.png",
            png_bytes(),
            &[],
        )
        .await;
    assert_eq!(status, 200, "avatar: {}", v);

    let channel_id = source.general_channel_id().await;
    let (status, v) = source
        .rest(
            "POST",
            &format!("/api/channels/{}/members", channel_id),
            Some(json!({ "agent_id": agent_id })),
        )
        .await;
    assert_eq!(status, 200, "member: {}", v);
    let (status, v) = source
        .upload(
            &format!("/api/channels/{}/attachments", channel_id),
            "catatan.txt",
            b"isi lampiran backup".to_vec(),
            &[("content", "Halo @Nami dari backup"), ("client_msg_id", "backup-msg-1")],
        )
        .await;
    assert_eq!(status, 201, "attachment: {}", v);

    let (status, v) = source
        .rest(
            "POST",
            "/api/tasks",
            Some(json!({
                "title": "Uji migrasi",
                "description": "Task harus ikut backup",
                "assigned_agent_ids": [agent_id]
            })),
        )
        .await;
    assert_eq!(status, 201, "task: {}", v);

    let zip = make_zip(&[
        ("index.html", b"<h1>Situs backup</h1>"),
        ("assets/app.js", b"console.log('backup')"),
    ]);
    let (status, v) = source
        .upload("/api/sites", "situs.zip", zip, &[("name", "Situs Backup"), ("slug", "situs-backup")])
        .await;
    assert_eq!(status, 201, "site: {}", v);

    let backup = source.export(passphrase).await;
    let backup_text = String::from_utf8_lossy(&backup);
    assert!(backup_text.contains("muse-agent-hub-backup"));
    assert!(!backup_text.contains(&agent_token), "token plaintext tidak boleh ada di file backup");
    assert!(!backup_text.contains("Halo @Nami"), "isi pesan harus terenkripsi");

    // Passphrase salah ditolak di preview, tanpa mengubah target.
    let (status, v) = target
        .upload(
            "/api/backup/preview",
            "backup.hubbackup",
            backup.clone(),
            &[("passphrase", "passphrase-yang-salah"), ("mode", "merge")],
        )
        .await;
    assert_eq!(status, 400, "wrong passphrase: {}", v);
    assert!(v["error"].as_str().unwrap().contains("passphrase salah"), "{}", v);

    let (status, v) = target
        .upload(
            "/api/backup/preview",
            "backup.hubbackup",
            backup.clone(),
            &[("passphrase", passphrase), ("mode", "merge")],
        )
        .await;
    assert_eq!(status, 200, "preview: {}", v);
    assert_eq!(v["preview"]["counts"]["agents"], json!(1));
    assert_eq!(v["preview"]["counts"]["messages"], json!(1));
    assert_eq!(v["preview"]["counts"]["attachments"], json!(1));
    assert_eq!(v["preview"]["counts"]["sites"], json!(1));
    assert_eq!(v["preview"]["can_import"], json!(true));

    let (status, v) = target
        .upload(
            "/api/backup/import",
            "backup.hubbackup",
            backup.clone(),
            &[("passphrase", passphrase), ("mode", "merge")],
        )
        .await;
    assert_eq!(status, 200, "import merge: {}", v);
    assert_eq!(v["counts"]["messages"], json!(1));
    assert_eq!(v["counts"]["attachments"], json!(1));

    // Token lama bekerja di rumah tujuan karena hash token ikut terenkripsi.
    let resp = target
        .client
        .post(format!("{}/mcp", target.base))
        .bearer_auth(&agent_token)
        .json(&json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "list_channels", "arguments": {} }
        }))
        .send()
        .await
        .unwrap();
    let mcp: Value = resp.json().await.unwrap();
    assert_eq!(mcp["result"]["isError"], json!(false), "mcp token lama: {}", mcp);

    let (status, v) = target.rest("GET", "/api/agents", None).await;
    assert_eq!(status, 200);
    let agents = v["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["name"], json!("Nami"));
    let avatar_url = agents[0]["avatar_url"].as_str().unwrap().to_string();
    let resp = target
        .client
        .get(format!("{}{}", target.base, avatar_url))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.bytes().await.unwrap().len(), png_bytes().len());

    let target_channel = target.general_channel_id().await;
    let (status, v) = target
        .rest("GET", &format!("/api/channels/{}/messages", target_channel), None)
        .await;
    assert_eq!(status, 200, "messages target: {}", v);
    let messages = v["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["content"], json!("Halo @Nami dari backup"));
    let attachment_id = messages[0]["attachments"][0]["id"].as_i64().unwrap();
    let resp = target
        .client
        .get(format!(
            "{}/api/attachments/{}/download?token={}",
            target.base, attachment_id, target.admin
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.text().await.unwrap(), "isi lampiran backup");

    let resp = target
        .client
        .get(format!("{}/sites/situs-backup/", target.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert!(resp.text().await.unwrap().contains("Situs backup"));

    // Import merge kedua idempotent untuk pesan/lampiran.
    let (status, v) = target
        .upload(
            "/api/backup/import",
            "backup.hubbackup",
            backup.clone(),
            &[("passphrase", passphrase), ("mode", "merge")],
        )
        .await;
    assert_eq!(status, 200, "import merge kedua: {}", v);
    assert_eq!(v["counts"]["messages"], json!(0), "pesan tidak boleh dobel: {}", v);
    assert_eq!(v["counts"]["attachments"], json!(0), "lampiran tidak boleh dobel: {}", v);

    // Replace menghapus data ekstra target dan memasang isi backup persis.
    let (status, _) = target
        .rest("POST", "/api/agents", Some(json!({ "name": "ExtraBot" })))
        .await;
    assert_eq!(status, 201);
    let (status, v) = target
        .upload(
            "/api/backup/import",
            "backup.hubbackup",
            backup,
            &[("passphrase", passphrase), ("mode", "replace")],
        )
        .await;
    assert_eq!(status, 200, "import replace: {}", v);
    let (status, v) = target.rest("GET", "/api/agents", None).await;
    assert_eq!(status, 200);
    let names: Vec<&str> = v["agents"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["name"].as_str())
        .collect();
    assert_eq!(names, vec!["Nami"]);
}
