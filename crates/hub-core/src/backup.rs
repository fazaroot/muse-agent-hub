//! Backup logis Muse Agent Hub v0.5.0.
//!
//! Payload ini adalah isi plaintext yang kemudian dienkripsi backend
//! (AES-256-GCM + PBKDF2) menjadi file `.hubbackup`. Format logis yang sama
//! dipakai backend Rust dan Cloudflare Worker/D1 agar backup bisa dipindah
//! antar rumah server. Token agent hanya berupa hash SHA-256 di payload;
//! admin token, PIN dashboard, dan secret server tidak pernah ikut.

use crate::error::{HubError, HubResult};
use crate::service::{audit, now_str, Hub};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const BACKUP_FORMAT: &str = "muse-agent-hub-backup";
pub const BACKUP_VERSION: u32 = 1;
const MAX_ROWS_PER_TABLE: usize = 100_000;
const MAX_FILES: usize = 5_000;
const MAX_FILE_BYTES: usize = 50 * 1024 * 1024;
const MAX_TOTAL_FILE_BYTES: usize = 96 * 1024 * 1024;
const ATTACHMENT_EXTS: &[&str] = &[
    "zip", "mp4", "webm", "png", "jpg", "jpeg", "webp", "gif", "php", "js", "ts", "tsx",
    "html", "css", "json", "md", "txt", "pdf", "py", "rs", "java", "kt", "xml", "yml",
    "yaml", "toml", "sql", "sh",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackupMode {
    Merge,
    Replace,
}

impl BackupMode {
    pub fn as_str(self) -> &'static str {
        match self {
            BackupMode::Merge => "merge",
            BackupMode::Replace => "replace",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BackupData {
    #[serde(default)]
    pub users: Vec<Value>,
    #[serde(default)]
    pub agents: Vec<Value>,
    #[serde(default)]
    pub agent_tokens: Vec<Value>,
    #[serde(default)]
    pub channels: Vec<Value>,
    #[serde(default)]
    pub channel_members: Vec<Value>,
    #[serde(default)]
    pub message_threads: Vec<Value>,
    #[serde(default)]
    pub messages: Vec<Value>,
    #[serde(default)]
    pub message_reads: Vec<Value>,
    #[serde(default)]
    pub tasks: Vec<Value>,
    #[serde(default)]
    pub task_assignments: Vec<Value>,
    #[serde(default)]
    pub task_results: Vec<Value>,
    #[serde(default)]
    pub audit_logs: Vec<Value>,
    #[serde(default)]
    pub app_settings: Vec<Value>,
    #[serde(default)]
    pub attachments: Vec<Value>,
    #[serde(default)]
    pub sites: Vec<Value>,
    #[serde(default)]
    pub site_files: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupFile {
    pub path: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub data_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupPayload {
    pub format: String,
    pub version: u32,
    pub created_at: String,
    pub source_backend: String,
    pub source_version: String,
    pub data: BackupData,
    #[serde(default)]
    pub files: Vec<BackupFile>,
}

#[derive(Debug, Clone)]
pub struct BackupFileInput {
    pub path: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct PlannedFileWrite {
    pub path: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
pub struct BackupTargetLimits {
    pub attachment_max_bytes: Option<i64>,
    pub site_total_max_bytes: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct BackupImportPlan {
    pub preview: Value,
    pub file_writes: Vec<PlannedFileWrite>,
    pub errors: Vec<String>,
    agent_map: HashMap<String, String>,
    channel_map: HashMap<String, String>,
    task_map: HashMap<String, String>,
    avatar_by_agent: HashMap<String, String>,
    attachment_stored_name: HashMap<i64, String>,
    existing_message_map: HashMap<i64, i64>,
    existing_attachment_ids: HashSet<i64>,
    token_insert_ids: HashSet<String>,
    site_counts: HashMap<String, (i64, i64)>,
}

fn bad(msg: impl Into<String>) -> HubError {
    HubError::validation(msg)
}

fn obj(v: &Value) -> HubResult<&Map<String, Value>> {
    v.as_object()
        .ok_or_else(|| bad("baris backup harus berupa objek JSON"))
}

fn get<'a>(row: &'a Value, key: &str) -> Option<&'a Value> {
    row.as_object().and_then(|o| o.get(key))
}

fn req_str(row: &Value, key: &str) -> HubResult<String> {
    match get(row, key) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(bad(format!("field backup '{}' wajib string", key))),
    }
}

fn opt_str(row: &Value, key: &str) -> HubResult<Option<String>> {
    match get(row, key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(bad(format!("field backup '{}' harus string atau null", key))),
    }
}

fn req_i64(row: &Value, key: &str) -> HubResult<i64> {
    match get(row, key) {
        Some(Value::Number(n)) => n
            .as_i64()
            .ok_or_else(|| bad(format!("field backup '{}' harus bilangan bulat", key))),
        Some(Value::Bool(b)) => Ok(if *b { 1 } else { 0 }),
        _ => Err(bad(format!("field backup '{}' wajib angka", key))),
    }
}

fn opt_i64(row: &Value, key: &str) -> HubResult<Option<i64>> {
    match get(row, key) {
        None | Some(Value::Null) => Ok(None),
        _ => req_i64(row, key).map(Some),
    }
}

fn set_field(row: &mut Value, key: &str, value: Value) {
    if let Some(o) = row.as_object_mut() {
        o.insert(key.to_string(), value);
    }
}

fn sha256_bytes(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn is_plain_filename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 180
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn is_valid_site_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 80
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
}

fn ext_of(name: &str) -> String {
    name.rsplit('.')
        .next()
        .filter(|_| name.contains('.'))
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn validate_backup_path(path: &str) -> HubResult<()> {
    if path.is_empty()
        || path.len() > 512
        || path.starts_with('/')
        || path.contains('\\')
        || path.contains('\0')
        || path.split('/').any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err(bad(format!("path file backup tidak aman: '{}'", path)));
    }
    let parts: Vec<&str> = path.split('/').collect();
    match parts.first().copied() {
        Some("avatars") | Some("attachments") => {
            if parts.len() != 2 || !is_plain_filename(parts[1]) {
                return Err(bad(format!("path file backup tidak valid: '{}'", path)));
            }
        }
        Some("sites") => {
            if parts.len() < 3 || !is_valid_site_slug(parts[1]) {
                return Err(bad(format!("path situs backup tidak valid: '{}'", path)));
            }
            for part in &parts[2..] {
                if part.len() > 180
                    || part.chars().any(|c| c.is_control())
                    || part.starts_with('.')
                {
                    return Err(bad(format!(
                        "nama file situs backup tidak aman: '{}'",
                        path
                    )));
                }
            }
        }
        _ => return Err(bad(format!("folder file backup tidak dikenal: '{}'", path))),
    }
    Ok(())
}

fn avatar_magic_ok(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "png" => bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        "jpg" | "jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

fn table_rows(conn: &Connection, table: &str, cols: &[&str], order: &str) -> HubResult<Vec<Value>> {
    let sql = format!("SELECT {} FROM {} ORDER BY {}", cols.join(","), table, order);
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |r| {
        let mut map = Map::new();
        for (i, col) in cols.iter().enumerate() {
            let value = match r.get_ref(i)? {
                rusqlite::types::ValueRef::Null => Value::Null,
                rusqlite::types::ValueRef::Integer(n) => json!(n),
                rusqlite::types::ValueRef::Real(n) => json!(n),
                rusqlite::types::ValueRef::Text(bytes) => {
                    Value::String(String::from_utf8_lossy(bytes).into_owned())
                }
                rusqlite::types::ValueRef::Blob(bytes) => Value::String(B64.encode(bytes)),
            };
            map.insert((*col).to_string(), value);
        }
        Ok(Value::Object(map))
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn demo_agent_ids(data: &BackupData) -> HashSet<String> {
    data.agents
        .iter()
        .filter(|a| {
            req_str(a, "name")
                .map(|n| n.eq_ignore_ascii_case("Demo"))
                .unwrap_or(false)
                && req_str(a, "provider").map(|p| p == "demo").unwrap_or(false)
        })
        .filter_map(|a| req_str(a, "id").ok())
        .collect()
}

fn strip_demo(data: &mut BackupData) {
    let demo = demo_agent_ids(data);
    if demo.is_empty() {
        return;
    }
    data.agents
        .retain(|a| req_str(a, "id").map(|id| !demo.contains(&id)).unwrap_or(true));
    data.agent_tokens.retain(|t| {
        req_str(t, "agent_id")
            .map(|id| !demo.contains(&id))
            .unwrap_or(true)
    });
    data.channel_members.retain(|m| {
        req_str(m, "agent_id")
            .map(|id| !demo.contains(&id))
            .unwrap_or(true)
    });
    data.task_assignments.retain(|m| {
        req_str(m, "agent_id")
            .map(|id| !demo.contains(&id))
            .unwrap_or(true)
    });
    for m in &mut data.messages {
        if opt_str(m, "sender_agent_id")
            .ok()
            .flatten()
            .map(|id| demo.contains(&id))
            .unwrap_or(false)
        {
            set_field(m, "sender_agent_id", Value::Null);
            set_field(m, "sender_type", json!("user"));
        }
    }
    for r in &mut data.task_results {
        if opt_str(r, "agent_id")
            .ok()
            .flatten()
            .map(|id| demo.contains(&id))
            .unwrap_or(false)
        {
            set_field(r, "agent_id", Value::Null);
        }
    }
    for r in &mut data.message_reads {
        if req_str(r, "agent_id")
            .map(|id| demo.contains(&id))
            .unwrap_or(false)
        {
            set_field(r, "agent_id", json!(""));
        }
    }
    data.audit_logs.retain(|l| {
        let actor = req_str(l, "actor_id").unwrap_or_default();
        let entity = req_str(l, "entity_id").unwrap_or_default();
        !demo.contains(&actor) && !demo.contains(&entity)
    });
}

impl Hub {
    /// Data tabel untuk export. `site_files` diisi backend pemanggil karena
    /// Rust menyimpannya sebagai file disk dan Worker sebagai metadata D1/R2.
    pub fn backup_data(&self) -> HubResult<BackupData> {
        let conn = self.conn.lock().unwrap();
        let mut data = BackupData {
            users: table_rows(&conn, "users", &["id", "name", "role", "created_at"], "id")?,
            agents: table_rows(
                &conn,
                "agents",
                &[
                    "id", "name", "provider", "description", "avatar", "auto_reply", "enabled",
                    "browser_session_status", "last_seen_at", "created_at", "updated_at",
                ],
                "created_at,id",
            )?,
            agent_tokens: table_rows(
                &conn,
                "agent_tokens",
                &["id", "agent_id", "token_hash", "token_prefix", "created_at", "revoked_at"],
                "created_at,id",
            )?,
            channels: table_rows(
                &conn,
                "channels",
                &[
                    "id", "name", "slug", "description", "is_private", "created_by",
                    "created_at", "updated_at",
                ],
                "created_at,id",
            )?,
            channel_members: table_rows(
                &conn,
                "channel_members",
                &["channel_id", "agent_id", "joined_at"],
                "channel_id,agent_id",
            )?,
            message_threads: table_rows(
                &conn,
                "message_threads",
                &["id", "channel_id", "root_message_id", "created_at", "updated_at"],
                "id",
            )?,
            messages: table_rows(
                &conn,
                "messages",
                &[
                    "id", "channel_id", "sender_type", "sender_agent_id", "sender_name",
                    "content", "reply_to_id", "thread_id", "depth", "mentions_json",
                    "mention_ids_json", "client_msg_id", "created_at",
                ],
                "id",
            )?,
            message_reads: table_rows(
                &conn,
                "message_reads",
                &["message_id", "agent_id", "user_id", "read_at"],
                "message_id,agent_id,user_id",
            )?,
            tasks: table_rows(
                &conn,
                "tasks",
                &[
                    "id", "title", "description", "status", "priority", "created_by",
                    "expires_at", "created_at", "updated_at",
                ],
                "created_at,id",
            )?,
            task_assignments: table_rows(
                &conn,
                "task_assignments",
                &["task_id", "agent_id", "assigned_at"],
                "task_id,agent_id",
            )?,
            task_results: table_rows(
                &conn,
                "task_results",
                &["id", "task_id", "agent_id", "sender_name", "content", "created_at"],
                "created_at,id",
            )?,
            audit_logs: table_rows(
                &conn,
                "audit_logs",
                &[
                    "id", "actor_type", "actor_id", "action", "entity_type", "entity_id",
                    "details", "created_at",
                ],
                "id",
            )?,
            app_settings: table_rows(&conn, "app_settings", &["key", "value"], "key")?,
            attachments: table_rows(
                &conn,
                "attachments",
                &[
                    "id", "message_id", "channel_id", "filename", "stored_name", "size", "mime",
                    "kind", "sender_name", "created_at",
                ],
                "id",
            )?,
            sites: table_rows(
                &conn,
                "sites",
                &["slug", "name", "created_at", "file_count", "total_size"],
                "slug",
            )?,
            site_files: Vec::new(),
        };
        data.app_settings.retain(|s| {
            matches!(
                req_str(s, "key").unwrap_or_default().as_str(),
                "max_depth" | "rate_limit_per_min" | "task_expiry_hours"
            )
        });
        strip_demo(&mut data);
        Ok(data)
    }

    pub fn assemble_backup(
        &self,
        source_backend: &str,
        source_version: &str,
        mut data: BackupData,
        files: Vec<BackupFileInput>,
    ) -> HubResult<BackupPayload> {
        strip_demo(&mut data);
        let mut backup_files = Vec::with_capacity(files.len());
        for f in files {
            validate_backup_path(&f.path)?;
            backup_files.push(BackupFile {
                size: f.bytes.len() as i64,
                sha256: sha256_bytes(&f.bytes),
                data_b64: B64.encode(&f.bytes),
                path: f.path,
                mime: f.mime,
            });
        }
        backup_files.sort_by(|a, b| a.path.cmp(&b.path));
        let payload = BackupPayload {
            format: BACKUP_FORMAT.to_string(),
            version: BACKUP_VERSION,
            created_at: now_str(),
            source_backend: source_backend.to_string(),
            source_version: source_version.to_string(),
            data,
            files: backup_files,
        };
        validate_backup_payload(&payload)?;
        Ok(payload)
    }
}

fn check_unique<'a, I>(values: I, label: &str) -> HubResult<HashSet<String>>
where
    I: IntoIterator<Item = HubResult<String>>,
{
    let mut seen = HashSet::new();
    for value in values {
        let value = value?;
        if value.is_empty() {
            return Err(bad(format!("{} backup tidak boleh kosong", label)));
        }
        if !seen.insert(value.clone()) {
            return Err(bad(format!("{} backup duplikat: {}", label, value)));
        }
    }
    Ok(seen)
}

pub fn validate_backup_payload(payload: &BackupPayload) -> HubResult<()> {
    if payload.format != BACKUP_FORMAT {
        return Err(bad("file ini bukan backup Muse Agent Hub"));
    }
    if payload.version != BACKUP_VERSION {
        return Err(bad(format!(
            "versi format backup {} belum didukung aplikasi ini (didukung: {})",
            payload.version, BACKUP_VERSION
        )));
    }
    if payload.created_at.trim().is_empty()
        || payload.source_backend.trim().is_empty()
        || payload.source_version.trim().is_empty()
    {
        return Err(bad("metadata backup tidak lengkap"));
    }
    let d = &payload.data;
    let tables: [(&str, usize); 16] = [
        ("users", d.users.len()),
        ("agents", d.agents.len()),
        ("agent_tokens", d.agent_tokens.len()),
        ("channels", d.channels.len()),
        ("channel_members", d.channel_members.len()),
        ("message_threads", d.message_threads.len()),
        ("messages", d.messages.len()),
        ("message_reads", d.message_reads.len()),
        ("tasks", d.tasks.len()),
        ("task_assignments", d.task_assignments.len()),
        ("task_results", d.task_results.len()),
        ("audit_logs", d.audit_logs.len()),
        ("app_settings", d.app_settings.len()),
        ("attachments", d.attachments.len()),
        ("sites", d.sites.len()),
        ("site_files", d.site_files.len()),
    ];
    for (name, len) in tables {
        if len > MAX_ROWS_PER_TABLE {
            return Err(bad(format!(
                "backup ditolak: tabel {} berisi {} baris, maksimum {}",
                name, len, MAX_ROWS_PER_TABLE
            )));
        }
    }
    if payload.files.len() > MAX_FILES {
        return Err(bad(format!(
            "backup ditolak: {} file, maksimum {}",
            payload.files.len(),
            MAX_FILES
        )));
    }

    let user_ids = check_unique(d.users.iter().map(|r| req_str(r, "id")), "id user")?;
    if !user_ids.contains("admin") {
        return Err(bad("backup tidak berisi user admin"));
    }
    for u in &d.users {
        let _ = obj(u)?;
        req_str(u, "name")?;
        req_str(u, "role")?;
        req_str(u, "created_at")?;
    }

    let agent_ids = check_unique(d.agents.iter().map(|r| req_str(r, "id")), "id agent")?;
    let mut agent_names = HashSet::new();
    for a in &d.agents {
        let name = req_str(a, "name")?;
        crate::service::validate_agent_name(&name)?;
        if name.eq_ignore_ascii_case("Demo") && req_str(a, "provider")? == "demo" {
            return Err(bad(
                "backup berisi agent Demo; agent demo tidak boleh dipindahkan ke rumah produksi",
            ));
        }
        if !agent_names.insert(name.to_ascii_lowercase()) {
            return Err(bad(format!("nama agent backup duplikat: {}", name)));
        }
        for key in [
            "provider",
            "description",
            "avatar",
            "browser_session_status",
            "created_at",
            "updated_at",
        ] {
            req_str(a, key)?;
        }
        req_i64(a, "auto_reply")?;
        req_i64(a, "enabled")?;
        opt_str(a, "last_seen_at")?;
        let avatar = req_str(a, "avatar")?;
        if avatar.starts_with("/api/avatars/") {
            let filename = avatar.trim_start_matches("/api/avatars/");
            if !is_plain_filename(filename) {
                return Err(bad("path avatar agent di backup tidak aman"));
            }
        } else if avatar.starts_with("https://") {
            crate::service::validate_avatar_url(&avatar)?;
        }
    }

    let token_ids = check_unique(
        d.agent_tokens.iter().map(|r| req_str(r, "id")),
        "id token agent",
    )?;
    let _ = token_ids;
    let mut token_hashes = HashSet::new();
    for t in &d.agent_tokens {
        let agent_id = req_str(t, "agent_id")?;
        if !agent_ids.contains(&agent_id) {
            return Err(bad("token agent di backup menunjuk agent yang tidak ada"));
        }
        let hash = req_str(t, "token_hash")?;
        if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(bad("hash token agent di backup tidak valid"));
        }
        if !token_hashes.insert(hash.to_ascii_lowercase()) {
            return Err(bad("hash token agent backup duplikat"));
        }
        let prefix = req_str(t, "token_prefix")?;
        if prefix.is_empty() || prefix.len() > 32 {
            return Err(bad("prefix token agent di backup tidak valid"));
        }
        req_str(t, "created_at")?;
        opt_str(t, "revoked_at")?;
    }

    let channel_ids = check_unique(d.channels.iter().map(|r| req_str(r, "id")), "id channel")?;
    let mut channel_slugs = HashSet::new();
    for c in &d.channels {
        req_str(c, "name")?;
        let slug = req_str(c, "slug")?;
        if slug.is_empty()
            || slug.len() > 80
            || !slug
                .chars()
                .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        {
            return Err(bad(format!("slug channel backup tidak valid: {}", slug)));
        }
        if !channel_slugs.insert(slug.to_ascii_lowercase()) {
            return Err(bad(format!("slug channel backup duplikat: {}", slug)));
        }
        req_str(c, "description")?;
        req_i64(c, "is_private")?;
        req_str(c, "created_by")?;
        req_str(c, "created_at")?;
        req_str(c, "updated_at")?;
    }
    let mut members = HashSet::new();
    for m in &d.channel_members {
        let channel_id = req_str(m, "channel_id")?;
        let agent_id = req_str(m, "agent_id")?;
        if !channel_ids.contains(&channel_id) || !agent_ids.contains(&agent_id) {
            return Err(bad("member channel di backup menunjuk data yang tidak ada"));
        }
        req_str(m, "joined_at")?;
        if !members.insert(format!("{}\0{}", channel_id, agent_id)) {
            return Err(bad("member channel backup duplikat"));
        }
    }

    let mut message_ids = HashSet::new();
    for m in &d.messages {
        let id = req_i64(m, "id")?;
        if id <= 0 || !message_ids.insert(id) {
            return Err(bad("id pesan backup duplikat atau tidak valid"));
        }
        let channel_id = req_str(m, "channel_id")?;
        if !channel_ids.contains(&channel_id) {
            return Err(bad("pesan di backup menunjuk channel yang tidak ada"));
        }
        let sender_type = req_str(m, "sender_type")?;
        if sender_type != "agent" && sender_type != "user" {
            return Err(bad("sender_type pesan backup tidak valid"));
        }
        if let Some(agent_id) = opt_str(m, "sender_agent_id")? {
            if !agent_ids.contains(&agent_id) {
                return Err(bad("pesan di backup menunjuk agent yang tidak ada"));
            }
        }
        req_str(m, "sender_name")?;
        req_str(m, "content")?;
        opt_i64(m, "reply_to_id")?;
        req_i64(m, "thread_id")?;
        req_i64(m, "depth")?;
        for key in ["mentions_json", "mention_ids_json"] {
            let raw = req_str(m, key)?;
            serde_json::from_str::<Value>(&raw)
                .map_err(|_| bad(format!("{} pesan backup bukan JSON valid", key)))?;
        }
        opt_str(m, "client_msg_id")?;
        req_str(m, "created_at")?;
    }
    for m in &d.messages {
        if let Some(reply) = opt_i64(m, "reply_to_id")? {
            if !message_ids.contains(&reply) {
                return Err(bad("reply pesan di backup menunjuk pesan yang tidak ada"));
            }
        }
    }
    let mut thread_ids = HashSet::new();
    for t in &d.message_threads {
        let id = req_i64(t, "id")?;
        if id <= 0 || !thread_ids.insert(id) {
            return Err(bad("id thread backup duplikat atau tidak valid"));
        }
        if !channel_ids.contains(&req_str(t, "channel_id")?) {
            return Err(bad("thread di backup menunjuk channel yang tidak ada"));
        }
        if !message_ids.contains(&req_i64(t, "root_message_id")?) {
            return Err(bad("thread di backup menunjuk pesan root yang tidak ada"));
        }
        req_str(t, "created_at")?;
        req_str(t, "updated_at")?;
    }
    for r in &d.message_reads {
        if !message_ids.contains(&req_i64(r, "message_id")?) {
            return Err(bad("status baca di backup menunjuk pesan yang tidak ada"));
        }
        let agent_id = req_str(r, "agent_id")?;
        if !agent_id.is_empty() && !agent_ids.contains(&agent_id) {
            return Err(bad("status baca di backup menunjuk agent yang tidak ada"));
        }
        req_str(r, "user_id")?;
        req_str(r, "read_at")?;
    }

    let task_ids = check_unique(d.tasks.iter().map(|r| req_str(r, "id")), "id task")?;
    for t in &d.tasks {
        req_str(t, "title")?;
        req_str(t, "description")?;
        let status = req_str(t, "status")?;
        if !matches!(
            status.as_str(),
            "pending" | "in_progress" | "completed" | "failed" | "expired" | "cancelled"
        ) {
            return Err(bad("status task backup tidak valid"));
        }
        let priority = req_str(t, "priority")?;
        if !matches!(priority.as_str(), "low" | "normal" | "high" | "urgent") {
            return Err(bad("prioritas task backup tidak valid"));
        }
        req_str(t, "created_by")?;
        opt_str(t, "expires_at")?;
        req_str(t, "created_at")?;
        req_str(t, "updated_at")?;
    }
    for a in &d.task_assignments {
        if !task_ids.contains(&req_str(a, "task_id")?)
            || !agent_ids.contains(&req_str(a, "agent_id")?)
        {
            return Err(bad("assignment task di backup menunjuk data yang tidak ada"));
        }
        req_str(a, "assigned_at")?;
    }
    check_unique(d.task_results.iter().map(|r| req_str(r, "id")), "id hasil task")?;
    for r in &d.task_results {
        if !task_ids.contains(&req_str(r, "task_id")?) {
            return Err(bad("hasil task di backup menunjuk task yang tidak ada"));
        }
        if let Some(agent_id) = opt_str(r, "agent_id")? {
            if !agent_ids.contains(&agent_id) {
                return Err(bad("hasil task di backup menunjuk agent yang tidak ada"));
            }
        }
        req_str(r, "sender_name")?;
        req_str(r, "content")?;
        req_str(r, "created_at")?;
    }

    let mut audit_ids = HashSet::new();
    for l in &d.audit_logs {
        let id = req_i64(l, "id")?;
        if id <= 0 || !audit_ids.insert(id) {
            return Err(bad("id audit log backup duplikat atau tidak valid"));
        }
        for key in [
            "actor_type",
            "actor_id",
            "action",
            "entity_type",
            "entity_id",
            "details",
            "created_at",
        ] {
            req_str(l, key)?;
        }
    }
    for s in &d.app_settings {
        let key = req_str(s, "key")?;
        if !matches!(
            key.as_str(),
            "max_depth" | "rate_limit_per_min" | "task_expiry_hours"
        ) {
            return Err(bad(format!(
                "pengaturan '{}' tidak boleh ikut backup",
                key
            )));
        }
        req_str(s, "value")?
            .parse::<i64>()
            .map_err(|_| bad("nilai pengaturan backup harus angka"))?;
    }

    let mut attachment_ids = HashSet::new();
    for a in &d.attachments {
        let id = req_i64(a, "id")?;
        if id <= 0 || !attachment_ids.insert(id) {
            return Err(bad("id lampiran backup duplikat atau tidak valid"));
        }
        if !message_ids.contains(&req_i64(a, "message_id")?) {
            return Err(bad("lampiran di backup menunjuk pesan yang tidak ada"));
        }
        if !channel_ids.contains(&req_str(a, "channel_id")?) {
            return Err(bad("lampiran di backup menunjuk channel yang tidak ada"));
        }
        let filename = req_str(a, "filename")?;
        if filename.is_empty() || filename.len() > 180 || filename.chars().any(|c| c.is_control()) {
            return Err(bad("nama lampiran backup tidak valid"));
        }
        if !ATTACHMENT_EXTS.contains(&ext_of(&filename).as_str()) {
            return Err(bad(format!(
                "ekstensi lampiran backup tidak diizinkan: {}",
                filename
            )));
        }
        let stored = req_str(a, "stored_name")?;
        if !is_plain_filename(&stored) {
            return Err(bad("stored_name lampiran backup tidak aman"));
        }
        let size = req_i64(a, "size")?;
        if size <= 0 || size > 25 * 1024 * 1024 {
            return Err(bad("ukuran lampiran backup di luar batas 25 MB"));
        }
        req_str(a, "mime")?;
        let kind = req_str(a, "kind")?;
        if !matches!(kind.as_str(), "image" | "video" | "file") {
            return Err(bad("jenis lampiran backup tidak valid"));
        }
        req_str(a, "sender_name")?;
        req_str(a, "created_at")?;
    }

    let site_slugs = check_unique(d.sites.iter().map(|r| req_str(r, "slug")), "slug situs")?;
    for s in &d.sites {
        let slug = req_str(s, "slug")?;
        if !is_valid_site_slug(&slug) {
            return Err(bad(format!("slug situs backup tidak valid: {}", slug)));
        }
        req_str(s, "name")?;
        req_str(s, "created_at")?;
        req_i64(s, "file_count")?;
        req_i64(s, "total_size")?;
    }
    let mut site_file_keys = HashSet::new();
    let mut site_totals: HashMap<String, (i64, i64)> = HashMap::new();
    for f in &d.site_files {
        let slug = req_str(f, "slug")?;
        let path = req_str(f, "path")?;
        if !site_slugs.contains(&slug) {
            return Err(bad("file situs di backup menunjuk situs yang tidak ada"));
        }
        validate_backup_path(&format!("sites/{}/{}", slug, path))?;
        if !site_file_keys.insert(format!("{}\0{}", slug, path)) {
            return Err(bad("file situs backup duplikat"));
        }
        req_str(f, "mime")?;
        let size = req_i64(f, "size")?;
        if size < 0 || size > 50 * 1024 * 1024 {
            return Err(bad("ukuran file situs backup tidak valid"));
        }
        let entry = site_totals.entry(slug).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += size;
        if entry.0 > 500 || entry.1 > 50 * 1024 * 1024 {
            return Err(bad("situs backup melebihi batas 500 file / 50 MB"));
        }
    }
    for slug in &site_slugs {
        if !site_file_keys.contains(&format!("{}\0index.html", slug)) {
            return Err(bad(format!(
                "situs backup '{}' tidak berisi index.html",
                slug
            )));
        }
    }

    let mut file_paths = HashSet::new();
    let mut total_file_bytes: usize = 0;
    for f in &payload.files {
        validate_backup_path(&f.path)?;
        if !file_paths.insert(f.path.clone()) {
            return Err(bad(format!("file backup duplikat: {}", f.path)));
        }
        if f.mime.is_empty() || f.mime.len() > 160 || f.mime.chars().any(|c| c.is_control()) {
            return Err(bad("mime file backup tidak valid"));
        }
        let bytes = B64
            .decode(&f.data_b64)
            .map_err(|_| bad(format!("isi file backup '{}' bukan base64 valid", f.path)))?;
        if bytes.len() > MAX_FILE_BYTES {
            return Err(bad(format!("file backup '{}' terlalu besar", f.path)));
        }
        total_file_bytes = total_file_bytes.saturating_add(bytes.len());
        if total_file_bytes > MAX_TOTAL_FILE_BYTES {
            return Err(bad("total file backup melebihi batas 96 MB"));
        }
        if f.size != bytes.len() as i64 {
            return Err(bad(format!(
                "ukuran file backup '{}' tidak cocok dengan isinya",
                f.path
            )));
        }
        if f.sha256.to_ascii_lowercase() != sha256_bytes(&bytes) {
            return Err(bad(format!(
                "checksum file backup '{}' tidak cocok",
                f.path
            )));
        }
        if f.path.starts_with("avatars/") {
            let ext = ext_of(&f.path);
            if bytes.len() > 2 * 1024 * 1024 || !avatar_magic_ok(&ext, &bytes) {
                return Err(bad(format!("avatar backup '{}' tidak valid", f.path)));
            }
        }
    }

    for a in &d.agents {
        let avatar = req_str(a, "avatar")?;
        if let Some(filename) = avatar.strip_prefix("/api/avatars/") {
            if !file_paths.contains(&format!("avatars/{}", filename)) {
                return Err(bad("file avatar agent tidak ada di dalam backup"));
            }
        }
    }
    for a in &d.attachments {
        let path = format!("attachments/{}", req_str(a, "stored_name")?);
        let file = payload
            .files
            .iter()
            .find(|f| f.path == path)
            .ok_or_else(|| bad("file lampiran tidak ada di dalam backup"))?;
        if file.size != req_i64(a, "size")? {
            return Err(bad("ukuran metadata lampiran tidak cocok dengan file backup"));
        }
    }
    for f in &d.site_files {
        let path = format!("sites/{}/{}", req_str(f, "slug")?, req_str(f, "path")?);
        let file = payload
            .files
            .iter()
            .find(|x| x.path == path)
            .ok_or_else(|| bad("file situs tidak ada di dalam backup"))?;
        if file.size != req_i64(f, "size")? {
            return Err(bad("ukuran metadata situs tidak cocok dengan file backup"));
        }
    }
    for f in &payload.files {
        let referenced = if let Some(rest) = f.path.strip_prefix("attachments/") {
            d.attachments
                .iter()
                .any(|a| req_str(a, "stored_name").map(|s| s == rest).unwrap_or(false))
        } else if let Some(rest) = f.path.strip_prefix("avatars/") {
            d.agents.iter().any(|a| {
                req_str(a, "avatar")
                    .map(|s| s == format!("/api/avatars/{}", rest))
                    .unwrap_or(false)
            })
        } else if let Some(rest) = f.path.strip_prefix("sites/") {
            let mut split = rest.splitn(2, '/');
            let slug = split.next().unwrap_or("");
            let path = split.next().unwrap_or("");
            d.site_files.iter().any(|x| {
                req_str(x, "slug").map(|s| s == slug).unwrap_or(false)
                    && req_str(x, "path").map(|s| s == path).unwrap_or(false)
            })
        } else {
            false
        };
        if !referenced {
            return Err(bad(format!(
                "file backup '{}' tidak dirujuk metadata apa pun",
                f.path
            )));
        }
    }
    Ok(())
}

fn decoded_file(payload: &BackupPayload, path: &str) -> HubResult<PlannedFileWrite> {
    let f = payload
        .files
        .iter()
        .find(|f| f.path == path)
        .ok_or_else(|| bad(format!("file backup '{}' tidak ditemukan", path)))?;
    Ok(PlannedFileWrite {
        path: f.path.clone(),
        mime: f.mime.clone(),
        bytes: B64
            .decode(&f.data_b64)
            .map_err(|_| bad(format!("isi file backup '{}' rusak", path)))?,
    })
}

fn mapped_id(map: &HashMap<String, String>, id: &str) -> String {
    map.get(id).cloned().unwrap_or_else(|| id.to_string())
}

fn mapped_mention_ids(
    row: &Value,
    agent_map: &HashMap<String, String>,
) -> String {
    let raw = req_str(row, "mention_ids_json").unwrap_or_else(|_| "[]".to_string());
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!([]));
    let ids: Vec<String> = parsed
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(|id| mapped_id(agent_map, id))
                .collect()
        })
        .unwrap_or_default();
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string())
}

fn message_fingerprint(
    row: &Value,
    channel_map: &HashMap<String, String>,
    agent_map: &HashMap<String, String>,
    reply_fingerprint: &str,
) -> String {
    let channel_id = mapped_id(
        channel_map,
        &req_str(row, "channel_id").unwrap_or_default(),
    );
    let sender_agent = opt_str(row, "sender_agent_id")
        .ok()
        .flatten()
        .map(|id| mapped_id(agent_map, &id))
        .unwrap_or_default();
    [
        channel_id,
        req_str(row, "sender_type").unwrap_or_default(),
        sender_agent,
        req_str(row, "sender_name").unwrap_or_default(),
        req_str(row, "content").unwrap_or_default(),
        reply_fingerprint.to_string(),
        req_i64(row, "depth").unwrap_or(0).to_string(),
        req_str(row, "mentions_json").unwrap_or_default(),
        mapped_mention_ids(row, agent_map),
        opt_str(row, "client_msg_id")
            .ok()
            .flatten()
            .unwrap_or_default(),
        req_str(row, "created_at").unwrap_or_default(),
    ]
    .join("\0")
}

fn fingerprints_for_messages(
    rows: &[Value],
    channel_map: &HashMap<String, String>,
    agent_map: &HashMap<String, String>,
) -> HashMap<i64, String> {
    let by_id: HashMap<i64, &Value> = rows
        .iter()
        .filter_map(|r| req_i64(r, "id").ok().map(|id| (id, r)))
        .collect();
    fn build(
        id: i64,
        by_id: &HashMap<i64, &Value>,
        channel_map: &HashMap<String, String>,
        agent_map: &HashMap<String, String>,
        memo: &mut HashMap<i64, String>,
        visiting: &mut HashSet<i64>,
    ) -> String {
        if let Some(fp) = memo.get(&id) {
            return fp.clone();
        }
        let Some(row) = by_id.get(&id) else {
            return String::new();
        };
        if !visiting.insert(id) {
            return format!("cycle:{}", id);
        }
        let reply_fp = opt_i64(row, "reply_to_id")
            .ok()
            .flatten()
            .map(|reply| build(reply, by_id, channel_map, agent_map, memo, visiting))
            .unwrap_or_default();
        visiting.remove(&id);
        let fp = message_fingerprint(row, channel_map, agent_map, &reply_fp);
        memo.insert(id, fp.clone());
        fp
    }
    let mut memo = HashMap::new();
    for row in rows {
        if let Ok(id) = req_i64(row, "id") {
            build(
                id,
                &by_id,
                channel_map,
                agent_map,
                &mut memo,
                &mut HashSet::new(),
            );
        }
    }
    memo
}

impl Hub {
    pub fn plan_backup_import(
        &self,
        payload: &BackupPayload,
        mode: BackupMode,
        current_site_files: Vec<Value>,
        limits: BackupTargetLimits,
    ) -> HubResult<BackupImportPlan> {
        validate_backup_payload(payload)?;
        let mut current = self.backup_data()?;
        current.site_files = current_site_files;
        let d = &payload.data;
        let mut warnings: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();

        let current_agent_by_name: HashMap<String, String> = current
            .agents
            .iter()
            .filter_map(|a| {
                Some((
                    req_str(a, "name").ok()?.to_ascii_lowercase(),
                    req_str(a, "id").ok()?,
                ))
            })
            .collect();
        let current_agent_ids: HashSet<String> = current
            .agents
            .iter()
            .filter_map(|a| req_str(a, "id").ok())
            .collect();
        let mut agent_map = HashMap::new();
        let mut matched_agents = 0usize;
        for a in &d.agents {
            let source_id = req_str(a, "id")?;
            let name = req_str(a, "name")?;
            let target_id = if mode == BackupMode::Replace {
                source_id.clone()
            } else if let Some(existing) =
                current_agent_by_name.get(&name.to_ascii_lowercase())
            {
                matched_agents += 1;
                existing.clone()
            } else if !current_agent_ids.contains(&source_id) {
                source_id.clone()
            } else {
                warnings.push(format!(
                    "ID agent '{}' sudah dipakai agent lain; agent backup akan dibuat dengan ID baru",
                    name
                ));
                uuid::Uuid::new_v4().to_string()
            };
            agent_map.insert(source_id, target_id);
        }

        let current_channel_by_slug: HashMap<String, String> = current
            .channels
            .iter()
            .filter_map(|c| {
                Some((
                    req_str(c, "slug").ok()?.to_ascii_lowercase(),
                    req_str(c, "id").ok()?,
                ))
            })
            .collect();
        let current_channel_ids: HashSet<String> = current
            .channels
            .iter()
            .filter_map(|c| req_str(c, "id").ok())
            .collect();
        let mut channel_map = HashMap::new();
        let mut matched_channels = 0usize;
        for c in &d.channels {
            let source_id = req_str(c, "id")?;
            let slug = req_str(c, "slug")?;
            let target_id = if mode == BackupMode::Replace {
                source_id.clone()
            } else if let Some(existing) =
                current_channel_by_slug.get(&slug.to_ascii_lowercase())
            {
                matched_channels += 1;
                existing.clone()
            } else if !current_channel_ids.contains(&source_id) {
                source_id.clone()
            } else {
                warnings.push(format!(
                    "ID channel '#{}' sudah dipakai channel lain; channel backup akan dibuat dengan ID baru",
                    slug
                ));
                uuid::Uuid::new_v4().to_string()
            };
            channel_map.insert(source_id, target_id);
        }

        let current_task_by_id: HashMap<String, &Value> = current
            .tasks
            .iter()
            .filter_map(|t| req_str(t, "id").ok().map(|id| (id, t)))
            .collect();
        let mut task_map = HashMap::new();
        let mut matched_tasks = 0usize;
        for t in &d.tasks {
            let source_id = req_str(t, "id")?;
            let target_id = if mode == BackupMode::Replace {
                source_id.clone()
            } else if let Some(existing) = current_task_by_id.get(&source_id) {
                if req_str(existing, "created_at").unwrap_or_default()
                    == req_str(t, "created_at").unwrap_or_default()
                {
                    matched_tasks += 1;
                    source_id.clone()
                } else {
                    warnings.push(format!(
                        "ID task '{}' sudah dipakai task lain; task backup akan dibuat dengan ID baru",
                        req_str(t, "title").unwrap_or_default()
                    ));
                    uuid::Uuid::new_v4().to_string()
                }
            } else {
                source_id.clone()
            };
            task_map.insert(source_id, target_id);
        }

        let current_token_hash_agent: HashMap<String, String> = current
            .agent_tokens
            .iter()
            .filter_map(|t| {
                Some((
                    req_str(t, "token_hash").ok()?.to_ascii_lowercase(),
                    req_str(t, "agent_id").ok()?,
                ))
            })
            .collect();
        let mut token_insert_ids = HashSet::new();
        let mut matched_tokens = 0usize;
        for t in &d.agent_tokens {
            let token_id = req_str(t, "id")?;
            let hash = req_str(t, "token_hash")?.to_ascii_lowercase();
            let mapped_agent = mapped_id(&agent_map, &req_str(t, "agent_id")?);
            if mode == BackupMode::Replace {
                token_insert_ids.insert(token_id);
            } else if let Some(owner) = current_token_hash_agent.get(&hash) {
                if owner == &mapped_agent {
                    matched_tokens += 1;
                } else {
                    warnings.push(
                        "Satu hash token agent di backup sudah dimiliki agent lain di rumah tujuan; token itu dilewati demi keamanan"
                            .to_string(),
                    );
                }
            } else {
                token_insert_ids.insert(token_id);
            }
        }

        let mut existing_message_map: HashMap<i64, i64> = HashMap::new();
        if mode == BackupMode::Merge {
            let identity: HashMap<String, String> = HashMap::new();
            let current_fps = fingerprints_for_messages(&current.messages, &identity, &identity);
            let mut by_fp: HashMap<String, Vec<i64>> = HashMap::new();
            let mut current_sorted = current.messages.clone();
            current_sorted.sort_by_key(|m| req_i64(m, "id").unwrap_or(0));
            for m in &current_sorted {
                let id = req_i64(m, "id")?;
                if let Some(fp) = current_fps.get(&id) {
                    by_fp.entry(fp.clone()).or_default().push(id);
                }
            }
            let source_fps = fingerprints_for_messages(&d.messages, &channel_map, &agent_map);
            let mut source_sorted = d.messages.clone();
            source_sorted.sort_by_key(|m| req_i64(m, "id").unwrap_or(0));
            for m in &source_sorted {
                let source_id = req_i64(m, "id")?;
                if let Some(fp) = source_fps.get(&source_id) {
                    if let Some(queue) = by_fp.get_mut(fp) {
                        if !queue.is_empty() {
                            let target_id = queue.remove(0);
                            existing_message_map.insert(source_id, target_id);
                        }
                    }
                }
            }
        }

        let mut existing_attachment_ids: HashSet<i64> = HashSet::new();
        if mode == BackupMode::Merge {
            let mut current_by_key: HashMap<String, Vec<i64>> = HashMap::new();
            for a in &current.attachments {
                let key = [
                    req_i64(a, "message_id")?.to_string(),
                    req_str(a, "filename")?,
                    req_i64(a, "size")?.to_string(),
                    req_str(a, "mime")?,
                    req_str(a, "kind")?,
                    req_str(a, "sender_name")?,
                    req_str(a, "created_at")?,
                ]
                .join("\0");
                current_by_key
                    .entry(key)
                    .or_default()
                    .push(req_i64(a, "id")?);
            }
            for a in &d.attachments {
                let source_message = req_i64(a, "message_id")?;
                let Some(target_message) = existing_message_map.get(&source_message) else {
                    continue;
                };
                let key = [
                    target_message.to_string(),
                    req_str(a, "filename")?,
                    req_i64(a, "size")?.to_string(),
                    req_str(a, "mime")?,
                    req_str(a, "kind")?,
                    req_str(a, "sender_name")?,
                    req_str(a, "created_at")?,
                ]
                .join("\0");
                if let Some(queue) = current_by_key.get_mut(&key) {
                    if !queue.is_empty() {
                        queue.remove(0);
                        existing_attachment_ids.insert(req_i64(a, "id")?);
                    }
                }
            }
        }

        let mut avatar_by_agent: HashMap<String, String> = HashMap::new();
        let mut attachment_stored_name: HashMap<i64, String> = HashMap::new();
        let mut file_writes: Vec<PlannedFileWrite> = Vec::new();
        if mode == BackupMode::Replace {
            for f in &payload.files {
                file_writes.push(decoded_file(payload, &f.path)?);
            }
            for a in &d.agents {
                avatar_by_agent.insert(req_str(a, "id")?, req_str(a, "avatar")?);
            }
            for a in &d.attachments {
                attachment_stored_name
                    .insert(req_i64(a, "id")?, req_str(a, "stored_name")?);
            }
        } else {
            for a in &d.agents {
                let source_id = req_str(a, "id")?;
                let avatar = req_str(a, "avatar")?;
                if let Some(filename) = avatar.strip_prefix("/api/avatars/") {
                    let ext = ext_of(filename);
                    let stored = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext);
                    let mut write = decoded_file(payload, &format!("avatars/{}", filename))?;
                    write.path = format!("avatars/{}", stored);
                    file_writes.push(write);
                    avatar_by_agent
                        .insert(source_id, format!("/api/avatars/{}", stored));
                } else {
                    avatar_by_agent.insert(source_id, avatar);
                }
            }
            for a in &d.attachments {
                let source_id = req_i64(a, "id")?;
                if existing_attachment_ids.contains(&source_id) {
                    continue;
                }
                let ext = ext_of(&req_str(a, "filename")?);
                let stored = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext);
                let mut write =
                    decoded_file(payload, &format!("attachments/{}", req_str(a, "stored_name")?))?;
                write.path = format!("attachments/{}", stored);
                file_writes.push(write);
                attachment_stored_name.insert(source_id, stored);
            }
            for f in &payload.files {
                if f.path.starts_with("sites/") {
                    file_writes.push(decoded_file(payload, &f.path)?);
                }
            }
        }

        if let Some(max) = limits.attachment_max_bytes {
            for a in &d.attachments {
                let source_id = req_i64(a, "id")?;
                let will_import =
                    mode == BackupMode::Replace || !existing_attachment_ids.contains(&source_id);
                if will_import && req_i64(a, "size")? > max {
                    errors.push(format!(
                        "Lampiran '{}' berukuran {} byte, melebihi batas rumah tujuan {} byte",
                        req_str(a, "filename")?,
                        req_i64(a, "size")?,
                        max
                    ));
                }
            }
        }

        let mut site_counts: HashMap<String, (i64, i64)> = HashMap::new();
        if mode == BackupMode::Merge {
            let mut union: HashMap<String, HashMap<String, i64>> = HashMap::new();
            for f in &current.site_files {
                union
                    .entry(req_str(f, "slug").unwrap_or_default())
                    .or_default()
                    .insert(
                        req_str(f, "path").unwrap_or_default(),
                        req_i64(f, "size").unwrap_or(0),
                    );
            }
            for f in &d.site_files {
                union
                    .entry(req_str(f, "slug")?)
                    .or_default()
                    .insert(req_str(f, "path")?, req_i64(f, "size")?);
            }
            for site in &d.sites {
                let slug = req_str(site, "slug")?;
                let files = union.get(&slug).cloned().unwrap_or_default();
                site_counts.insert(
                    slug,
                    (files.len() as i64, files.values().sum::<i64>()),
                );
            }
        } else {
            for site in &d.sites {
                let slug = req_str(site, "slug")?;
                let files: Vec<&Value> = d
                    .site_files
                    .iter()
                    .filter(|f| req_str(f, "slug").map(|s| s == slug).unwrap_or(false))
                    .collect();
                site_counts.insert(
                    slug,
                    (
                        files.len() as i64,
                        files
                            .iter()
                            .map(|f| req_i64(f, "size").unwrap_or(0))
                            .sum::<i64>(),
                    ),
                );
            }
        }
        if let Some(max) = limits.site_total_max_bytes {
            for (slug, (_, total)) in &site_counts {
                if *total > max {
                    errors.push(format!(
                        "Situs '{}' total {} byte setelah import, melebihi batas rumah tujuan {} byte",
                        slug, total, max
                    ));
                }
            }
        }

        let current_site_slugs: HashSet<String> = current
            .sites
            .iter()
            .filter_map(|s| req_str(s, "slug").ok())
            .collect();
        let matched_sites = d
            .sites
            .iter()
            .filter(|s| {
                req_str(s, "slug")
                    .map(|slug| current_site_slugs.contains(&slug))
                    .unwrap_or(false)
            })
            .count();
        if mode == BackupMode::Merge && matched_sites > 0 {
            warnings.push(format!(
                "{} situs dengan slug sama akan digabung; file dengan path sama ditimpa versi backup",
                matched_sites
            ));
        }
        if mode == BackupMode::Replace {
            warnings.push(
                "Mode ganti total menghapus agent, channel, pesan, task, lampiran, dan situs rumah tujuan sebelum backup dipasang"
                    .to_string(),
            );
        }

        let file_bytes: i64 = payload.files.iter().map(|f| f.size).sum();
        let preview = json!({
            "mode": mode.as_str(),
            "source_backend": payload.source_backend,
            "source_version": payload.source_version,
            "created_at": payload.created_at,
            "counts": {
                "agents": d.agents.len(),
                "agent_tokens": d.agent_tokens.len(),
                "channels": d.channels.len(),
                "messages": d.messages.len(),
                "tasks": d.tasks.len(),
                "attachments": d.attachments.len(),
                "sites": d.sites.len(),
                "files": payload.files.len(),
                "file_bytes": file_bytes,
            },
            "matched": {
                "agents": if mode == BackupMode::Merge { matched_agents } else { 0 },
                "channels": if mode == BackupMode::Merge { matched_channels } else { 0 },
                "tasks": if mode == BackupMode::Merge { matched_tasks } else { 0 },
                "messages": existing_message_map.len(),
                "attachments": existing_attachment_ids.len(),
                "sites": if mode == BackupMode::Merge { matched_sites } else { 0 },
                "agent_tokens": matched_tokens,
            },
            "new": {
                "agents": d.agents.len().saturating_sub(if mode == BackupMode::Merge { matched_agents } else { 0 }),
                "channels": d.channels.len().saturating_sub(if mode == BackupMode::Merge { matched_channels } else { 0 }),
                "tasks": d.tasks.len().saturating_sub(if mode == BackupMode::Merge { matched_tasks } else { 0 }),
                "messages": d.messages.len().saturating_sub(existing_message_map.len()),
                "attachments": d.attachments.len().saturating_sub(existing_attachment_ids.len()),
                "agent_tokens": token_insert_ids.len(),
            },
            "settings": d.app_settings,
            "warnings": warnings,
            "errors": errors,
            "can_import": errors.is_empty(),
        });

        Ok(BackupImportPlan {
            preview,
            file_writes,
            errors,
            agent_map,
            channel_map,
            task_map,
            avatar_by_agent,
            attachment_stored_name,
            existing_message_map,
            existing_attachment_ids,
            token_insert_ids,
            site_counts,
        })
    }
}

fn sql_value(v: &Value) -> rusqlite::types::Value {
    match v {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                rusqlite::types::Value::Integer(i)
            } else if let Some(f) = n.as_f64() {
                rusqlite::types::Value::Real(f)
            } else {
                rusqlite::types::Value::Text(n.to_string())
            }
        }
        Value::String(s) => rusqlite::types::Value::Text(s.clone()),
        other => rusqlite::types::Value::Text(other.to_string()),
    }
}

