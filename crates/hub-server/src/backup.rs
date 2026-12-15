//! Endpoint backup terenkripsi v0.5.0 untuk backend Rust.
//!
//! Format file `.hubbackup` adalah JSON envelope AES-256-GCM dengan kunci
//! turunan PBKDF2-HMAC-SHA256. Format yang sama diimplementasikan Worker
//! dengan WebCrypto, sehingga backup Rust <-> Worker bisa saling dipindah.
//! Passphrase hanya dipakai sesaat di memori dan tidak pernah di-log.

use crate::uploads::{mime_for_ext, read_upload};
use crate::{error_response, hub_error_response, json_ok, require_admin, AppState, VERSION};
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Key, Nonce,
};
use axum::{
    extract::{Multipart, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use hmac::Hmac;
use hub_core::*;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

type ApiResult = Result<Response, Response>;

pub const BACKUP_MAX_BYTES: usize = 128 * 1024 * 1024;
const PBKDF2_ITERATIONS: u32 = 310_000;

#[derive(Serialize, Deserialize)]
struct BackupEnvelope {
    format: String,
    version: u32,
    created_at: String,
    source_backend: String,
    source_version: String,
    kdf: KdfParams,
    cipher: CipherParams,
    ciphertext_b64: String,
}

#[derive(Serialize, Deserialize)]
struct KdfParams {
    name: String,
    iterations: u32,
    salt_b64: String,
}

#[derive(Serialize, Deserialize)]
struct CipherParams {
    name: String,
    nonce_b64: String,
}

#[derive(Deserialize)]
pub struct ExportInput {
    passphrase: String,
}

fn bad(msg: impl Into<String>) -> Response {
    error_response(StatusCode::BAD_REQUEST, msg)
}

fn validate_passphrase(passphrase: &str) -> Result<(), Response> {
    if passphrase.chars().count() < 8 {
        return Err(bad(
            "passphrase backup minimal 8 karakter; disarankan 12 karakter atau lebih",
        ));
    }
    if passphrase.len() > 512 {
        return Err(bad("passphrase backup terlalu panjang"));
    }
    Ok(())
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2::<Hmac<Sha256>>(passphrase.as_bytes(), salt, iterations, &mut key)
        .expect("PBKDF2 output length is valid");
    key
}

fn encrypt_payload(payload: &BackupPayload, passphrase: &str) -> Result<Vec<u8>, Response> {
    validate_passphrase(passphrase)?;
    let plaintext = serde_json::to_vec(payload).map_err(|e| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("gagal menyusun payload backup: {}", e),
        )
    })?;
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce);
    let key = derive_key(passphrase, &salt, PBKDF2_ITERATIONS);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext.as_ref())
        .map_err(|_| {
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "gagal mengenkripsi backup",
            )
        })?;
    let envelope = BackupEnvelope {
        format: BACKUP_FORMAT.to_string(),
        version: BACKUP_VERSION,
        created_at: payload.created_at.clone(),
        source_backend: payload.source_backend.clone(),
        source_version: payload.source_version.clone(),
        kdf: KdfParams {
            name: "PBKDF2-HMAC-SHA256".to_string(),
            iterations: PBKDF2_ITERATIONS,
            salt_b64: B64.encode(salt),
        },
        cipher: CipherParams {
            name: "AES-256-GCM".to_string(),
            nonce_b64: B64.encode(nonce),
        },
        ciphertext_b64: B64.encode(ciphertext),
    };
    let bytes = serde_json::to_vec_pretty(&envelope).map_err(|e| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("gagal menyusun file backup: {}", e),
        )
    })?;
    if bytes.len() > BACKUP_MAX_BYTES {
        return Err(error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "backup terenkripsi {} byte melebihi batas {} byte; kurangi lampiran/situs besar dulu",
                bytes.len(),
                BACKUP_MAX_BYTES
            ),
        ));
    }
    Ok(bytes)
}

