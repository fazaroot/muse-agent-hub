//! hub-android: on-device (Android) embedding of the Muse Agent Hub server.
//!
//! Java contract (class owned by the Android worker):
//! `com.fazax.museagenthub.HubNative` with instance native methods
//! - `nativeStart(String dataDir, String adminToken, String bind) -> boolean`
//! - `nativeStop() -> boolean`
//! - `nativeIsRunning() -> boolean`
//! - `nativeLastError() -> String` (empty string when there is no error)
//!
//! The server runs on a dedicated thread with its own Tokio runtime.
//! Start/stop are thread-safe through one global `Mutex`; a second start
//! while running is rejected (false + lastError). `start` only returns true
//! after the listener has actually bound (ready channel). Every error that
//! crosses to Java is sanitized: the admin token never appears in lastError.
//!
//! The core logic is platform-independent (host-testable); only the JNI
//! entry points are gated to `target_os = "android"`.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::thread::JoinHandle;

use hub_server::ServerConfig;
use tokio::sync::oneshot;

struct RunningServer {
    stop_tx: oneshot::Sender<()>,
    /// Thread result carries a sanitized stop error, if any. The thread
    /// never touches the global state itself (stop holds the lock while
    /// joining, so locking from the thread would deadlock).
    thread: JoinHandle<Result<(), String>>,
    local_addr: SocketAddr,
}

#[derive(Default)]
struct HubState {
    running: Option<RunningServer>,
    last_error: Option<String>,
}

fn state() -> &'static Mutex<HubState> {
    static STATE: OnceLock<Mutex<HubState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(HubState::default()))
}

/// Strip the exact admin token from an error message before it is stored or
/// returned to Java. The token must never leak into lastError or logs.
fn sanitize_error(message: &str, admin_token: &str) -> String {
    if admin_token.is_empty() {
        return message.to_string();
    }
    message.replace(admin_token, "[redacted]")
}

fn set_error(st: &mut HubState, message: String) {
    st.last_error = Some(message);
}

/// Drop a server whose thread already finished on its own (e.g. panic or
/// serve failure) so status never hangs as "running".
fn reap_finished(st: &mut HubState) {
    let finished = st
        .running
        .as_ref()
        .map(|r| r.thread.is_finished())
        .unwrap_or(false);
    if finished {
        if let Some(running) = st.running.take() {
            match running.thread.join() {
                Ok(Err(message)) => set_error(st, message),
                Ok(Ok(())) => {
                    if st.last_error.is_none() {
                        set_error(st, "server berhenti tak terduga".to_string());
                    }
                }
                Err(_) => set_error(st, "thread server panic".to_string()),
            }
        }
    }
}