fn insert_row(
    conn: &Connection,
    table: &str,
    cols: &[&str],
    row: &Value,
    conflict: &str,
) -> HubResult<i64> {
    let placeholders: Vec<String> = (1..=cols.len()).map(|i| format!("?{}", i)).collect();
    let sql = format!(
        "INSERT INTO {} ({}) VALUES ({}) {}",
        table,
        cols.join(","),
        placeholders.join(","),
        conflict
    );
    let values: Vec<rusqlite::types::Value> = cols
        .iter()
        .map(|col| sql_value(get(row, col).unwrap_or(&Value::Null)))
        .collect();
    conn.execute(&sql, rusqlite::params_from_iter(values.iter()))?;
    Ok(conn.last_insert_rowid())
}

fn upsert_clause(cols: &[&str], key: &str) -> String {
    let updates: Vec<String> = cols
        .iter()
        .filter(|c| **c != key)
        .map(|c| format!("{}=excluded.{}", c, c))
        .collect();
    format!("ON CONFLICT({}) DO UPDATE SET {}", key, updates.join(","))
}

impl Hub {
    pub fn apply_backup_import(
        &self,
        payload: &BackupPayload,
        mode: BackupMode,
        plan: &BackupImportPlan,
    ) -> HubResult<Value> {
        validate_backup_payload(payload)?;
        if !plan.errors.is_empty() {
            return Err(bad(format!(
                "backup tidak bisa diimpor ke rumah ini: {}",
                plan.errors.join("; ")
            )));
        }
        let d = &payload.data;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;

        if mode == BackupMode::Replace {
            for table in [
                "message_reads",
                "attachments",
                "task_results",
                "task_assignments",
                "channel_members",
                "agent_tokens",
                "agent_connections",
                "messages",
                "message_threads",
                "tasks",
                "channels",
                "agents",
                "sites",
                "audit_logs",
                "app_settings",
                "users",
            ] {
                tx.execute(&format!("DELETE FROM {}", table), [])?;
            }
        }

        for row in &d.users {
            insert_row(
                &tx,
                "users",
                &["id", "name", "role", "created_at"],
                row,
                &upsert_clause(&["id", "name", "role", "created_at"], "id"),
            )?;
        }

        let agent_cols = [
            "id", "name", "provider", "description", "avatar", "auto_reply", "enabled",
            "browser_session_status", "last_seen_at", "created_at", "updated_at",
        ];
        for row in &d.agents {
            let source_id = req_str(row, "id")?;
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "id",
                json!(mapped_id(&plan.agent_map, &source_id)),
            );
            if let Some(avatar) = plan.avatar_by_agent.get(&source_id) {
                set_field(&mut mapped, "avatar", json!(avatar));
            }
            insert_row(
                &tx,
                "agents",
                &agent_cols,
                &mapped,
                &upsert_clause(&agent_cols, "id"),
            )?;
        }

