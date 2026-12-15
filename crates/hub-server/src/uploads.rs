//! Upload & penyajian file v0.3.0: avatar agent, lampiran chat, dan situs
//! static. File disimpan di bawah <data_dir>/{avatars,attachments,sites}.
//! Lampiran tidak pernah dieksekusi (PHP/Node/dll hanya diunduh); situs
//! hanya disajikan sebagai file static.

use crate::{bearer_token, error_response, hub_error_response, json_ok, require_admin, AppState};
use axum::{
    extract::{Multipart, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use hub_core::*;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path as FsPath, PathBuf};

type ApiResult = Result<Response, Response>;

const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
const MAX_SITE_ZIP_BYTES: usize = 25 * 1024 * 1024;
const MAX_SITE_FILES: usize = 500;
const MAX_SITE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

const ATTACHMENT_EXTS: &[&str] = &[
    "zip", "mp4", "webm", "png", "jpg", "jpeg", "webp", "gif", "php", "js", "ts", "tsx", "html",
    "css", "json", "md", "txt", "pdf", "py", "rs", "java", "kt", "xml", "yml", "yaml", "toml",
    "sql", "sh",
];

fn bad(msg: impl Into<String>) -> Response {
    error_response(StatusCode::BAD_REQUEST, msg)
}
fn not_found(msg: impl Into<String>) -> Response {
    error_response(StatusCode::NOT_FOUND, msg)
}

pub fn mime_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "txt" | "md" | "php" | "ts" | "tsx" | "py" | "rs" | "java" | "kt" | "sql" | "sh"
        | "toml" | "yml" | "yaml" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn ext_of(filename: &str) -> String {
    FsPath::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Hanya basename, tanpa karakter kontrol; panjang dibatasi.
fn sanitize_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let cleaned: String = base.chars().filter(|c| !c.is_control()).take(180).collect();
    let cleaned = cleaned.trim().trim_start_matches('.').to_string();
    if cleaned.is_empty() {
        "lampiran".to_string()
    } else {
        cleaned
    }
}

fn random_stored_name(ext: &str) -> String {
    format!("{}.{}", uuid::Uuid::new_v4().simple(), ext)
}

/// Nama file polos (tanpa separator/traversal) untuk file tersimpan.
fn is_plain_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

pub(crate) struct Upload {
    pub(crate) filename: String,
    pub(crate) bytes: Vec<u8>,
    pub(crate) fields: HashMap<String, String>,
}

/// Baca multipart: satu field file bernama "file" + field teks lain.
pub(crate) async fn read_upload(mut multipart: Multipart) -> Result<Upload, Response> {
    let mut file: Option<(String, Vec<u8>)> = None;
    let mut fields = HashMap::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| bad(format!("multipart tidak valid: {}", e)))?
    {
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            let filename = field.file_name().unwrap_or("").to_string();
            let bytes = field
                .bytes()
                .await
                .map_err(|e| bad(format!("gagal membaca file upload (mungkin melebihi batas ukuran): {}", e)))?;
            file = Some((filename, bytes.to_vec()));
        } else {
            let text = field
                .text()
                .await
                .map_err(|e| bad(format!("gagal membaca field '{}': {}", name, e)))?;
            fields.insert(name, text);
        }
    }
    let (filename, bytes) = file.ok_or_else(|| bad("field file wajib diisi (multipart, nama field: file)"))?;
    if filename.trim().is_empty() {
        return Err(bad("nama file upload kosong"));
    }
    Ok(Upload { filename, bytes, fields })
}

// ---------- avatar ----------

fn avatar_kind(ext: &str, bytes: &[u8]) -> Option<&'static str> {
    // Ekstensi DAN magic bytes harus cocok.
    match ext {
        "png" if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) => {
            Some("png")
        }
        "jpg" | "jpeg" if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) => Some("jpg"),
        "gif" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => Some("gif"),
        "webp"
            if bytes.len() >= 12
                && &bytes[0..4] == b"RIFF"
                && &bytes[8..12] == b"WEBP" =>
        {
            Some("webp")
        }
        _ => None,
    }
}

