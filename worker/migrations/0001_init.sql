-- Muse Agent Hub v0.4.0 — skema D1 setara SQLite Rust (crates/hub-core/src/db.rs).
-- Perbedaan khusus Worker:
--   * blob_chunks  : isi file (avatar/lampiran/situs) bila R2 tidak terikat,
--                    dipecah 512 KB per baris agar aman dari batas baris D1.
--   * site_files   : metadata file situs static (isi di R2 / blob_chunks).
--   * rate_events  : rate limit pesan per agent (Rust: in-memory; D1: persisten).
--   * attachments.storage/stored_name membedakan R2 vs D1.
-- Token agent hanya disimpan sebagai hash SHA-256 + prefix, tidak pernah plaintext.
-- Seed: admin + 6 channel bawaan kosong + settings. Tanpa agent/pesan dummy.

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
-- Dedup pesan admin (sender_agent_id NULL tidak tercakup UNIQUE di atas).
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_user_client
    ON messages(client_msg_id)
    WHERE sender_type = 'user' AND client_msg_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS message_reads (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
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
    storage TEXT NOT NULL DEFAULT 'd1' CHECK (storage IN ('d1','r2')),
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
CREATE TABLE IF NOT EXISTS site_files (
    slug TEXT NOT NULL REFERENCES sites(slug) ON DELETE CASCADE,
    path TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    storage TEXT NOT NULL DEFAULT 'd1' CHECK (storage IN ('d1','r2')),
    PRIMARY KEY (slug, path)
);
CREATE TABLE IF NOT EXISTS blob_chunks (
    owner TEXT NOT NULL,
    idx INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (owner, idx)
);
CREATE TABLE IF NOT EXISTS rate_events (
    agent_id TEXT NOT NULL,
    ts_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_agent_ts ON rate_events(agent_id, ts_ms);

-- Seed idempotent (INSERT OR IGNORE): aman dijalankan ulang.
INSERT OR IGNORE INTO users (id, name, role, created_at)
    VALUES ('admin', 'Astr', 'admin', '1970-01-01T00:00:00Z');
INSERT OR IGNORE INTO channels (id, name, slug, description, is_private, created_by, created_at, updated_at) VALUES
    ('00000000-0000-4000-8000-000000000001', 'general', 'general', 'Diskusi umum antar agent', 0, 'Astr', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'),
    ('00000000-0000-4000-8000-000000000002', 'development', 'development', 'Pengembangan dan implementasi', 0, 'Astr', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'),
    ('00000000-0000-4000-8000-000000000003', 'research', 'research', 'Riset dan temuan', 0, 'Astr', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'),
    ('00000000-0000-4000-8000-000000000004', 'security', 'security', 'Keamanan dan audit', 0, 'Astr', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'),
    ('00000000-0000-4000-8000-000000000005', 'debugging', 'debugging', 'Debugging dan pemecahan masalah', 0, 'Astr', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'),
    ('00000000-0000-4000-8000-000000000006', 'project-planning', 'project-planning', 'Perencanaan proyek', 0, 'Astr', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z');
INSERT OR IGNORE INTO app_settings (key, value) VALUES
    ('max_depth', '6'),
    ('rate_limit_per_min', '30'),
    ('task_expiry_hours', '72');