        let mut imported_tokens = 0usize;
        for row in &d.agent_tokens {
            let source_id = req_str(row, "id")?;
            if !plan.token_insert_ids.contains(&source_id) {
                continue;
            }
            let mut mapped = row.clone();
            let id_exists: bool = tx
                .query_row(
                    "SELECT COUNT(*) FROM agent_tokens WHERE id=?1",
                    [&source_id],
                    |r| r.get::<_, i64>(0),
                )
                .map(|n| n > 0)?;
            if id_exists && mode == BackupMode::Merge {
                set_field(&mut mapped, "id", json!(uuid::Uuid::new_v4().to_string()));
            }
            set_field(
                &mut mapped,
                "agent_id",
                json!(mapped_id(&plan.agent_map, &req_str(row, "agent_id")?)),
            );
            insert_row(
                &tx,
                "agent_tokens",
                &["id", "agent_id", "token_hash", "token_prefix", "created_at", "revoked_at"],
                &mapped,
                "ON CONFLICT(id) DO NOTHING",
            )?;
            imported_tokens += 1;
        }

        let channel_cols = [
            "id", "name", "slug", "description", "is_private", "created_by", "created_at",
            "updated_at",
        ];
        for row in &d.channels {
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "id",
                json!(mapped_id(&plan.channel_map, &req_str(row, "id")?)),
            );
            insert_row(
                &tx,
                "channels",
                &channel_cols,
                &mapped,
                &upsert_clause(&channel_cols, "id"),
            )?;
        }
        for row in &d.channel_members {
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "channel_id",
                json!(mapped_id(&plan.channel_map, &req_str(row, "channel_id")?)),
            );
            set_field(
                &mut mapped,
                "agent_id",
                json!(mapped_id(&plan.agent_map, &req_str(row, "agent_id")?)),
            );
            insert_row(
                &tx,
                "channel_members",
                &["channel_id", "agent_id", "joined_at"],
                &mapped,
                "ON CONFLICT(channel_id,agent_id) DO NOTHING",
            )?;
        }

        let mut message_map: HashMap<i64, i64> = plan.existing_message_map.clone();
        let mut imported_messages = 0usize;
        let mut sorted_messages = d.messages.clone();
        sorted_messages.sort_by_key(|m| req_i64(m, "id").unwrap_or(0));
        for row in &sorted_messages {
            let source_id = req_i64(row, "id")?;
            if mode == BackupMode::Merge && message_map.contains_key(&source_id) {
                continue;
            }
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "channel_id",
                json!(mapped_id(&plan.channel_map, &req_str(row, "channel_id")?)),
            );
            if let Some(agent_id) = opt_str(row, "sender_agent_id")? {
                set_field(
                    &mut mapped,
                    "sender_agent_id",
                    json!(mapped_id(&plan.agent_map, &agent_id)),
                );
            }
            set_field(
                &mut mapped,
                "mention_ids_json",
                json!(mapped_mention_ids(row, &plan.agent_map)),
            );
            if mode == BackupMode::Merge {
                set_field(&mut mapped, "id", Value::Null);
                let reply = opt_i64(row, "reply_to_id")?
                    .and_then(|id| message_map.get(&id).copied());
                set_field(
                    &mut mapped,
                    "reply_to_id",
                    reply.map(|id| json!(id)).unwrap_or(Value::Null),
                );
                let thread = req_i64(row, "thread_id")?;
                let mapped_thread = if thread == source_id {
                    0
                } else {
                    message_map.get(&thread).copied().unwrap_or(0)
                };
                set_field(&mut mapped, "thread_id", json!(mapped_thread));
            }
            let cols = [
                "id", "channel_id", "sender_type", "sender_agent_id", "sender_name", "content",
                "reply_to_id", "thread_id", "depth", "mentions_json", "mention_ids_json",
                "client_msg_id", "created_at",
            ];
            let inserted = insert_row(&tx, "messages", &cols, &mapped, "");
            let target_id = match inserted {
                Ok(id) => {
                    if mode == BackupMode::Replace {
                        source_id
                    } else {
                        id
                    }
                }
                Err(e) if mode == BackupMode::Merge && e.to_string().contains("UNIQUE") => {
                    // client_msg_id yang sama dari agent/user yang sama adalah
                    // pesan yang sama walau isi berubah di sumber; petakan ke
                    // pesan lama agar import ulang tetap idempotent.
                    let client = opt_str(row, "client_msg_id")?.unwrap_or_default();
                    let sender_agent = opt_str(row, "sender_agent_id")?
                        .map(|id| mapped_id(&plan.agent_map, &id));
                    let existing: Option<i64> = if let Some(agent_id) = sender_agent {
                        tx.query_row(
                            "SELECT id FROM messages WHERE sender_agent_id=?1 AND client_msg_id=?2",
                            params![agent_id, client],
                            |r| r.get(0),
                        )
                        .optional()?
                    } else {
                        tx.query_row(
                            "SELECT id FROM messages WHERE sender_type='user' AND client_msg_id=?1",
                            [&client],
                            |r| r.get(0),
                        )
                        .optional()?
                    };
                    match existing {
                        Some(id) => id,
                        None => return Err(e),
                    }
                }
                Err(e) => return Err(e),
            };
            if mode == BackupMode::Merge && req_i64(row, "thread_id")? == source_id {
                tx.execute(
                    "UPDATE messages SET thread_id=?1 WHERE id=?1",
                    [target_id],
                )?;
            }
            message_map.insert(source_id, target_id);
            imported_messages += 1;
        }

        for row in &d.message_threads {
            let source_id = req_i64(row, "id")?;
            let target_id = message_map.get(&source_id).copied().unwrap_or(source_id);
            let root = req_i64(row, "root_message_id")?;
            let target_root = message_map.get(&root).copied().unwrap_or(target_id);
            let mut mapped = row.clone();
            set_field(&mut mapped, "id", json!(target_id));
            set_field(
                &mut mapped,
                "channel_id",
                json!(mapped_id(&plan.channel_map, &req_str(row, "channel_id")?)),
            );
            set_field(&mut mapped, "root_message_id", json!(target_root));
            insert_row(
                &tx,
                "message_threads",
                &["id", "channel_id", "root_message_id", "created_at", "updated_at"],
                &mapped,
                "ON CONFLICT(id) DO UPDATE SET channel_id=excluded.channel_id, root_message_id=excluded.root_message_id, updated_at=excluded.updated_at",
            )?;
        }
        for row in &d.message_reads {
            let Some(target_message) = message_map.get(&req_i64(row, "message_id")?).copied()
            else {
                continue;
            };
            let mut mapped = row.clone();
            set_field(&mut mapped, "message_id", json!(target_message));
            let agent_id = req_str(row, "agent_id")?;
            if !agent_id.is_empty() {
                set_field(
                    &mut mapped,
                    "agent_id",
                    json!(mapped_id(&plan.agent_map, &agent_id)),
                );
            }
            insert_row(
                &tx,
                "message_reads",
                &["message_id", "agent_id", "user_id", "read_at"],
                &mapped,
                "ON CONFLICT(message_id,agent_id,user_id) DO NOTHING",
            )?;
        }

        let task_cols = [
            "id", "title", "description", "status", "priority", "created_by", "expires_at",
            "created_at", "updated_at",
        ];
        for row in &d.tasks {
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "id",
                json!(mapped_id(&plan.task_map, &req_str(row, "id")?)),
            );
            insert_row(
                &tx,
                "tasks",
                &task_cols,
                &mapped,
                &upsert_clause(&task_cols, "id"),
            )?;
        }
        for row in &d.task_assignments {
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "task_id",
                json!(mapped_id(&plan.task_map, &req_str(row, "task_id")?)),
            );
            set_field(
                &mut mapped,
                "agent_id",
                json!(mapped_id(&plan.agent_map, &req_str(row, "agent_id")?)),
            );
            insert_row(
                &tx,
                "task_assignments",
                &["task_id", "agent_id", "assigned_at"],
                &mapped,
                "ON CONFLICT(task_id,agent_id) DO NOTHING",
            )?;
        }
        let mut imported_results = 0usize;
        for row in &d.task_results {
            let mut mapped = row.clone();
            set_field(
                &mut mapped,
                "task_id",
                json!(mapped_id(&plan.task_map, &req_str(row, "task_id")?)),
            );
            if let Some(agent_id) = opt_str(row, "agent_id")? {
                set_field(
                    &mut mapped,
                    "agent_id",
                    json!(mapped_id(&plan.agent_map, &agent_id)),
                );
            }
            let cols = ["id", "task_id", "agent_id", "sender_name", "content", "created_at"];
            let before = tx.total_changes();
            insert_row(
                &tx,
                "task_results",
                &cols,
                &mapped,
                &upsert_clause(&cols, "id"),
            )?;
            if tx.total_changes() > before {
                imported_results += 1;
            }
        }

        let mut imported_attachments = 0usize;
        for row in &d.attachments {
            let source_id = req_i64(row, "id")?;
            if mode == BackupMode::Merge && plan.existing_attachment_ids.contains(&source_id) {
                continue;
            }
            let Some(target_message) = message_map.get(&req_i64(row, "message_id")?).copied()
            else {
                continue;
            };
            let mut mapped = row.clone();
            if mode == BackupMode::Merge {
                set_field(&mut mapped, "id", Value::Null);
            }
            set_field(&mut mapped, "message_id", json!(target_message));
            set_field(
                &mut mapped,
                "channel_id",
                json!(mapped_id(&plan.channel_map, &req_str(row, "channel_id")?)),
            );
            if let Some(stored) = plan.attachment_stored_name.get(&source_id) {
                set_field(&mut mapped, "stored_name", json!(stored));
            }
            insert_row(
                &tx,
                "attachments",
                &[
                    "id", "message_id", "channel_id", "filename", "stored_name", "size", "mime",
                    "kind", "sender_name", "created_at",
                ],
                &mapped,
                "",
            )?;
            imported_attachments += 1;
        }

        for row in &d.sites {
            let slug = req_str(row, "slug")?;
            let mut mapped = row.clone();
            if let Some((count, total)) = plan.site_counts.get(&slug) {
                set_field(&mut mapped, "file_count", json!(count));
                set_field(&mut mapped, "total_size", json!(total));
            }
            let cols = ["slug", "name", "created_at", "file_count", "total_size"];
            insert_row(
                &tx,
                "sites",
                &cols,
                &mapped,
                &upsert_clause(&cols, "slug"),
            )?;
        }

        for row in &d.app_settings {
            insert_row(
                &tx,
                "app_settings",
                &["key", "value"],
                row,
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            )?;
        }

        let mut imported_logs = 0usize;
        if mode == BackupMode::Replace {
            for row in &d.audit_logs {
                insert_row(
                    &tx,
                    "audit_logs",
                    &[
                        "id", "actor_type", "actor_id", "action", "entity_type", "entity_id",
                        "details", "created_at",
                    ],
                    row,
                    "",
                )?;
                imported_logs += 1;
            }
        } else {
            let current_logs = table_rows(
                &tx,
                "audit_logs",
                &[
                    "id", "actor_type", "actor_id", "action", "entity_type", "entity_id",
                    "details", "created_at",
                ],
                "id",
            )?;
            let fingerprint = |row: &Value| {
                [
                    req_str(row, "actor_type").unwrap_or_default(),
                    req_str(row, "actor_id").unwrap_or_default(),
                    req_str(row, "action").unwrap_or_default(),
                    req_str(row, "entity_type").unwrap_or_default(),
                    req_str(row, "entity_id").unwrap_or_default(),
                    req_str(row, "details").unwrap_or_default(),
                    req_str(row, "created_at").unwrap_or_default(),
                ]
                .join("\0")
            };
            let mut counts: HashMap<String, usize> = HashMap::new();
            for row in &current_logs {
                *counts.entry(fingerprint(row)).or_insert(0) += 1;
            }
            for row in &d.audit_logs {
                let fp = fingerprint(row);
                if let Some(n) = counts.get_mut(&fp) {
                    if *n > 0 {
                        *n -= 1;
                        continue;
                    }
                }
                let mut mapped = row.clone();
                set_field(&mut mapped, "id", Value::Null);
                insert_row(
                    &tx,
                    "audit_logs",
                    &[
                        "id", "actor_type", "actor_id", "action", "entity_type", "entity_id",
                        "details", "created_at",
                    ],
                    &mapped,
                    "",
                )?;
                imported_logs += 1;
            }
        }

        audit(
            &tx,
            "user",
            "admin",
            "backup_imported",
            "backup",
            mode.as_str(),
            &format!(
                "dari {} v{} dibuat {}",
                payload.source_backend, payload.source_version, payload.created_at
            ),
        );
        tx.commit()?;
        drop(conn);
        self.rate.lock().unwrap().clear();

        Ok(json!({
            "imported": true,
            "mode": mode.as_str(),
            "source_backend": payload.source_backend,
            "source_version": payload.source_version,
            "created_at": payload.created_at,
            "counts": {
                "agents": d.agents.len(),
                "agent_tokens": imported_tokens,
                "channels": d.channels.len(),
                "messages": imported_messages,
                "tasks": d.tasks.len(),
                "task_results": imported_results,
                "attachments": imported_attachments,
                "sites": d.sites.len(),
                "audit_logs": imported_logs,
                "files": plan.file_writes.len(),
            },
            "preview": plan.preview,
        }))
    }
}

impl Hub {
    pub fn audit_backup_export(&self, payload: &BackupPayload) {
        let conn = self.conn.lock().unwrap();
        audit(
            &conn,
            "user",
            "admin",
            "backup_exported",
            "backup",
            &payload.created_at,
            &format!(
                "{} agent, {} pesan, {} file",
                payload.data.agents.len(),
                payload.data.messages.len(),
                payload.files.len()
            ),
        );
    }
}