pub async fn upload_avatar(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    multipart: Multipart,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let agent = state.hub.get_agent(&id).map_err(hub_error_response)?;
    let upload = read_upload(multipart).await?;
    if upload.bytes.len() > MAX_AVATAR_BYTES {
        return Err(bad(format!(
            "avatar terlalu besar: {} byte, maksimum 2 MB",
            upload.bytes.len()
        )));
    }
    let ext = ext_of(&upload.filename);
    let Some(stored_ext) = avatar_kind(&ext, &upload.bytes) else {
        return Err(bad(
            "avatar harus gambar png/jpg/webp/gif yang valid (ekstensi dan isi file diperiksa)",
        ));
    };
    let dir = state.data_dir.join("avatars");
    std::fs::create_dir_all(&dir)
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("gagal membuat folder avatar: {}", e)))?;
    let stored = random_stored_name(stored_ext);
    std::fs::write(dir.join(&stored), &upload.bytes)
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("gagal menyimpan avatar: {}", e)))?;
    let avatar_url = format!("/api/avatars/{}", stored);
    // Bersihkan file avatar lama bila itu upload sebelumnya.
    if let Some(old) = agent.avatar.strip_prefix("/api/avatars/") {
        if is_plain_filename(old) && old != stored {
            let _ = std::fs::remove_file(dir.join(old));
        }
    }
    match state.hub.set_agent_avatar_path(&agent.id, &avatar_url) {
        Ok(agent) => {
            state.emit("agent_status", json!({ "agent": agent }));
            Ok(json_ok(
                StatusCode::OK,
                json!({ "avatar_url": avatar_url, "agent": agent }),
            ))
        }
        Err(e) => {
            let _ = std::fs::remove_file(dir.join(&stored));
            Err(hub_error_response(e))
        }
    }
}

/// Avatar publik (tidak sensitif): GET /api/avatars/{filename}
pub async fn serve_avatar(
    State(state): State<AppState>,
    Path(filename): Path<String>,
) -> Response {
    if !is_plain_filename(&filename) {
        return not_found("avatar tidak ditemukan");
    }
    let ext = ext_of(&filename);
    if !["png", "jpg", "jpeg", "webp", "gif"].contains(&ext.as_str()) {
        return not_found("avatar tidak ditemukan");
    }
    match tokio::fs::read(state.data_dir.join("avatars").join(&filename)).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime_for_ext(&ext).to_string()),
                (header::CACHE_CONTROL, "public, max-age=86400".to_string()),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => not_found("avatar tidak ditemukan"),
    }
}

// ---------- lampiran chat ----------

fn attachment_kind(ext: &str) -> &'static str {
    match ext {
        "png" | "jpg" | "jpeg" | "webp" | "gif" => "image",
        "mp4" | "webm" => "video",
        _ => "file",
    }
}

pub async fn upload_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    multipart: Multipart,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let channel = state.hub.get_channel(&id).map_err(hub_error_response)?;
    let upload = read_upload(multipart).await?;
    let filename = sanitize_filename(&upload.filename);
    let ext = ext_of(&filename);
    if !ATTACHMENT_EXTS.contains(&ext.as_str()) {
        return Err(bad(format!(
            "ekstensi .{} tidak diizinkan untuk lampiran. Yang diizinkan: {}",
            if ext.is_empty() { "(tanpa ekstensi)" } else { &ext },
            ATTACHMENT_EXTS.join(", ")
        )));
    }
    if upload.bytes.is_empty() {
        return Err(bad("file lampiran kosong"));
    }
    if upload.bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(bad(format!(
            "lampiran terlalu besar: {} byte, maksimum 25 MB",
            upload.bytes.len()
        )));
    }
    let content = upload
        .fields
        .get("content")
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| format!("📎 {}", filename));
    let client_msg_id = upload
        .fields
        .get("client_msg_id")
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty());

    let dir = state.data_dir.join("attachments");
    std::fs::create_dir_all(&dir)
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("gagal membuat folder lampiran: {}", e)))?;
    let stored = random_stored_name(&ext);
    let stored_path = dir.join(&stored);
    std::fs::write(&stored_path, &upload.bytes)
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("gagal menyimpan lampiran: {}", e)))?;

    let cleanup = |p: &PathBuf| {
        let _ = std::fs::remove_file(p);
    };
    let message = match state.hub.post_message_admin(PostMessage {
        channel_ref: channel.id.clone(),
        content,
        reply_to_id: None,
        client_msg_id: client_msg_id.clone(),
        force_mention_agent_id: None,
    }) {
        Ok(m) => m,
        Err(e) => {
            cleanup(&stored_path);
            return Err(hub_error_response(e));
        }
    };
    // Kiriman ulang dengan client_msg_id sama: pesan lama dikembalikan;
    // jangan gandakan lampirannya.
    if client_msg_id.is_some()
        && message.attachments.iter().any(|a| a.filename == filename)
    {
        cleanup(&stored_path);
        return Ok(json_ok(StatusCode::CREATED, json!({ "message": message })));
    }
    if let Err(e) = state.hub.record_attachment(NewAttachment {
        message_id: message.id,
        channel_id: channel.id.clone(),
        filename: filename.clone(),
        stored_name: stored.clone(),
        size: upload.bytes.len() as i64,
        mime: mime_for_ext(&ext).to_string(),
        kind: attachment_kind(&ext).to_string(),
        sender_name: "Astr".to_string(),
    }) {
        cleanup(&stored_path);
        return Err(hub_error_response(e));
    }
    let message = state.hub.get_message(message.id).map_err(hub_error_response)?;
    state.emit("message_created", json!({ "message": message }));
    Ok(json_ok(StatusCode::CREATED, json!({ "message": message })))
}