/// Start the hub server. Returns true only after the listener bound
/// successfully. Rejects empty arguments and a second start while running.
pub fn start(data_dir: String, admin_token: String, bind: String) -> bool {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    reap_finished(&mut st);
    if st.running.is_some() {
        set_error(&mut st, "Muse Agent Hub sudah berjalan".to_string());
        return false;
    }
    if data_dir.trim().is_empty() {
        set_error(&mut st, "dataDir kosong".to_string());
        return false;
    }
    if admin_token.trim().is_empty() {
        set_error(&mut st, "adminToken kosong".to_string());
        return false;
    }
    if bind.trim().is_empty() {
        set_error(&mut st, "bind kosong".to_string());
        return false;
    }

    let config = ServerConfig {
        bind: bind.trim().to_string(),
        data_dir: PathBuf::from(data_dir.trim()),
        admin_token: Some(admin_token.clone()),
        // On-device the APK bundles the UI; the server is API-only.
        frontend_dir: None,
        demo_token: None,
    };
    let (ready_tx, ready_rx) = mpsc::channel::<Result<SocketAddr, String>>();
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let err_token = admin_token.clone();

    let thread = std::thread::Builder::new()
        .name("muse-agent-hub".to_string())
        .spawn(move || -> Result<(), String> {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    let message = sanitize_error(
                        &format!("gagal membuat runtime: {e}"),
                        &err_token,
                    );
                    let _ = ready_tx.send(Err(message.clone()));
                    return Err(message);
                }
            };
            runtime.block_on(async move {
                match hub_server::start(config).await {
                    Ok(handle) => {
                        let _ = ready_tx.send(Ok(handle.local_addr()));
                        let _ = stop_rx.await;
                        handle
                            .stop()
                            .await
                            .map_err(|e| sanitize_error(&format!("{e:#}"), &err_token))
                    }
                    Err(e) => {
                        let message = sanitize_error(&format!("{e:#}"), &err_token);
                        let _ = ready_tx.send(Err(message.clone()));
                        Err(message)
                    }
                }
            })
        });

    let thread = match thread {
        Ok(t) => t,
        Err(e) => {
            set_error(
                &mut st,
                sanitize_error(&format!("gagal memulai thread server: {e}"), &admin_token),
            );
            return false;
        }
    };

    match ready_rx.recv() {
        Ok(Ok(local_addr)) => {
            st.running = Some(RunningServer { stop_tx, thread, local_addr });
            st.last_error = None;
            true
        }
        Ok(Err(message)) => {
            let _ = thread.join();
            set_error(&mut st, message);
            false
        }
        Err(_) => {
            let _ = thread.join();
            set_error(&mut st, "server gagal start tanpa pesan error".to_string());
            false
        }
    }
}

/// Graceful stop + join. Returns false when not running or stop failed
/// (details in [`last_error`]).
pub fn stop() -> bool {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    reap_finished(&mut st);
    let Some(running) = st.running.take() else {
        return false;
    };
    let _ = running.stop_tx.send(());
    // Lock is held during join so start cannot race stop; the server thread
    // never needs this lock to shut down.
    match running.thread.join() {
        Ok(Ok(())) => {
            st.last_error = None;
            true
        }
        Ok(Err(message)) => {
            set_error(&mut st, message);
            false
        }
        Err(_) => {
            set_error(&mut st, "thread server panic saat berhenti".to_string());
            false
        }
    }
}

pub fn is_running() -> bool {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    reap_finished(&mut st);
    st.running.is_some()
}

/// Address the running server bound, if any.
pub fn local_addr() -> Option<SocketAddr> {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    reap_finished(&mut st);
    st.running.as_ref().map(|r| r.local_addr)
}

/// Last sanitized error, or empty string when there is none.
pub fn last_error() -> String {
    let st = state().lock().unwrap_or_else(|e| e.into_inner());
    st.last_error.clone().unwrap_or_default()
}

// ---------- JNI entry points (Android only) ----------

#[cfg(target_os = "android")]
mod jni_bridge {
    use jni::objects::{JObject, JString};
    use jni::sys::jboolean;
    use jni::JNIEnv;

    fn jstring_to_string(env: &mut JNIEnv, value: &JString) -> String {
        if value.as_raw().is_null() {
            return String::new();
        }
        match env.get_string(value) {
            Ok(java_str) => java_str.into(),
            Err(_) => String::new(),
        }
    }

