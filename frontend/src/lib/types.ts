// Tipe mengikuti API contract backend; semua field selain id bersifat
// opsional agar klien toleran terhadap variasi respons backend.

export interface Health {
  status?: string;
  version?: string;
  [key: string]: unknown;
}

export interface Agent {
  id: string;
  name?: string;
  provider?: string;
  description?: string;
  avatar?: string;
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

export interface Message {
  id: string;
  channel_id?: string;
  sender_name?: string;
  sender_type?: string;
  sender_id?: string;
  content?: string;
  reply_to_id?: string | null;
  depth?: number;
  mentions?: unknown;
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