fn decrypt_payload(bytes: &[u8], passphrase: &str) -> Result<BackupPayload, Response> {
    validate_passphrase(passphrase)?;
    if bytes.len() > BACKUP_MAX_BYTES {
        return Err(error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "file backup {} byte melebihi batas {} byte",
                bytes.len(),
                BACKUP_MAX_BYTES
            ),
        ));
    }
    let envelope: BackupEnvelope = serde_json::from_slice(bytes).map_err(|_| {
        bad("file ini bukan backup Muse Agent Hub yang valid (.hubbackup)")
    })?;
    if envelope.format != BACKUP_FORMAT || envelope.version != BACKUP_VERSION {
        return Err(bad("format atau versi file backup tidak didukung"));
    }
    if envelope.kdf.name != "PBKDF2-HMAC-SHA256"
        || envelope.cipher.name != "AES-256-GCM"
        || !(100_000..=600_000).contains(&envelope.kdf.iterations)
    {
        return Err(bad("parameter enkripsi backup tidak didukung"));
    }
    let salt = B64
        .decode(&envelope.kdf.salt_b64)
        .map_err(|_| bad("salt backup rusak"))?;
    let nonce = B64
        .decode(&envelope.cipher.nonce_b64)
        .map_err(|_| bad("nonce backup rusak"))?;
    let ciphertext = B64
        .decode(&envelope.ciphertext_b64)
        .map_err(|_| bad("isi terenkripsi backup rusak"))?;
    if salt.len() != 16 || nonce.len() != 12 {
        return Err(bad("parameter enkripsi backup tidak valid"));
    }
    let key = derive_key(passphrase, &salt, envelope.kdf.iterations);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| {
            bad("passphrase salah atau file backup rusak/termodifikasi")
        })?;
    let payload: BackupPayload = serde_json::from_slice(&plaintext)
        .map_err(|_| bad("isi backup rusak setelah didekripsi"))?;
    validate_backup_payload(&payload).map_err(hub_error_response)?;
    Ok(payload)
}

fn ext_of(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn scan_site_files(data_dir: &Path, sites: &[Value]) -> Result<Vec<Value>, Response> {
    let mut out = Vec::new();
    for site in sites {
        let slug = site
            .get("slug")
            .and_then(|v| v.as_str())
            .ok_or_else(|| bad("metadata situs di database tidak valid"))?;
        let root = data_dir.join("sites").join(slug);
        if !root.is_dir() {
            return Err(error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!(
                    "folder situs '{}' tidak ditemukan di disk; backup dibatalkan agar tidak menghasilkan backup rusak",
                    slug
                ),
            ));
        }
        fn walk(
            root: &Path,
            dir: &Path,
            slug: &str,
            out: &mut Vec<Value>,
        ) -> Result<(), Response> {
            let entries = std::fs::read_dir(dir).map_err(|e| {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("gagal membaca folder situs '{}': {}", slug, e),
                )
            })?;
            for entry in entries {
                let entry = entry.map_err(|e| {
                    error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("gagal membaca file situs '{}': {}", slug, e),
                    )
                })?;
                let path = entry.path();
                let file_type = entry.file_type().map_err(|e| {
                    error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("gagal memeriksa file situs '{}': {}", slug, e),
                    )
                })?;
                if file_type.is_symlink() {
                    return Err(error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "situs '{}' berisi symlink; backup dibatalkan demi keamanan",
                            slug
                        ),
                    ));
                }
                if file_type.is_dir() {
                    walk(root, &path, slug, out)?;
                } else if file_type.is_file() {
                    let rel = path
                        .strip_prefix(root)
                        .map_err(|_| bad("path situs tidak valid"))?
                        .to_string_lossy()
                        .replace('\\', "/");
                    let size = entry
                        .metadata()
                        .map(|m| m.len() as i64)
                        .unwrap_or(0);
                    out.push(json!({
                        "slug": slug,
                        "path": rel,
                        "mime": mime_for_ext(&ext_of(&rel)),
                        "size": size,
                    }));
                }
            }
            Ok(())
        }
        walk(&root, &root, slug, &mut out)?;
    }
    out.sort_by(|a, b| {
        let ka = format!(
            "{}/{}",
            a.get("slug").and_then(|v| v.as_str()).unwrap_or(""),
            a.get("path").and_then(|v| v.as_str()).unwrap_or("")
        );
        let kb = format!(
            "{}/{}",
            b.get("slug").and_then(|v| v.as_str()).unwrap_or(""),
            b.get("path").and_then(|v| v.as_str()).unwrap_or("")
        );
        ka.cmp(&kb)
    });
    Ok(out)
}

fn read_required_file(data_dir: &Path, rel: &str) -> Result<Vec<u8>, Response> {
    std::fs::read(data_dir.join(rel)).map_err(|e| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!(
                "file '{}' tidak bisa dibaca ({}); backup dibatalkan agar tidak menghasilkan backup rusak",
                rel, e
            ),
        )
    })
}