#[derive(Deserialize, Default)]
pub struct TokenQuery {
    pub token: Option<String>,
}

/// Unduh lampiran: token admin ATAU token agent, lewat header
/// Authorization: Bearer atau query ?token= (untuk tag img/video).
pub async fn download_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Query(q): Query<TokenQuery>,
) -> ApiResult {
    let token = bearer_token(&headers).or_else(|| q.token.clone());
    let authorized = match &token {
        Some(t) if *t == state.admin_token => true,
        Some(t) => state.hub.authenticate_agent_token(t).is_ok(),
        None => false,
    };
    if !authorized {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "tidak terautentikasi: sertakan token admin/agent (header Authorization: Bearer atau ?token=)",
        ));
    }
    let record = state.hub.get_attachment_record(id).map_err(hub_error_response)?;
    if !is_plain_filename(&record.stored_name) {
        return Err(not_found("lampiran tidak ditemukan"));
    }
    let bytes = tokio::fs::read(state.data_dir.join("attachments").join(&record.stored_name))
        .await
        .map_err(|_| not_found("file lampiran tidak ada di disk"))?;
    let view = &record.view;
    // Gambar/video boleh inline (pratinjau); sisanya selalu attachment
    // agar html/php/js tidak pernah dirender/dieksekusi dari origin Hub.
    let disposition = if view.kind == "image" || view.kind == "video" {
        "inline"
    } else {
        "attachment"
    };
    let ascii_name: String = view
        .filename
        .chars()
        .map(|c| if c.is_ascii_graphic() && c != '"' { c } else { '_' })
        .collect();
    let encoded: String = view
        .filename
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'~') {
                (b as char).to_string()
            } else {
                format!("%{:02X}", b)
            }
        })
        .collect();
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, view.mime.clone()),
            (
                header::CONTENT_DISPOSITION,
                format!(
                    "{}; filename=\"{}\"; filename*=UTF-8''{}",
                    disposition, ascii_name, encoded
                ),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        bytes,
    )
        .into_response())
}

// ---------- situs static ----------

pub async fn list_sites(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_admin(&state, &headers)?;
    match state.hub.list_sites() {
        Ok(sites) => Ok(json_ok(StatusCode::OK, json!({ "sites": sites }))),
        Err(e) => Err(hub_error_response(e)),
    }
}

pub async fn delete_site(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(slug): Path<String>,
) -> ApiResult {
    require_admin(&state, &headers)?;
    if !is_valid_site_slug(&slug) {
        return Err(not_found(format!("situs '{}' tidak ditemukan", slug)));
    }
    state.hub.delete_site(&slug).map_err(hub_error_response)?;
    let dir = state.data_dir.join("sites").join(&slug);
    if dir.is_dir() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    Ok(json_ok(
        StatusCode::OK,
        json!({ "deleted": true, "slug": slug }),
    ))
}

fn is_valid_site_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 80
        && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
}

