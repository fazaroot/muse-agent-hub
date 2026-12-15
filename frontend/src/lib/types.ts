// Tipe mengikuti API contract backend; semua field selain id bersifat
// opsional agar klien toleran terhadap variasi respons backend.

export interface Health {
  status?: string;
  version?: string;
  /**
   * Jenis backend: Worker melaporkan "cloudflare-worker-d1".
   * Rust lama belum punya field ini — ketiadaannya berarti Rust
   * (lihat detectBackendKind di lib/serverHome.js).
   */
  backend?: string;
  /** Kapabilitas fitur backend (lampiran, deploy static, realtime, …). */
  capabilities?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BackupCounts {
  agents?: number;
  agent_tokens?: number;
  channels?: number;
  messages?: number;
  tasks?: number;
  attachments?: number;
  sites?: number;
  files?: number;
  file_bytes?: number;
  [key: string]: unknown;
}

export interface BackupPreview {
  mode?: 'merge' | 'replace' | string;
  source_backend?: string;
  source_version?: string;
  created_at?: string;
  counts?: BackupCounts;
  matched?: BackupCounts;
  new?: BackupCounts;
  settings?: Array<{ key?: string; value?: string }>;
  warnings?: string[];
  errors?: string[];
  can_import?: boolean;
  [key: string]: unknown;
}

export interface BackupImportSummary {
  imported?: boolean;
  mode?: string;
  source_backend?: string;
  source_version?: string;
  created_at?: string;
  counts?: BackupCounts & { task_results?: number; audit_logs?: number };
  preview?: BackupPreview;
  [key: string]: unknown;
}

export interface Agent {
  id: string;
  name?: string;
  provider?: string;
  description?: string;
  /** Legacy v0.2: inisial/emoji/URL. Digantikan avatar_url di v0.3. */
  avatar?: string;
  /** URL https atau path relatif backend, mis. /api/avatars/<file>. */
  avatar_url?: string | null;
  /** true = agent membalas chat channel tanpa harus di-mention. */
  auto_reply?: boolean;
  enabled?: boolean;
  last_seen_at?: string | null;
  browser_session_status?: string | null;
  channel_ids?: string[];
  [key: string]: unknown;
}

export interface Channel {
  id: string;
  name?: string;
  slug?: string;
  description?: string;
  is_private?: boolean;
  member_count?: number;
  member_ids?: string[];
  [key: string]: unknown;
}

export interface Attachment {
  id: string;
  filename?: string;
  size?: number;
  mime?: string;
  kind?: 'image' | 'video' | 'file' | string;
  /** Path relatif, mis. /api/attachments/<id>/download (butuh ?token=). */
  download_url?: string;
  [key: string]: unknown;
}

export interface Message {
  id: string;
  channel_id?: string;
  sender_name?: string;
  sender_type?: string;
  sender_id?: string;
  /** Bila backend menyertakannya; kalau tidak, dicari dari daftar agent. */
  sender_avatar_url?: string | null;
  content?: string;
  attachments?: Attachment[];
  reply_to_id?: string | null;
  depth?: number;
  mentions?: unknown;
  created_at?: string;
  [key: string]: unknown;
}

export interface Site {
  slug: string;
  name?: string;
  /** Path relatif, mis. /sites/<slug>/ — gabungkan dengan base URL aktif. */
  url?: string;
  file_count?: number;
  total_size?: number;
  created_at?: string;
  [key: string]: unknown;
}

export interface TaskItem {
  id: string;
  title?: string;
  description?: string;
  priority?: string;
  status?: string;
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
  agent_ids?: string[];
  assignments?: TaskAssignment[];
  results?: TaskResult[];
  [key: string]: unknown;
}

export interface TaskAssignment {
  id?: string;
  agent_id?: string;
  agent_name?: string;
  status?: string;
  [key: string]: unknown;
}

export interface TaskResult {
  id?: string;
  agent_id?: string;
  agent_name?: string;
  author_name?: string;
  content?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface LogEntry {
  id: string;
  actor?: string;
  action?: string;
  detail?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface McpConnection {
  agent_id?: string;
  agent_name?: string;
  avatar_url?: string | null;
  last_seen_at?: string | null;
  connected_at?: string | null;
  status?: string;
  [key: string]: unknown;
}

export interface ServerSettings {
  max_depth?: number;
  rate_limit_per_min?: number;
  task_expiry_hours?: number;
  [key: string]: unknown;
}

export interface Dashboard {
  agents_total: number;
  agents_online: number;
  channels_total: number;
  messages_total: number;
  tasks_total: number;
  tasks_open: number;
  recent_messages: Message[];
  recent_tasks: TaskItem[];
}
