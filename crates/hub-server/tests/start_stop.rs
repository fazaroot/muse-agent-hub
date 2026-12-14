//! start() / ServerHandle lifecycle: bind first, health, graceful stop,
//! port freed afterwards. Also covers frontend_dir: None (on-device mode).

use hub_server::{start, ServerConfig};
use serde_json::Value;
use std::path::PathBuf;

fn temp_dir(tag: &str) -> PathBuf {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "muse-agent-hub-start-stop-{}-{}-{}",
        tag,
        std::process::id(),
        n
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn config(dir: PathBuf, bind: &str) -> ServerConfig {
    ServerConfig {
        bind: bind.to_string(),
        data_dir: dir,
        admin_token: Some("test-admin-token".to_string()),
        frontend_dir: None,
        demo_token: None,
    }
}

#[tokio::test]
async fn start_health_stop_frees_port() {
    let dir = temp_dir("lifecycle");
    let handle = start(config(dir.clone(), "127.0.0.1:0")).await.unwrap();
    let addr = handle.local_addr();
    assert_ne!(addr.port(), 0, "local_addr must resolve the bound port");
    assert!(!handle.is_finished());

    let client = reqwest::Client::new();
    let resp = client
        .get(format!("http://{}/api/health", addr))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let v: Value = resp.json().await.unwrap();
    assert_eq!(v["status"], "ok");

    // frontend_dir: None -> honest JSON 404 for non-API paths, never HTML.
    let resp = client.get(format!("http://{}/", addr)).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 404);
    let v: Value = resp.json().await.unwrap();
    assert!(
        v["error"].as_str().unwrap().contains("frontend not served"),
        "unexpected error body: {}",
        v
    );
    let resp = client
        .get(format!("http://{}/api/nope", addr))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 404);

    handle.stop().await.unwrap();

    // Port is free again immediately after stop returns.
    let rebound = std::net::TcpListener::bind(addr);
    assert!(rebound.is_ok(), "port {} not freed after stop: {:?}", addr, rebound.err());
    drop(rebound);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn start_bind_conflict_errors_immediately() {
    let dir = temp_dir("conflict");
    let handle = start(config(dir.clone(), "127.0.0.1:0")).await.unwrap();
    let addr = handle.local_addr();

    // Second start on the same address must fail at bind, not hang or
    // silently pick another port.
    let dir2 = temp_dir("conflict2");
    let err = start(config(dir2.clone(), &addr.to_string())).await;
    assert!(err.is_err(), "second bind on {} must error", addr);
    let msg = format!("{:#}", err.err().unwrap());
    assert!(msg.contains("failed to bind"), "unexpected error: {}", msg);

    // First server is unaffected.
    let client = reqwest::Client::new();
    let resp = client
        .get(format!("http://{}/api/health", addr))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);

    handle.stop().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir2);
}