fn collect_payload(state: &AppState) -> Result<BackupPayload, Response> {
    let mut data = state.hub.backup_data().map_err(hub_error_response)?;
    data.site_files = scan_site_files(&state.data_dir, &data.sites)?;
    let mut files: Vec<BackupFileInput> = Vec::new();
    for agent in &data.agents {
        if let Some(avatar) = agent.get("avatar").and_then(|v| v.as_str()) {
            if let Some(filename) = avatar.strip_prefix("/api/avatars/") {
                let rel = format!("avatars/{}", filename);
                if !files.iter().any(|f| f.path == rel) {
                    files.push(BackupFileInput {
                        mime: mime_for_ext(&ext_of(&rel)).to_string(),
                        bytes: read_required_file(&state.data_dir, &rel)?,
                        path: rel,
                    });
                }
            }
        }
    }
    for attachment in &data.attachments {
        let stored = attachment
            .get("stored_name")
            .and_then(|v| v.as_str())
            .ok_or_else(|| bad("metadata lampiran di database tidak valid"))?;
        let rel = format!("attachments/{}", stored);
        files.push(BackupFileInput {
            mime: attachment
                .get("mime")
                .and_then(|v| v.as_str())
                .unwrap_or("application/octet-stream")
                .to_string(),
            bytes: read_required_file(&state.data_dir, &rel)?,
            path: rel,
        });
    }
    for site_file in &data.site_files {
        let slug = site_file.get("slug").and_then(|v| v.as_str()).unwrap_or("");
        let path = site_file.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let rel = format!("sites/{}/{}", slug, path);
        files.push(BackupFileInput {
            mime: site_file
                .get("mime")
                .and_then(|v| v.as_str())
                .unwrap_or("application/octet-stream")
                .to_string(),
            bytes: read_required_file(&state.data_dir, &rel)?,
            path: rel,
        });
    }
    state
        .hub
        .assemble_backup("rust", VERSION, data, files)
        .map_err(hub_error_response)
}

pub async fn export_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ExportInput>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let payload = collect_payload(&state)?;
    let bytes = encrypt_payload(&payload, &input.passphrase)?;
    state.hub.audit_backup_export(&payload);
    let stamp: String = payload
        .created_at
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let filename = format!("muse-agent-hub-backup-{}.hubbackup", stamp);
    Ok((
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                "application/vnd.muse-agent-hub.backup+json".to_string(),
            ),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}\"", filename),
            ),
            (
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Content-Disposition".to_string(),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        bytes,
    )
        .into_response())
}

fn parse_mode(raw: &str) -> Result<BackupMode, Response> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "merge" | "gabung" => Ok(BackupMode::Merge),
        "replace" | "ganti" => Ok(BackupMode::Replace),
        _ => Err(bad("mode import harus 'merge' atau 'replace'")),
    }
}

async fn read_backup_upload(
    state: &AppState,
    multipart: Multipart,
) -> Result<(BackupPayload, BackupMode, BackupImportPlan), Response> {
    let upload = read_upload(multipart).await?;
    let passphrase = upload
        .fields
        .get("passphrase")
        .cloned()
        .ok_or_else(|| bad("field passphrase wajib diisi"))?;
    let mode = parse_mode(
        upload
            .fields
            .get("mode")
            .map(|s| s.as_str())
            .unwrap_or("merge"),
    )?;
    let payload = decrypt_payload(&upload.bytes, &passphrase)?;
    let current_data = state.hub.backup_data().map_err(hub_error_response)?;
    let current_site_files = scan_site_files(&state.data_dir, &current_data.sites)?;
    let plan = state
        .hub
        .plan_backup_import(
            &payload,
            mode,
            current_site_files,
            BackupTargetLimits {
                attachment_max_bytes: Some(25 * 1024 * 1024),
                site_total_max_bytes: Some(50 * 1024 * 1024),
            },
        )
        .map_err(hub_error_response)?;
    Ok((payload, mode, plan))
}

pub async fn preview_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    multipart: Multipart,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let (_, _, plan) = read_backup_upload(&state, multipart).await?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "preview": plan.preview }),
    ))
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), Response> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("gagal membuat folder {}: {}", parent.display(), e),
            )
        })?;
    }
    let tmp = path.with_extension(format!(
        "tmp-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&tmp, bytes).map_err(|e| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("gagal menulis {}: {}", path.display(), e),
        )
    })?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("gagal memasang {}: {}", path.display(), e),
        )
    })
}