/// Ekstrak zip ke folder staging dengan guard zip-slip, symlink, jumlah
/// file, dan total ukuran hasil ekstrak.
fn extract_zip(bytes: &[u8], staging: &FsPath) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("file zip tidak valid: {}", e))?;
    let mut file_count = 0usize;
    let mut total: u64 = 0;
    let mut actual_total: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("entri zip tidak bisa dibaca: {}", e))?;
        let raw_name = entry.name().to_string();
        // Tolak path absolut dan traversal (zip-slip), termasuk pemisah \.
        let normalized = raw_name.replace('\\', "/");
        if normalized.starts_with('/')
            || normalized.split('/').any(|c| c == "..")
            || (normalized.len() > 1 && normalized.as_bytes()[1] == b':')
        {
            return Err(format!(
                "zip ditolak: entri '{}' mencoba keluar dari folder situs (zip-slip)",
                raw_name
            ));
        }
        let Some(rel) = entry.enclosed_name() else {
            return Err(format!(
                "zip ditolak: entri '{}' tidak aman (zip-slip)",
                raw_name
            ));
        };
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                return Err(format!(
                    "zip ditolak: entri '{}' adalah symlink",
                    raw_name
                ));
            }
        }
        if entry.is_dir() {
            continue;
        }
        file_count += 1;
        if file_count > MAX_SITE_FILES {
            return Err(format!(
                "zip ditolak: lebih dari {} file",
                MAX_SITE_FILES
            ));
        }
        total = total.saturating_add(entry.size());
        if total > MAX_SITE_TOTAL_BYTES {
            return Err("zip ditolak: total hasil ekstrak melebihi 50 MB".to_string());
        }
        let dest = staging.join(&rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("gagal membuat folder ekstrak: {}", e))?;
        }
        let mut out = std::fs::File::create(&dest)
            .map_err(|e| format!("gagal menulis file hasil ekstrak: {}", e))?;
        // Guard ukuran aktual (header zip bisa berbohong).
        let remaining = MAX_SITE_TOTAL_BYTES + 1;
        let copied = std::io::copy(&mut entry.by_ref().take(remaining), &mut out)
            .map_err(|e| format!("gagal mengekstrak '{}': {}", raw_name, e))?;
        actual_total = actual_total.saturating_add(copied);
        if actual_total > MAX_SITE_TOTAL_BYTES {
            return Err("zip ditolak: total hasil ekstrak melebihi 50 MB".to_string());
        }
        out.flush().ok();
    }
    Ok(())
}

/// Root situs: staging sendiri bila ada index.html, atau satu folder
/// pembungkus yang berisi index.html (isinya diangkat).
fn find_site_root(staging: &FsPath) -> Option<PathBuf> {
    if staging.join("index.html").is_file() {
        return Some(staging.to_path_buf());
    }
    let mut entries: Vec<PathBuf> = std::fs::read_dir(staging)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            name != "__MACOSX" && name != ".DS_Store"
        })
        .collect();
    if entries.len() == 1 {
        let only = entries.remove(0);
        if only.is_dir() && only.join("index.html").is_file() {
            return Some(only);
        }
    }
    None
}

fn count_files(dir: &FsPath) -> (i64, i64) {
    let mut count = 0i64;
    let mut total = 0i64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let (c, t) = count_files(&path);
                count += c;
                total += t;
            } else if let Ok(meta) = entry.metadata() {
                count += 1;
                total += meta.len() as i64;
            }
        }
    }
    (count, total)
}

