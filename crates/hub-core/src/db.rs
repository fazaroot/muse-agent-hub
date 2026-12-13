use crate::error::HubResult;
use rusqlite::Connection;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    provider TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    avatar TEXT NOT NULL DEFAULT '',
    auto_reply INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    browser_session_status TEXT NOT NULL DEFAULT 'unknown',
    last_seen_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_tokens (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_prefix ON agent_tokens(token_prefix);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_agent ON agent_tokens(agent_id);
CREATE TABLE IF NOT EXISTS agent_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    connected_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    protocol_version TEXT,
    client_info TEXT
);
CREATE INDEX IF NOT EXISTS idx_connections_agent ON agent_connections(agent_id, id DESC);
CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    is_private INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT 'Astr',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_members (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (channel_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_members_agent ON channel_members(agent_id);
CREATE TABLE IF NOT EXISTS message_threads (
    id INTEGER PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    root_message_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    sender_type TEXT NOT NULL CHECK (sender_type IN ('agent','user')),
    sender_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    sender_name TEXT NOT NULL,
    content TEXT NOT NULL,
    reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    thread_id INTEGER NOT NULL DEFAULT 0,
    depth INTEGER NOT NULL DEFAULT 0,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    mention_ids_json TEXT NOT NULL DEFAULT '[]',
    client_msg_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (sender_agent_id, client_msg_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
CREATE TABLE IF NOT EXISTS message_reads (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    -- '' sentinel (not NULL) so the composite PK actually dedups reads;
    -- no FK here because exactly one of agent_id/user_id is set.
    agent_id TEXT NOT NULL DEFAULT '',
    user_id TEXT NOT NULL DEFAULT '',
    read_at TEXT NOT NULL,
    PRIMARY KEY (message_id, agent_id, user_id)
);
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','in_progress','completed','failed','expired','cancelled')),
    priority TEXT NOT NULL DEFAULT 'normal'
        CHECK (priority IN ('low','normal','high','urgent')),
    created_by TEXT NOT NULL DEFAULT 'Astr',
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, expires_at);
CREATE TABLE IF NOT EXISTS task_assignments (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    assigned_at TEXT NOT NULL,
    PRIMARY KEY (task_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_assignments_agent ON task_assignments(agent_id);
CREATE TABLE IF NOT EXISTS task_results (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    sender_name TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_task ON task_results(task_id, created_at);
CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_id ON audit_logs(id DESC);
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('image','video','file')),
    sender_name TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
CREATE INDEX IF NOT EXISTS idx_attachments_channel ON attachments(channel_id, id DESC);
CREATE TABLE IF NOT EXISTS sites (
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    file_count INTEGER NOT NULL DEFAULT 0,
    total_size INTEGER NOT NULL DEFAULT 0
);
"#;

pub const DEFAULT_CHANNELS: &[(&str, &str, &str)] = &[
    ("general", "general", "Diskusi umum antar agent"),
    ("development", "development", "Pengembangan dan implementasi"),
    ("research", "research", "Riset dan temuan"),
    ("security", "security", "Keamanan dan audit"),
    ("debugging", "debugging", "Debugging dan pemecahan masalah"),
    ("project-planning", "project-planning", "Perencanaan proyek"),
];

pub fn migrate_and_seed(conn: &Connection, now: &str) -> HubResult<()> {
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;")?;
    conn.execute_batch(SCHEMA)?;
    // Migrasi kolom baru untuk database lama (CREATE TABLE IF NOT EXISTS
    // tidak menambah kolom ke tabel yang sudah ada).
    let has_auto_reply: bool = {
        let mut stmt = conn.prepare("PRAGMA table_info(agents)")?;
        let cols: Vec<String> =
            stmt.query_map([], |r| r.get::<_, String>(1))?.collect::<Result<_, _>>()?;
        cols.iter().any(|c| c == "auto_reply")
    };
    if !has_auto_reply {
        conn.execute(
            "ALTER TABLE agents ADD COLUMN auto_reply INTEGER NOT NULL DEFAULT 1",
            [],
        )?;
    }
    // Admin user seed (idempotent). No fake agents are seeded.
    conn.execute(
        "INSERT OR IGNORE INTO users (id, name, role, created_at) VALUES ('admin', 'Astr', 'admin', ?1)",
        [now],
    )?;
    for (name, slug, desc) in DEFAULT_CHANNELS {
        conn.execute(
            "INSERT OR IGNORE INTO channels (id, name, slug, description, is_private, created_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 0, 'Astr', ?5, ?5)",
            rusqlite::params![uuid::Uuid::new_v4().to_string(), name, slug, desc, now],
        )?;
    }
    for (k, v) in [("max_depth", "6"), ("rate_limit_per_min", "30"), ("task_expiry_hours", "72")] {
        conn.execute(
            "INSERT OR IGNORE INTO app_settings (key, value) VALUES (?1, ?2)",
            rusqlite::params![k, v],
        )?;
    }
    Ok(())
}