    fn to_jboolean(value: bool) -> jboolean {
        if value {
            jni::sys::JNI_TRUE
        } else {
            jni::sys::JNI_FALSE
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_fazax_museagenthub_HubNative_nativeStart<'local>(
        mut env: JNIEnv<'local>,
        _this: JObject<'local>,
        data_dir: JString<'local>,
        admin_token: JString<'local>,
        bind: JString<'local>,
    ) -> jboolean {
        let data_dir = jstring_to_string(&mut env, &data_dir);
        let admin_token = jstring_to_string(&mut env, &admin_token);
        let bind = jstring_to_string(&mut env, &bind);
        match std::panic::catch_unwind(|| super::start(data_dir, admin_token, bind)) {
            Ok(result) => to_jboolean(result),
            Err(_) => {
                if let Ok(mut st) = super::state().lock() {
                    super::set_error(&mut st, "kesalahan internal saat start".to_string());
                }
                jni::sys::JNI_FALSE
            }
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_fazax_museagenthub_HubNative_nativeStop<'local>(
        _env: JNIEnv<'local>,
        _this: JObject<'local>,
    ) -> jboolean {
        match std::panic::catch_unwind(super::stop) {
            Ok(result) => to_jboolean(result),
            Err(_) => {
                if let Ok(mut st) = super::state().lock() {
                    super::set_error(&mut st, "kesalahan internal saat stop".to_string());
                }
                jni::sys::JNI_FALSE
            }
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_fazax_museagenthub_HubNative_nativeIsRunning<'local>(
        _env: JNIEnv<'local>,
        _this: JObject<'local>,
    ) -> jboolean {
        match std::panic::catch_unwind(super::is_running) {
            Ok(result) => to_jboolean(result),
            Err(_) => jni::sys::JNI_FALSE,
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_fazax_museagenthub_HubNative_nativeLastError<'local>(
        env: JNIEnv<'local>,
        _this: JObject<'local>,
    ) -> JString<'local> {
        let message = std::panic::catch_unwind(super::last_error).unwrap_or_default();
        match env.new_string(message) {
            Ok(s) => s,
            Err(_) => JString::from(JObject::null()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    // One sequential test: the global state must not be raced by parallel
    // tests in this binary.
    #[test]
    fn validation_and_lifecycle() {
        // Empty-argument validation (also covers null JStrings -> "").
        assert!(!start(String::new(), "tok".to_string(), "127.0.0.1:0".to_string()));
        assert!(last_error().contains("dataDir"));
        assert!(!start("/tmp".to_string(), "  ".to_string(), "127.0.0.1:0".to_string()));
        assert!(last_error().contains("adminToken"));
        assert!(!start("/tmp".to_string(), "tok".to_string(), String::new()));
        assert!(last_error().contains("bind"));
        assert!(!is_running());
        assert!(!stop(), "stop while not running must be false");

        // Real start on an ephemeral port; health must answer.
        let dir = std::env::temp_dir().join(format!(
            "muse-agent-hub-android-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let token = "super-secret-admin-token-xyz";
        assert!(start(
            dir.to_string_lossy().to_string(),
            token.to_string(),
            "127.0.0.1:0".to_string()
        ));
        assert!(is_running());
        assert_eq!(last_error(), "");
        let addr = local_addr().expect("running server has an address");

        let mut stream = std::net::TcpStream::connect(addr).unwrap();
        stream
            .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut body = String::new();
        stream.read_to_string(&mut body).unwrap();
        assert!(body.contains("200"), "health response: {}", body);
        assert!(body.contains("\"status\":\"ok\""), "health body: {}", body);

        // Second start while running is rejected; token never in lastError.
        assert!(!start(
            dir.to_string_lossy().to_string(),
            token.to_string(),
            "127.0.0.1:0".to_string()
        ));
        assert!(last_error().contains("sudah berjalan"));
        assert!(!last_error().contains(token));
        assert!(is_running(), "rejected second start must not kill the server");

        // Graceful stop frees the port; restart after stop works.
        assert!(stop());
        assert!(!is_running());
        assert!(std::net::TcpListener::bind(addr).is_ok(), "port not freed");
        assert!(start(
            dir.to_string_lossy().to_string(),
            token.to_string(),
            "127.0.0.1:0".to_string()
        ));
        assert!(is_running());
        assert!(stop());
        assert!(!is_running());

        // Bind failure surfaces sanitized via lastError.
        assert!(!start(
            dir.to_string_lossy().to_string(),
            token.to_string(),
            "256.256.256.256:99999".to_string()
        ));
        assert!(!last_error().is_empty());
        assert!(!last_error().contains(token));
        assert!(!is_running());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_strips_token() {
        assert_eq!(
            sanitize_error("bind failed for tok123 end", "tok123"),
            "bind failed for [redacted] end"
        );
        assert_eq!(sanitize_error("plain", ""), "plain");
    }
}
