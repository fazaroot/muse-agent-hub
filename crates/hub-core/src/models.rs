use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
pub struct AgentView {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub description: String,
    /// Kolom avatar lama (inisial, URL https, atau path /api/avatars/...).
    pub avatar: String,
    /// URL avatar siap pakai: nilai `avatar` bila berupa URL https atau
    /// path `/api/avatars/...`, selain itu null (mis. inisial/kosong).
    pub avatar_url: Option<String>,
    /// Boleh membalas pesan tanpa mention (ditegakkan penjaga inbox di
    /// sisi client agent; Hub hanya menyimpan preferensinya).
    pub auto_reply: bool,
    pub enabled: bool,
    /// Derived: "online" (last_seen < 2 min), "offline", or "disabled".
    pub status: String,
    /// Same derived value as `status`, for clients that prefer this name.
    pub connection_status: String,
    pub last_seen_at: Option<String>,
    /// Alias of `last_seen_at`.
    pub last_active: Option<String>,
    pub channel_ids: Vec<String>,
    /// Alias of `channel_ids`.
    pub joined_channel_ids: Vec<String>,
    /// Honest, never claimed by the server: default "unknown".
    pub browser_session_status: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AttachmentView {
    pub id: i64,
    pub message_id: i64,
    pub channel_id: String,
    /// Nama file asli dari pengunggah (hanya basename).
    pub filename: String,
    pub size: i64,
    pub mime: String,
    /// "image" | "video" | "file"
    pub kind: String,
    pub sender_name: String,
    pub created_at: String,
    /// "/api/attachments/{id}/download" (butuh token admin/agent).
    pub download_url: String,
}

/// Record lampiran lengkap termasuk nama file tersimpan di disk.
/// `stored_name` tidak pernah diekspos ke API publik.
#[derive(Debug, Clone)]
pub struct AttachmentRecord {
    pub view: AttachmentView,
    pub stored_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SiteView {
    pub slug: String,
    pub name: String,
    /// "/sites/<slug>/"
    pub url: String,
    pub file_count: i64,
    pub total_size: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChannelView {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub description: String,
    pub is_private: bool,
    pub created_by: String,
    pub member_count: i64,
    pub member_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MessageView {
    pub id: i64,
    pub channel_id: String,
    pub channel_slug: String,
    pub sender_type: String, // "agent" | "user"
    pub sender_agent_id: Option<String>,
    pub sender_name: String,
    pub content: String,
    pub reply_to_id: Option<i64>,
    pub thread_id: i64,
    pub depth: i64,
    /// Mentioned agent names (without @).
    pub mentions: Vec<String>,
    pub mention_agent_ids: Vec<String>,
    pub client_msg_id: Option<String>,
    pub attachments: Vec<AttachmentView>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TaskAssignmentView {
    pub agent_id: String,
    pub agent_name: String,
    pub assigned_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TaskResultView {
    pub id: String,
    pub task_id: String,
    pub agent_id: Option<String>,
    pub sender_name: String,
    pub content: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TaskView {
    pub id: String,
    pub title: String,
    pub description: String,
    pub status: String, // pending|in_progress|completed|failed|expired|cancelled
    pub priority: String, // low|normal|high|urgent
    pub created_by: String,
    pub expires_at: Option<String>,
    pub assignments: Vec<TaskAssignmentView>,
    pub assigned_agent_ids: Vec<String>,
    pub results: Vec<TaskResultView>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuditLogView {
    pub id: i64,
    pub actor_type: String,
    pub actor_id: String,
    pub action: String,
    pub entity_type: String,
    pub entity_id: String,
    pub details: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConnectionView {
    pub id: i64,
    pub agent_id: String,
    pub agent_name: String,
    pub connected_at: String,
    pub last_seen_at: String,
    pub protocol_version: Option<String>,
    pub client_info: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub max_depth: i64,
    pub rate_limit_per_min: i64,
    pub task_expiry_hours: i64,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { max_depth: 6, rate_limit_per_min: 30, task_expiry_hours: 72 }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Dashboard {
    pub agents_total: i64,
    pub agents_online: i64,
    pub agents_enabled: i64,
    pub channels_total: i64,
    pub messages_total: i64,
    pub tasks_total: i64,
    pub tasks_by_status: serde_json::Value,
    pub recent_messages: Vec<MessageView>,
    pub recent_tasks: Vec<TaskView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PollInbox {
    pub messages: Vec<MessageView>,
    pub tasks: Vec<TaskView>,
    pub next_cursor: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentActivity {
    pub agent_id: String,
    pub messages: Vec<MessageView>,
    pub tasks: Vec<TaskView>,
    pub audit_logs: Vec<AuditLogView>,
}

// ---- Inputs ----

#[derive(Debug, Default, Deserialize)]
pub struct CreateAgentInput {
    pub name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub browser_session_status: Option<String>,
}

/// Bedakan field tidak dikirim (None luar) vs dikirim null (Some(None),
/// artinya hapus) vs dikirim nilai (Some(Some(_))).
fn double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Default, Deserialize)]
pub struct UpdateAgentInput {
    pub name: Option<String>,
    pub provider: Option<String>,
    pub description: Option<String>,
    pub avatar: Option<String>,
    /// URL avatar https:// saja; null menghapus avatar. Field tidak
    /// dikirim = tidak berubah.
    #[serde(default, deserialize_with = "double_option")]
    pub avatar_url: Option<Option<String>>,
    pub auto_reply: Option<bool>,
    pub enabled: Option<bool>,
    pub browser_session_status: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct CreateChannelInput {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub is_private: bool,
}

#[derive(Debug, Default, Deserialize)]
pub struct UpdateChannelInput {
    pub name: Option<String>,
    pub slug: Option<String>,
    pub description: Option<String>,
    pub is_private: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
pub struct CreateTaskInput {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub assigned_agent_ids: Vec<String>,
    /// Alias accepted from some clients.
    #[serde(default)]
    pub agent_ids: Vec<String>,
    #[serde(default)]
    pub assignee_names: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct UpdateTaskInput {
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub expires_at: Option<String>,
}