pub async fn create_site(
    State(state): State<AppState>,
    headers: HeaderMap,
    multipart: Multipart,
) -> ApiResult {
    require_admin(&state, &headers)?;
    let upload = read_upload(multipart).await?;
    let filename = sanitize_filename(&upload.filename);
    let ext = ext_of(&filename);
    if ext != "zip" && ext != "html" && ext != "htm" {
        return Err(bad(
            "situs harus berupa file .zip (berisi index.html) atau satu file .html",
        ));
    }
    if upload.bytes.len() > MAX_SITE_ZIP_BYTES {
        return Err(bad(format!(
            "file situs terlalu besar: {} byte, maksimum 25 MB",
            upload.bytes.len()
        )));
    }
    let stem = FsPath::new(&filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("situs")
        .to_string();
    let name = upload
        .fields
        .get("name")
        .map(|n| n.trim().chars().take(100).collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| stem.clone());
    let desired_slug = upload
        .fields
        .get("slug")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| name.clone());
    let slug = state
        .hub
        .unique_site_slug(&desired_slug)
        .map_err(hub_error_response)?;

    let sites_dir = state.data_dir.join("sites");
    std::fs::create_dir_all(&sites_dir)
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("gagal membuat folder situs: {}", e)))?;
    let staging = sites_dir.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&staging)
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("gagal membuat folder staging: {}", e)))?;
    let cleanup_staging = |p: &PathBuf| {
        let _ = std::fs::remove_dir_all(p);
    };

    let root = if ext == "zip" {
        if let Err(msg) = extract_zip(&upload.bytes, &staging) {
            cleanup_staging(&staging);
            return Err(bad(msg));
        }
        match find_site_root(&staging) {
            Some(r) => r,
            None => {
                cleanup_staging(&staging);
                return Err(bad(
                    "zip tidak berisi index.html di root (atau di satu folder pembungkus); situs static wajib punya index.html",
                ));
            }
        }
    } else {
        if upload.bytes.is_empty() {
            cleanup_staging(&staging);
            return Err(bad("file html kosong"));
        }
        if let Err(e) = std::fs::write(staging.join("index.html"), &upload.bytes) {
            cleanup_staging(&staging);
            return Err(error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("gagal menyimpan html: {}", e),
            ));
        }
        staging.clone()
    };

    // Pindahkan isi root ke sites/<slug>/.
    let dest = sites_dir.join(&slug);
    let move_result = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(&dest)?;
        for entry in std::fs::read_dir(&root)? {
            let entry = entry?;
            std::fs::rename(entry.path(), dest.join(entry.file_name()))?;
        }
        Ok(())
    })();
    cleanup_staging(&staging);
    if let Err(e) = move_result {
        let _ = std::fs::remove_dir_all(&dest);
        return Err(error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("gagal memasang situs: {}", e),
        ));
    }
    let (file_count, total_size) = count_files(&dest);
    match state.hub.register_site(&slug, &name, file_count, total_size) {
        Ok(site) => Ok(json_ok(StatusCode::CREATED, json!({ "site": site }))),
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dest);
            Err(hub_error_response(e))
        }
    }
}

/// Sajikan file situs static secara publik: GET /sites/{slug}/{*path}
pub async fn serve_site_root(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Response {
    serve_site(&state, &slug, "").await
}

pub async fn serve_site_file(
    State(state): State<AppState>,
    Path((slug, path)): Path<(String, String)>,
) -> Response {
    serve_site(&state, &slug, &path).await
}

async fn serve_site(state: &AppState, slug: &str, rel_path: &str) -> Response {
    if !is_valid_site_slug(slug) || state.hub.get_site(slug).is_err() {
        return not_found(format!("situs '{}' tidak ditemukan", slug));
    }
    let site_dir = state.data_dir.join("sites").join(slug);
    let mut candidate = site_dir.clone();
    for component in rel_path.split('/') {
        if component.is_empty() || component == "." {
            continue;
        }
        if component == ".." || component.contains('\\') || component.contains('\0') {
            return not_found("file tidak ditemukan di situs ini");
        }
        candidate.push(component);
    }
    if candidate.is_dir() {
        candidate.push("index.html");
    }
    // Guard traversal final: target kanonik harus di dalam folder situs.
    let (Ok(canonical), Ok(base)) = (candidate.canonicalize(), site_dir.canonicalize()) else {
        return not_found("file tidak ditemukan di situs ini");
    };
    if !canonical.starts_with(&base) || !canonical.is_file() {
        return not_found("file tidak ditemukan di situs ini");
    }
    // Tolak komponen symlink yang lolos dari folder situs (sudah tercakup
    // canonicalize, ini hanya penegasan untuk komponen Normal).
    if canonical
        .strip_prefix(&base)
        .map(|r| r.components().any(|c| !matches!(c, Component::Normal(_))))
        .unwrap_or(true)
    {
        return not_found("file tidak ditemukan di situs ini");
    }
    match tokio::fs::read(&canonical).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    mime_for_ext(&ext_of(&canonical.to_string_lossy())).to_string(),
                ),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => not_found("file tidak ditemukan di situs ini"),
    }
}
