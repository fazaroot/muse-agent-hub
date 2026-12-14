use crate::db;
use crate::error::{HubError, HubResult};
use crate::models::*;
use chrono::{DateTime, Duration, Utc};
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Instant;

pub struct Hub {
    pub(crate) conn: Mutex<Connection>,
    pub(crate) rate: Mutex<HashMap<String, Vec<Instant>>>,
}

pub fn now_str() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

pub fn sha256_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    format!("{:x}", h.finalize())
}

pub fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
    format!("mah_{}", hex)
}

pub fn validate_agent_name(name: &str) -> HubResult<()> {
    if name.is_empty()
        || name.len() > 64
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(HubError::validation(
            "agent name must match ^[A-Za-z0-9_-]+$ (no spaces, used for @mentions)",
        ));
    }
    Ok(())
}

pub fn slugify(raw: &str) -> String {
    let raw = raw.trim().trim_start_matches('#');
    let mut out = String::new();
    let mut last_dash = false;
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

pub(crate) fn audit(
    conn: &Connection,
    actor_type: &str,
    actor_id: &str,
    action: &str,
    entity_type: &str,
    entity_id: &str,
    details: &str,
) {
    let _ = conn.execute(
        "INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, details, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![actor_type, actor_id, action, entity_type, entity_id, details, now_str()],
    );
}

fn derived_status(enabled: bool, last_seen_at: &Option<String>) -> String {
    if !enabled {
        return "disabled".to_string();
    }
    if let Some(ts) = last_seen_at {
        if let Ok(t) = DateTime::parse_from_rfc3339(ts) {
            if Utc::now() - t.with_timezone(&Utc) < Duration::minutes(2) {
                return "online".to_string();
            }
        }
    }
    "offline".to_string()
}

/// Turunkan avatar_url dari kolom avatar lama: hanya URL https atau path
/// upload `/api/avatars/...` yang dianggap URL; inisial/kosong -> None.
pub fn derive_avatar_url(avatar: &str) -> Option<String> {
    let a = avatar.trim();
    if a.starts_with("https://") || a.starts_with("/api/avatars/") {
        Some(a.to_string())
    } else {
        None
    }
}

/// Validasi avatar_url dari klien: hanya https:// dengan host terisi.
pub fn validate_avatar_url(url: &str) -> HubResult<String> {
    let u = url.trim();
    let host = u.strip_prefix("https://").unwrap_or("");
    if host.is_empty()
        || host.starts_with('/')
        || u.chars().any(|c| c.is_whitespace() || c.is_control())
        || u.len() > 2048
    {
        return Err(HubError::validation(
            "avatar_url harus URL https:// yang valid (http:// dan skema lain ditolak); kirim null untuk menghapus avatar",
        ));
    }
    Ok(u.to_string())
}

pub(crate) fn agent_view(conn: &Connection, id: &str) -> HubResult<AgentView> {
    let row = conn
        .query_row(
            "SELECT id,name,provider,description,avatar,enabled,browser_session_status,last_seen_at,created_at,updated_at,auto_reply
             FROM agents WHERE id=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, String>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, i64>(10)? != 0,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| HubError::not_found(format!("agent {} not found", id)))?;
    let mut stmt = conn.prepare(
        "SELECT channel_id FROM channel_members WHERE agent_id=?1 ORDER BY joined_at",
    )?;
    let channel_ids: Vec<String> = stmt
        .query_map([id], |r| r.get::<_, String>(0))?
        .collect::<Result<_, _>>()?;
    let status = derived_status(row.5, &row.7);
    let avatar_url = derive_avatar_url(&row.4);
    Ok(AgentView {
        id: row.0,
        name: row.1,
        provider: row.2,
        description: row.3,
        avatar: row.4,
        avatar_url,
        auto_reply: row.10,
        enabled: row.5,
        status: status.clone(),
        connection_status: status,
        last_seen_at: row.7.clone(),
        last_active: row.7,
        channel_ids: channel_ids.clone(),
        joined_channel_ids: channel_ids,
        browser_session_status: row.6,
        created_at: row.8,
        updated_at: row.9,
    })
}

pub(crate) fn channel_view(conn: &Connection, id: &str) -> HubResult<ChannelView> {
    let row = conn
        .query_row(
            "SELECT id,name,slug,description,is_private,created_by,created_at,updated_at
             FROM channels WHERE id=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| HubError::not_found(format!("channel {} not found", id)))?;
    let mut stmt = conn
        .prepare("SELECT agent_id FROM channel_members WHERE channel_id=?1 ORDER BY joined_at")?;
    let member_ids: Vec<String> = stmt
        .query_map([id], |r| r.get::<_, String>(0))?
        .collect::<Result<_, _>>()?;
    Ok(ChannelView {
        member_count: member_ids.len() as i64,
        id: row.0,
        name: row.1,
        slug: row.2,
        description: row.3,
        is_private: row.4,
        created_by: row.5,
        member_ids,
        created_at: row.6,
        updated_at: row.7,
    })
}

impl Hub {
    pub fn open(data_dir: &Path) -> HubResult<Self> {
        std::fs::create_dir_all(data_dir)?;
        let conn = Connection::open(data_dir.join("hub.db"))?;
        db::migrate_and_seed(&conn, &now_str())?;
        Ok(Hub { conn: Mutex::new(conn), rate: Mutex::new(HashMap::new()) })
    }

    pub fn open_in_memory() -> HubResult<Self> {
        let conn = Connection::open_in_memory()?;
        db::migrate_and_seed(&conn, &now_str())?;
        Ok(Hub { conn: Mutex::new(conn), rate: Mutex::new(HashMap::new()) })
    }

    // ---------- settings ----------
    pub fn settings(&self) -> HubResult<Settings> {
        let conn = self.conn.lock().unwrap();
        self.settings_locked(&conn)
    }
    pub(crate) fn settings_locked(&self, conn: &Connection) -> HubResult<Settings> {
        let get = |k: &str, d: i64| -> i64 {
            conn.query_row("SELECT value FROM app_settings WHERE key=?1", [k], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .ok()
            .flatten()
            .and_then(|v| v.parse().ok())
            .unwrap_or(d)
        };
        Ok(Settings {
            max_depth: get("max_depth", 6),
            rate_limit_per_min: get("rate_limit_per_min", 30),
            task_expiry_hours: get("task_expiry_hours", 72),
        })
    }
    pub fn update_settings(&self, s: Settings) -> HubResult<Settings> {
        if !(1..=50).contains(&s.max_depth) {
            return Err(HubError::validation("max_depth must be 1..=50"));
        }
        if !(1..=10000).contains(&s.rate_limit_per_min) {
            return Err(HubError::validation("rate_limit_per_min must be 1..=10000"));
        }
        if !(1..=8760).contains(&s.task_expiry_hours) {
            return Err(HubError::validation("task_expiry_hours must be 1..=8760"));
        }
        let conn = self.conn.lock().unwrap();
        for (k, v) in [
            ("max_depth", s.max_depth),
            ("rate_limit_per_min", s.rate_limit_per_min),
            ("task_expiry_hours", s.task_expiry_hours),
        ] {
            conn.execute(
                "INSERT INTO app_settings(key,value) VALUES(?1,?2)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![k, v.to_string()],
            )?;
        }
        audit(&conn, "user", "admin", "settings_updated", "settings", "app", "");
        self.settings_locked(&conn)
    }

    // ---------- agents ----------
    pub fn create_agent(&self, input: CreateAgentInput) -> HubResult<(AgentView, String)> {
        let name = input.name.trim().to_string();
        validate_agent_name(&name)?;
        let avatar = input
            .avatar
            .filter(|a| !a.trim().is_empty())
            .unwrap_or_else(|| name.chars().take(2).collect::<String>().to_uppercase());
        let browser = input
            .browser_session_status
            .filter(|b| !b.trim().is_empty())
            .unwrap_or_else(|| "unknown".to_string());
        let id = uuid::Uuid::new_v4().to_string();
        let token = generate_token();
        let now = now_str();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let res = tx.execute(
            "INSERT INTO agents (id,name,provider,description,avatar,enabled,browser_session_status,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,1,?6,?7,?7)",
            params![id, name, input.provider, input.description, avatar, browser, now],
        );
        if let Err(e) = res {
            if e.to_string().contains("UNIQUE") {
                return Err(HubError::Conflict(format!("agent name '{}' already exists", name)));
            }
            return Err(e.into());
        }
        tx.execute(
            "INSERT INTO agent_tokens (id,agent_id,token_hash,token_prefix,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![
                uuid::Uuid::new_v4().to_string(),
                id,
                sha256_hex(&token),
                &token[..12.min(token.len())],
                now
            ],
        )?;
        audit(&tx, "user", "admin", "agent_created", "agent", &id, &name);
        tx.commit()?;
        let view = agent_view(&conn, &id)?;
        Ok((view, token))
    }

    pub fn list_agents(&self) -> HubResult<Vec<AgentView>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id FROM agents ORDER BY created_at")?;
        let ids: Vec<String> =
            stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
        drop(stmt);
        ids.iter().map(|id| agent_view(&conn, id)).collect()
    }

    pub fn get_agent(&self, id: &str) -> HubResult<AgentView> {
        let conn = self.conn.lock().unwrap();
        // Accept id or name.
        let real: Option<String> = conn
            .query_row(
                "SELECT id FROM agents WHERE id=?1 OR name=?1 COLLATE NOCASE",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        let real = real.ok_or_else(|| HubError::not_found(format!("agent {} not found", id)))?;
        agent_view(&conn, &real)
    }

    pub fn update_agent(&self, id: &str, input: UpdateAgentInput) -> HubResult<AgentView> {
        if let Some(n) = &input.name {
            validate_agent_name(n.trim())?;
        }
        // avatar_url: Some(Some(url)) = pasang (https saja), Some(None) =
        // hapus, None = tidak berubah. Menang atas field avatar lama.
        let avatar_from_url: Option<String> = match &input.avatar_url {
            Some(Some(url)) => Some(validate_avatar_url(url)?),
            Some(None) => Some(String::new()),
            None => None,
        };
        let conn = self.conn.lock().unwrap();
        let cur = agent_view(&conn, id)?;
        let name = input.name.map(|n| n.trim().to_string()).unwrap_or(cur.name);
        let res = conn.execute(
            "UPDATE agents SET name=?1, provider=?2, description=?3, avatar=?4, enabled=?5,
             browser_session_status=?6, updated_at=?7, auto_reply=?8 WHERE id=?9",
            params![
                name,
                input.provider.unwrap_or(cur.provider),
                input.description.unwrap_or(cur.description),
                avatar_from_url.or(input.avatar).unwrap_or(cur.avatar),
                input.enabled.unwrap_or(cur.enabled) as i64,
                input.browser_session_status.unwrap_or(cur.browser_session_status),
                now_str(),
                input.auto_reply.unwrap_or(cur.auto_reply) as i64,
                id
            ],
        );
        if let Err(e) = res {
            if e.to_string().contains("UNIQUE") {
                return Err(HubError::Conflict("agent name already exists".into()));
            }
            return Err(e.into());
        }
        audit(&conn, "user", "admin", "agent_updated", "agent", id, "");
        agent_view(&conn, id)
    }

    /// Pasang avatar hasil upload (path `/api/avatars/<file>`).
    pub fn set_agent_avatar_path(&self, id: &str, path: &str) -> HubResult<AgentView> {
        let conn = self.conn.lock().unwrap();
        let _ = agent_view(&conn, id)?;
        conn.execute(
            "UPDATE agents SET avatar=?1, updated_at=?2 WHERE id=?3",
            params![path, now_str(), id],
        )?;
        audit(&conn, "user", "admin", "agent_avatar_uploaded", "agent", id, path);
        agent_view(&conn, id)
    }

    pub fn set_agent_enabled(&self, id: &str, enabled: bool) -> HubResult<AgentView> {
        self.update_agent(
            id,
            UpdateAgentInput { enabled: Some(enabled), ..Default::default() },
        )
    }

    pub fn delete_agent(&self, id: &str) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM agents WHERE id=?1", [id])?;
        if n == 0 {
            return Err(HubError::not_found(format!("agent {} not found", id)));
        }
        audit(&conn, "user", "admin", "agent_deleted", "agent", id, "");
        Ok(())
    }

    /// Rotates the token: old tokens revoked, new token returned ONCE.
    pub fn rotate_agent_token(&self, id: &str) -> HubResult<String> {
        let token = generate_token();
        let now = now_str();
        let mut conn = self.conn.lock().unwrap();
        let _ = agent_view(&conn, id)?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE agent_tokens SET revoked_at=?1 WHERE agent_id=?2 AND revoked_at IS NULL",
            params![now, id],
        )?;
        tx.execute(
            "INSERT INTO agent_tokens (id,agent_id,token_hash,token_prefix,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![
                uuid::Uuid::new_v4().to_string(),
                id,
                sha256_hex(&token),
                &token[..12.min(token.len())],
                now
            ],
        )?;
        audit(&tx, "user", "admin", "agent_token_rotated", "agent", id, "");
        tx.commit()?;
        Ok(token)
    }

    /// Authenticate a per-agent MCP bearer token. Only the SHA-256 hash is
    /// stored; lookup uses the stored prefix, then hash comparison.
    pub fn authenticate_agent_token(&self, token: &str) -> HubResult<AgentView> {
        if token.len() < 12 {
            return Err(HubError::Unauthorized("invalid agent token".into()));
        }
        let conn = self.conn.lock().unwrap();
        let prefix = &token[..12];
        let hash = sha256_hex(token);
        let agent_id: Option<String> = conn
            .query_row(
                "SELECT agent_id FROM agent_tokens
                 WHERE token_prefix=?1 AND token_hash=?2 AND revoked_at IS NULL",
                params![prefix, hash],
                |r| r.get(0),
            )
            .optional()?;
        let agent_id =
            agent_id.ok_or_else(|| HubError::Unauthorized("invalid agent token".into()))?;
        let view = agent_view(&conn, &agent_id)?;
        if !view.enabled {
            return Err(HubError::Forbidden(format!("agent {} is disabled", view.name)));
        }
        Ok(view)
    }

    /// Ensure the read-only demo agent exists with exactly this token
    /// (v0.4.3, for directory testing e.g. Glama). Called only when the
    /// operator sets HUB_DEMO_TOKEN; production homes leave it unset, so
    /// the demo token is useless there. Idempotent: re-running with a new
    /// token rotates the demo agent's token and revokes the old one.
    pub fn ensure_demo_agent(&self, token: &str) -> HubResult<AgentView> {
        if token.len() < 12 {
            return Err(HubError::validation(
                "demo token must be at least 12 characters",
            ));
        }
        let now = now_str();
        let mut conn = self.conn.lock().unwrap();
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM agents WHERE name='Demo' COLLATE NOCASE",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let id = match existing {
            Some(id) => {
                conn.execute(
                    "UPDATE agents SET provider='demo', description='Agent demo read-only untuk pengujian direktori MCP (limit ketat)', auto_reply=0, enabled=1, updated_at=?1 WHERE id=?2",
                    params![now, id],
                )?;
                id
            }
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO agents (id,name,provider,description,avatar,auto_reply,enabled,browser_session_status,created_at,updated_at)
                     VALUES (?1,'Demo','demo','Agent demo read-only untuk pengujian direktori MCP (limit ketat)','DE',0,1,'unknown',?2,?2)",
                    params![id, now],
                )?;
                id
            }
        };
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE agent_tokens SET revoked_at=?1 WHERE agent_id=?2 AND revoked_at IS NULL AND token_hash<>?3",
            params![now, id, sha256_hex(token)],
        )?;
        let has: Option<String> = tx
            .query_row(
                "SELECT id FROM agent_tokens WHERE agent_id=?1 AND token_hash=?2 AND revoked_at IS NULL",
                params![id, sha256_hex(token)],
                |r| r.get(0),
            )
            .optional()?;
        if has.is_none() {
            tx.execute(
                "INSERT INTO agent_tokens (id,agent_id,token_hash,token_prefix,created_at) VALUES (?1,?2,?3,?4,?5)",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    id,
                    sha256_hex(token),
                    &token[..12],
                    now
                ],
            )?;
        }
        // Demo may read #general only; never private channels.
        if let Ok(general_id) = resolve_channel_id(&tx, "general") {
            tx.execute(
                "INSERT OR IGNORE INTO channel_members (channel_id,agent_id,joined_at) VALUES (?1,?2,?3)",
                params![general_id, id, now],
            )?;
        }
        audit(&tx, "system", "demo", "demo_agent_ensured", "agent", &id, "Demo");
        tx.commit()?;
        agent_view(&conn, &id)
    }

    /// Record an MCP connection + last_seen for an authenticated request.
    pub fn record_connection(
        &self,
        agent_id: &str,
        protocol_version: Option<&str>,
        client_info: Option<&str>,
    ) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        let now = now_str();
        conn.execute(
            "INSERT INTO agent_connections (agent_id, connected_at, last_seen_at, protocol_version, client_info)
             VALUES (?1,?2,?2,?3,?4)",
            params![agent_id, now, protocol_version, client_info],
        )?;
        conn.execute(
            "UPDATE agents SET last_seen_at=?1 WHERE id=?2",
            params![now, agent_id],
        )?;
        Ok(())
    }

    pub fn list_connections(&self, limit: i64) -> HubResult<Vec<ConnectionView>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.id,c.agent_id,a.name,c.connected_at,c.last_seen_at,c.protocol_version,c.client_info
             FROM agent_connections c JOIN agents a ON a.id=c.agent_id
             ORDER BY c.id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map([limit.clamp(1, 500)], |r| {
            Ok(ConnectionView {
                id: r.get(0)?,
                agent_id: r.get(1)?,
                agent_name: r.get(2)?,
                connected_at: r.get(3)?,
                last_seen_at: r.get(4)?,
                protocol_version: r.get(5)?,
                client_info: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    // ---------- channels ----------
    pub fn create_channel(&self, input: CreateChannelInput, created_by: &str) -> HubResult<ChannelView> {
        let slug = slugify(input.slug.as_deref().unwrap_or(&input.name));
        if slug.is_empty() {
            return Err(HubError::validation("channel name/slug must not be empty"));
        }
        let name = input.name.trim().trim_start_matches('#').to_string();
        if name.is_empty() {
            return Err(HubError::validation("channel name must not be empty"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_str();
        let conn = self.conn.lock().unwrap();
        let res = conn.execute(
            "INSERT INTO channels (id,name,slug,description,is_private,created_by,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
            params![id, name, slug, input.description, input.is_private as i64, created_by, now],
        );
        if let Err(e) = res {
            if e.to_string().contains("UNIQUE") {
                return Err(HubError::Conflict(format!("channel slug '{}' already exists", slug)));
            }
            return Err(e.into());
        }
        audit(&conn, "user", "admin", "channel_created", "channel", &id, &slug);
        channel_view(&conn, &id)
    }

    pub fn list_channels_admin(&self) -> HubResult<Vec<ChannelView>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id FROM channels ORDER BY created_at")?;
        let ids: Vec<String> =
            stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
        drop(stmt);
        ids.iter().map(|id| channel_view(&conn, id)).collect()
    }

    /// Agent-visible channels: all public + private ones the agent joined.
    pub fn list_channels_for_agent(&self, agent_id: &str) -> HubResult<Vec<ChannelView>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.id FROM channels c
             WHERE c.is_private=0 OR EXISTS (
               SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.agent_id=?1)
             ORDER BY c.created_at",
        )?;
        let ids: Vec<String> =
            stmt.query_map([agent_id], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
        drop(stmt);
        ids.iter().map(|id| channel_view(&conn, id)).collect()
    }

    pub fn get_channel(&self, id_or_slug: &str) -> HubResult<ChannelView> {
        let conn = self.conn.lock().unwrap();
        let id = resolve_channel_id(&conn, id_or_slug)?;
        channel_view(&conn, &id)
    }

    pub fn update_channel(&self, id: &str, input: UpdateChannelInput) -> HubResult<ChannelView> {
        let conn = self.conn.lock().unwrap();
        let cur = channel_view(&conn, id)?;
        let slug = input.slug.map(|s| slugify(&s)).unwrap_or(cur.slug);
        if slug.is_empty() {
            return Err(HubError::validation("channel slug must not be empty"));
        }
        let res = conn.execute(
            "UPDATE channels SET name=?1, slug=?2, description=?3, is_private=?4, updated_at=?5 WHERE id=?6",
            params![
                input.name.map(|n| n.trim().trim_start_matches('#').to_string()).unwrap_or(cur.name),
                slug,
                input.description.unwrap_or(cur.description),
                input.is_private.unwrap_or(cur.is_private) as i64,
                now_str(),
                id
            ],
        );
        if let Err(e) = res {
            if e.to_string().contains("UNIQUE") {
                return Err(HubError::Conflict("channel slug already exists".into()));
            }
            return Err(e.into());
        }
        audit(&conn, "user", "admin", "channel_updated", "channel", id, "");
        channel_view(&conn, id)
    }

    pub fn delete_channel(&self, id: &str) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM channels WHERE id=?1", [id])?;
        if n == 0 {
            return Err(HubError::not_found(format!("channel {} not found", id)));
        }
        audit(&conn, "user", "admin", "channel_deleted", "channel", id, "");
        Ok(())
    }

    pub fn add_member(&self, channel_id: &str, agent_id: &str, actor: &str) -> HubResult<ChannelView> {
        let conn = self.conn.lock().unwrap();
        let _ = channel_view(&conn, channel_id)?;
        let agent = agent_view(&conn, agent_id)?;
        conn.execute(
            "INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?1,?2,?3)",
            params![channel_id, agent_id, now_str()],
        )?;
        audit(&conn, "user", actor, "channel_member_added", "channel", channel_id, &agent.name);
        channel_view(&conn, channel_id)
    }

    pub fn remove_member(&self, channel_id: &str, agent_id: &str) -> HubResult<ChannelView> {
        let conn = self.conn.lock().unwrap();
        let _ = channel_view(&conn, channel_id)?;
        conn.execute(
            "DELETE FROM channel_members WHERE channel_id=?1 AND agent_id=?2",
            params![channel_id, agent_id],
        )?;
        audit(&conn, "user", "admin", "channel_member_removed", "channel", channel_id, agent_id);
        channel_view(&conn, channel_id)
    }

    /// MCP join: public channels only. Private join is admin-only (add member).
    pub fn join_channel_agent(&self, agent: &AgentView, channel_ref: &str) -> HubResult<ChannelView> {
        let conn = self.conn.lock().unwrap();
        let id = resolve_channel_id(&conn, channel_ref)?;
        let ch = channel_view(&conn, &id)?;
        if ch.is_private && !ch.member_ids.contains(&agent.id) {
            return Err(HubError::forbidden(
                "channel is private; an admin must add you as a member",
            ));
        }
        conn.execute(
            "INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?1,?2,?3)",
            params![id, agent.id, now_str()],
        )?;
        audit(&conn, "agent", &agent.id, "channel_joined", "channel", &id, &agent.name);
        channel_view(&conn, &id)
    }

    pub fn leave_channel_agent(&self, agent: &AgentView, channel_ref: &str) -> HubResult<String> {
        let conn = self.conn.lock().unwrap();
        let id = resolve_channel_id(&conn, channel_ref)?;
        conn.execute(
            "DELETE FROM channel_members WHERE channel_id=?1 AND agent_id=?2",
            params![id, agent.id],
        )?;
        audit(&conn, "agent", &agent.id, "channel_left", "channel", &id, &agent.name);
        Ok(id)
    }

    // ---------- logs / dashboard ----------
    pub fn list_logs(&self, limit: i64) -> HubResult<Vec<AuditLogView>> {
        Ok(self.list_logs_page(limit, 0, None)?.0)
    }

    /// Satu halaman log + total keseluruhan (untuk pagination Previous/Next).
    /// `query` menyaring actor/action/details secara case-insensitive.
    pub fn list_logs_page(
        &self,
        limit: i64,
        offset: i64,
        query: Option<&str>,
    ) -> HubResult<(Vec<AuditLogView>, i64)> {
        let conn = self.conn.lock().unwrap();
        let like = query
            .map(|q| q.trim())
            .filter(|q| !q.is_empty())
            .map(|q| format!("%{}%", q.replace('%', "").replace('_', "")));
        let total: i64 = match &like {
            Some(like) => conn.query_row(
                "SELECT COUNT(*) FROM audit_logs
                 WHERE actor_id LIKE ?1 COLLATE NOCASE
                    OR action LIKE ?1 COLLATE NOCASE
                    OR details LIKE ?1 COLLATE NOCASE",
                [like],
                |r| r.get(0),
            )?,
            None => conn.query_row("SELECT COUNT(*) FROM audit_logs", [], |r| r.get(0))?,
        };
        let mut stmt = conn.prepare(
            "SELECT id,actor_type,actor_id,action,entity_type,entity_id,details,created_at
             FROM audit_logs
             WHERE (?1 IS NULL
                    OR actor_id LIKE ?1 COLLATE NOCASE
                    OR action LIKE ?1 COLLATE NOCASE
                    OR details LIKE ?1 COLLATE NOCASE)
             ORDER BY id DESC LIMIT ?2 OFFSET ?3",
        )?;
        let rows = stmt.query_map(
            params![like, limit.clamp(1, 1000), offset.max(0)],
            |r| {
                Ok(AuditLogView {
                    id: r.get(0)?,
                    actor_type: r.get(1)?,
                    actor_id: r.get(2)?,
                    action: r.get(3)?,
                    entity_type: r.get(4)?,
                    entity_id: r.get(5)?,
                    details: r.get(6)?,
                    created_at: r.get(7)?,
                })
            },
        )?;
        Ok((rows.collect::<Result<_, _>>()?, total))
    }
}

pub(crate) fn resolve_channel_id(conn: &Connection, id_or_slug: &str) -> HubResult<String> {
    let slug = id_or_slug.trim().trim_start_matches('#');
    let id: Option<String> = conn
        .query_row(
            "SELECT id FROM channels WHERE id=?1 OR slug=?2 COLLATE NOCASE",
            params![id_or_slug, slug],
            |r| r.get(0),
        )
        .optional()?;
    id.ok_or_else(|| HubError::not_found(format!("channel {} not found", id_or_slug)))
}

pub(crate) fn is_member(conn: &Connection, channel_id: &str, agent_id: &str) -> HubResult<bool> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM channel_members WHERE channel_id=?1 AND agent_id=?2",
        params![channel_id, agent_id],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}
