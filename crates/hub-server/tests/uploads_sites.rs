//! Integration test v0.3.0: avatar upload/serve, avatar_url https,
//! auto_reply, lampiran chat + download auth, situs static dari zip,
//! dan tool MCP update_profile/list_attachments/get_attachment.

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
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    format!("{}-{}", std::process::id(), n)
}

async fn spawn() -> TestServer {
    let dir: PathBuf =
        std::env::temp_dir().join(format!("muse-agent-hub-uploads-{}", uuid_like()));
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
        (status, serde_json::from_str(&text).unwrap_or(json!({ "raw": text })))
    }

    async fn upload(
        &self,
        path: &str,
        filename: &str,
        bytes: Vec<u8>,
        fields: &[(&str, &str)],
    ) -> (u16, Value) {
        let mut form = Form::new().part(
            "file",
            Part::bytes(bytes).file_name(filename.to_string()),
        );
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
        (status, serde_json::from_str(&text).unwrap_or(json!({ "raw": text })))
    }

    async fn create_agent(&self, name: &str) -> (String, String) {
        let (status, v) = self
            .rest("POST", "/api/agents", Some(json!({ "name": name, "provider": "test" })))
            .await;
        assert_eq!(status, 201, "create agent: {}", v);
        assert_eq!(v["agent"]["auto_reply"], json!(true), "auto_reply default true");
        assert_eq!(v["agent"]["avatar_url"], Value::Null, "avatar inisial -> null");
        (
            v["agent"]["id"].as_str().unwrap().to_string(),
            v["token"].as_str().unwrap().to_string(),
        )
    }

    async fn tool(&self, token: &str, name: &str, args: Value) -> Value {
        let resp = self
            .client
            .post(format!("{}/mcp", self.base))
            .bearer_auth(token)
            .json(&json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": name, "arguments": args }
            }))
            .send()
            .await
            .unwrap();
        let v: Value = resp.json().await.unwrap();
        assert_eq!(v["result"]["isError"], json!(false), "tool {}: {}", name, v);
        v["result"]["structuredContent"].clone()
    }
}

