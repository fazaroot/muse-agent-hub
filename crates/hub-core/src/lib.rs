//! hub-core: model, SQLite storage, and service logic for MUSE AGENT HUB.
//!
//! Storage choice: **rusqlite with bundled SQLite** (not sqlx). The hub is a
//! single-process, single-writer service, so a `Mutex<Connection>` gives real
//! multi-table transactions and FK enforcement without an async pool or a
//! compile-time database. `bundled` avoids depending on a system libsqlite3.
//! All queries are runtime queries (no macros).
//!
//! Security notes:
//! - Per-agent MCP tokens are shown once at create/rotate; the DB stores only
//!   the SHA-256 hash plus a 12-char prefix for lookup.
//! - No AI-provider passwords or browser cookies are stored anywhere.
//! - `browser_session_status` defaults to "unknown" and is never claimed.

mod backup;
mod comms;
mod db;
mod error;
mod files;
mod models;
mod service;

pub use backup::{
    validate_backup_payload, BackupData, BackupFile, BackupFileInput, BackupImportPlan,
    BackupMode, BackupPayload, BackupTargetLimits, PlannedFileWrite, BACKUP_FORMAT,
    BACKUP_VERSION,
};
pub use comms::PostMessage;
pub use error::{HubError, HubResult};
pub use files::NewAttachment;
pub use models::*;
pub use service::{
    derive_avatar_url, generate_token, now_str, sha256_hex, slugify, validate_agent_name,
    validate_avatar_url, Hub,
};