fn apply_merge_files(
    state: &AppState,
    plan: &BackupImportPlan,
) -> Result<HashMap<PathBuf, Option<Vec<u8>>>, Response> {
    let mut previous: HashMap<PathBuf, Option<Vec<u8>>> = HashMap::new();
    for write in &plan.file_writes {
        let dest = state.data_dir.join(&write.path);
        if !previous.contains_key(&dest) {
            previous.insert(
                dest.clone(),
                if dest.is_file() {
                    Some(std::fs::read(&dest).map_err(|e| {
                        error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!("gagal membaca file lama {}: {}", dest.display(), e),
                        )
                    })?)
                } else {
                    None
                },
            );
        }
        if let Err(e) = write_file_atomic(&dest, &write.bytes) {
            rollback_merge_files(&previous);
            return Err(e);
        }
    }
    Ok(previous)
}

fn rollback_merge_files(previous: &HashMap<PathBuf, Option<Vec<u8>>>) {
    for (path, old) in previous {
        match old {
            Some(bytes) => {
                let _ = write_file_atomic(path, bytes);
            }
            None => {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

fn apply_replace_files(
    state: &AppState,
    payload: &BackupPayload,
    plan: &BackupImportPlan,
) -> Result<Value, Response> {
    let staging = state
        .data_dir
        .join(format!(".backup-import-{}", uuid::Uuid::new_v4().simple()));
    let staging_result = (|| -> Result<(), Response> {
        for dir in ["avatars", "attachments", "sites"] {
            std::fs::create_dir_all(staging.join(dir)).map_err(|e| {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("gagal membuat folder staging backup: {}", e),
                )
            })?;
        }
        for write in &plan.file_writes {
            write_file_atomic(&staging.join(&write.path), &write.bytes)?;
        }
        Ok(())
    })();
    if let Err(e) = staging_result {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }

    let summary = match state
        .hub
        .apply_backup_import(payload, BackupMode::Replace, plan)
    {
        Ok(summary) => summary,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(hub_error_response(e));
        }
    };

    // Database sudah terganti; tukar folder file dari staging yang sudah
    // lengkap. Folder lama dipertahankan sampai semua rename berhasil.
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let mut swapped: Vec<(PathBuf, PathBuf)> = Vec::new();
    for dir in ["avatars", "attachments", "sites"] {
        let current = state.data_dir.join(dir);
        let old = state.data_dir.join(format!(".backup-old-{}-{}", suffix, dir));
        if current.exists() {
            if let Err(e) = std::fs::rename(&current, &old) {
                return Err(error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!(
                        "database backup sudah terpasang tetapi folder {} gagal ditukar: {}. Folder lama/staging dipertahankan di {} dan {}",
                        dir,
                        e,
                        old.display(),
                        staging.display()
                    ),
                ));
            }
        }
        if let Err(e) = std::fs::rename(staging.join(dir), &current) {
            let _ = std::fs::rename(&old, &current);
            return Err(error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!(
                    "database backup sudah terpasang tetapi folder {} gagal dipasang: {}. Staging dipertahankan di {}",
                    dir,
                    e,
                    staging.display()
                ),
            ));
        }
        swapped.push((current, old));
    }
    for (_, old) in swapped {
        if old.exists() {
            let _ = std::fs::remove_dir_all(old);
        }
    }
    let _ = std::fs::remove_dir_all(&staging);
    Ok(summary)
}

pub async fn import_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    multipart: Multipart,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let (payload, mode, plan) = read_backup_upload(&state, multipart).await?;
    if !plan.errors.is_empty() {
        return Err(bad(format!(
            "backup tidak bisa diimpor ke rumah ini: {}",
            plan.errors.join("; ")
        )));
    }
    let summary = if mode == BackupMode::Replace {
        apply_replace_files(&state, &payload, &plan)?
    } else {
        let previous = apply_merge_files(&state, &plan)?;
        match state.hub.apply_backup_import(&payload, mode, &plan) {
            Ok(summary) => summary,
            Err(e) => {
                rollback_merge_files(&previous);
                return Err(hub_error_response(e));
            }
        }
    };
    state.emit("backup_imported", summary.clone());
    state.emit("agent_status", json!({ "backup_imported": true }));
    Ok(json_ok(StatusCode::OK, summary))
}