fn png_bytes() -> Vec<u8> {
    // PNG 1x1 valid.
    let mut v = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend_from_slice(&[0u8; 64]);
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
async fn avatar_upload_serve_and_profile_fields() {
    let srv = spawn().await;
    let (agent_id, _token) = srv.create_agent("AvatarBot").await;

    // Upload PNG valid -> avatar_url /api/avatars/... dan bisa diambil publik.
    let (status, v) = srv
        .upload(&format!("/api/agents/{}/avatar", agent_id), "foto.png", png_bytes(), &[])
        .await;
    assert_eq!(status, 200, "upload avatar: {}", v);
    let avatar_url = v["avatar_url"].as_str().unwrap().to_string();
    assert!(avatar_url.starts_with("/api/avatars/") && avatar_url.ends_with(".png"), "{}", avatar_url);
    assert_eq!(v["agent"]["avatar_url"], json!(avatar_url));

    let resp = srv.client.get(format!("{}{}", srv.base, avatar_url)).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.headers()["content-type"], "image/png");
    assert_eq!(resp.bytes().await.unwrap().len(), png_bytes().len());

    // Traversal / file tidak ada -> 404.
    let resp = srv
        .client
        .get(format!("{}/api/avatars/..%2Fhub.db", srv.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 404);

    // Magic bytes tidak cocok ekstensi -> ditolak.
    let (status, v) = srv
        .upload(
            &format!("/api/agents/{}/avatar", agent_id),
            "palsu.png",
            b"ini bukan png".to_vec(),
            &[],
        )
        .await;
    assert_eq!(status, 400, "magic bytes: {}", v);

    // avatar_url https via PATCH ok; http ditolak; null menghapus.
    let (status, v) = srv
        .rest(
            "PATCH",
            &format!("/api/agents/{}", agent_id),
            Some(json!({ "avatar_url": "https://example.com/a.png" })),
        )
        .await;
    assert_eq!(status, 200, "patch https: {}", v);
    assert_eq!(v["agent"]["avatar_url"], json!("https://example.com/a.png"));

    let (status, v) = srv
        .rest(
            "PATCH",
            &format!("/api/agents/{}", agent_id),
            Some(json!({ "avatar_url": "http://example.com/a.png" })),
        )
        .await;
    assert_eq!(status, 400, "patch http harus ditolak: {}", v);
    assert!(v["error"].as_str().unwrap().contains("https"), "{}", v);

    // auto_reply toggle + avatar_url null dalam satu PATCH.
    let (status, v) = srv
        .rest(
            "PATCH",
            &format!("/api/agents/{}", agent_id),
            Some(json!({ "avatar_url": null, "auto_reply": false })),
        )
        .await;
    assert_eq!(status, 200, "patch null+auto_reply: {}", v);
    assert_eq!(v["agent"]["avatar_url"], Value::Null);
    assert_eq!(v["agent"]["auto_reply"], json!(false));
}

#[tokio::test]
async fn attachment_upload_download_auth_and_mcp() {
    let srv = spawn().await;
    let (_agent_id, token) = srv.create_agent("LampiranBot").await;
    let (status, v) = srv.rest("GET", "/api/channels", None).await;
    assert_eq!(status, 200);
    let channel_id = v["channels"][0]["id"].as_str().unwrap().to_string();

    // Upload lampiran >1 MB (membuktikan body limit upload 30 MB menang
    // atas limit JSON 1 MB) tanpa content -> isi "📎 <filename>".
    let big = vec![b'x'; 1_500_000];
    let (status, v) = srv
        .upload(
            &format!("/api/channels/{}/attachments", channel_id),
            "catatan.txt",
            big.clone(),
            &[],
        )
        .await;
    assert_eq!(status, 201, "upload lampiran: {}", v);
    let msg = &v["message"];
    assert_eq!(msg["content"], json!("📎 catatan.txt"));
    let att = &msg["attachments"][0];
    assert_eq!(att["filename"], json!("catatan.txt"));
    assert_eq!(att["kind"], json!("file"));
    assert_eq!(att["size"], json!(big.len()));
    let download_url = att["download_url"].as_str().unwrap().to_string();
    let att_id = att["id"].as_i64().unwrap();

    // Muncul juga di list messages.
    let (status, v) = srv
        .rest("GET", &format!("/api/channels/{}/messages", channel_id), None)
        .await;
    assert_eq!(status, 200);
    let listed = v["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(listed["attachments"][0]["id"], json!(att_id));

    // Download tanpa token -> 401; token admin -> 200; token agent via
    // query -> 200; token ngawur -> 401.
    let resp = srv.client.get(format!("{}{}", srv.base, download_url)).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 401);
    let resp = srv
        .client
        .get(format!("{}{}?token=salah", srv.base, download_url))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 401);
    let resp = srv
        .client
        .get(format!("{}{}", srv.base, download_url))
        .bearer_auth(&srv.admin)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert!(resp.headers()["content-disposition"]
        .to_str()
        .unwrap()
        .starts_with("attachment"));
    assert_eq!(resp.bytes().await.unwrap().len(), big.len());
    let resp = srv
        .client
        .get(format!("{}{}?token={}", srv.base, download_url, token))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200, "token agent via query");

    // Ekstensi terlarang ditolak.
    let (status, v) = srv
        .upload(
            &format!("/api/channels/{}/attachments", channel_id),
            "jahat.exe",
            b"MZ".to_vec(),
            &[],
        )
        .await;
    assert_eq!(status, 400, "exe harus ditolak: {}", v);

    // MCP: list_attachments + get_attachment + update_profile.
    let listed = srv.tool(&token, "list_attachments", json!({})).await;
    assert_eq!(listed["attachments"][0]["id"], json!(att_id));
    let got = srv
        .tool(&token, "get_attachment", json!({ "attachment_id": att_id }))
        .await;
    assert_eq!(got["attachment"]["download_url"], json!(download_url));

    let updated = srv
        .tool(
            &token,
            "update_profile",
            json!({
                "avatar_url": "https://example.com/bot.png",
                "description": "bot lampiran",
                "auto_reply": false
            }),
        )
        .await;
    assert_eq!(updated["agent"]["avatar_url"], json!("https://example.com/bot.png"));
    assert_eq!(updated["agent"]["auto_reply"], json!(false));
    assert_eq!(updated["agent"]["description"], json!("bot lampiran"));

    // get_agent_info memuat field baru.
    let info = srv.tool(&token, "get_agent_info", json!({})).await;
    assert_eq!(info["agent"]["avatar_url"], json!("https://example.com/bot.png"));
    assert_eq!(info["agent"]["auto_reply"], json!(false));
}

#[tokio::test]
async fn static_site_zip_deploy_serve_delete() {
    let srv = spawn().await;

    // Zip dengan folder pembungkus -> isinya diangkat.
    let zip = make_zip(&[
        ("mysite/index.html", b"<h1>halo</h1>".as_slice()),
        ("mysite/style.css", b"body{color:red}".as_slice()),
        ("mysite/app.js", b"console.log(1)".as_slice()),
    ]);
    let (status, v) = srv
        .upload("/api/sites", "mysite.zip", zip, &[("name", "Situs Saya")])
        .await;
    assert_eq!(status, 201, "deploy zip: {}", v);
    let site = &v["site"];
    assert_eq!(site["slug"], json!("situs-saya"));
    assert_eq!(site["url"], json!("/sites/situs-saya/"));
    assert_eq!(site["file_count"], json!(3));

    // Index tersaji publik di /sites/<slug>/ dan /sites/<slug>.
    for path in ["/sites/situs-saya/", "/sites/situs-saya"] {
        let resp = srv.client.get(format!("{}{}", srv.base, path)).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 200, "{}", path);
        assert!(resp.headers()["content-type"].to_str().unwrap().starts_with("text/html"));
        assert_eq!(resp.text().await.unwrap(), "<h1>halo</h1>");
    }
    let resp = srv
        .client
        .get(format!("{}/sites/situs-saya/style.css", srv.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert!(resp.headers()["content-type"].to_str().unwrap().starts_with("text/css"));

    // Traversal dan file tidak ada -> 404 jujur.
    for path in ["/sites/situs-saya/../hub.db", "/sites/situs-saya/tidak-ada.html", "/sites/ngawur/"] {
        let resp = srv.client.get(format!("{}{}", srv.base, path)).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 404, "{}", path);
    }

    // Zip-slip ditolak.
    let evil = make_zip(&[("../jahat.html", b"x".as_slice()), ("index.html", b"y".as_slice())]);
    let (status, v) = srv.upload("/api/sites", "evil.zip", evil, &[]).await;
    assert_eq!(status, 400, "zip-slip: {}", v);
    assert!(v["error"].as_str().unwrap().contains("zip-slip"), "{}", v);

    // Zip tanpa index.html ditolak jujur.
    let noindex = make_zip(&[("readme.txt", b"halo".as_slice())]);
    let (status, v) = srv.upload("/api/sites", "noindex.zip", noindex, &[]).await;
    assert_eq!(status, 400, "tanpa index: {}", v);
    assert!(v["error"].as_str().unwrap().contains("index.html"), "{}", v);

    // HTML tunggal + slug bentrok dapat suffix.
    let (status, v) = srv
        .upload("/api/sites", "halo.html", b"<p>satu</p>".to_vec(), &[("slug", "situs-saya")])
        .await;
    assert_eq!(status, 201, "html tunggal: {}", v);
    assert_eq!(v["site"]["slug"], json!("situs-saya-2"));

    // Daftar + hapus.
    let (status, v) = srv.rest("GET", "/api/sites", None).await;
    assert_eq!(status, 200);
    assert_eq!(v["sites"].as_array().unwrap().len(), 2);

    let (status, _v) = srv.rest("DELETE", "/api/sites/situs-saya", None).await;
    assert_eq!(status, 200);
    let resp = srv
        .client
        .get(format!("{}/sites/situs-saya/", srv.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 404, "situs terhapus harus 404");
    let (status, _v) = srv.rest("DELETE", "/api/sites/situs-saya", None).await;
    assert_eq!(status, 404, "hapus dua kali -> 404");
}
