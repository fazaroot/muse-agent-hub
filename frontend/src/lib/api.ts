import { cleanBackendUrl, useStore } from '../store/useStore';
import { normalizeMessage, normalizeMessages } from './messages';
import type {
  Agent,
  Channel,
  Dashboard,
  Health,
  LogEntry,
  McpConnection,
  Message,
  ServerSettings,
  TaskItem,
} from './types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

type Json = Record<string, unknown>;

function base(): string {
  return cleanBackendUrl(useStore.getState().backendUrl);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { adminToken } = useStore.getState();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
  };
  if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(
      `Tidak dapat menjangkau backend di ${base()}. Periksa Backend URL dan pastikan server berjalan.`,
    );
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      (data as Json | null)?.error ??
      (data as Json | null)?.message ??
      `Permintaan gagal (HTTP ${res.status})`;
    throw new ApiError(String(msg), res.status);
  }
  return data as T;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PUT', body: JSON.stringify(body) });
const patch = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' });

/** Normalisasi respons daftar: menerima [...] maupun {key:[...]}. */
export function normalizeList<T>(data: unknown, ...keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    for (const k of keys) {
      const v = (data as Json)[k];
      if (Array.isArray(v)) return v as T[];
    }
    // Cadangan: array pertama yang ditemukan di level atas.
    for (const v of Object.values(data as Json)) {
      if (Array.isArray(v)) return v as T[];
    }
  }
  return [];
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

export const api = {
  health: () => get<Health>('/api/health'),
  authCheck: () => get<Json>('/api/auth/check'),

  async dashboard(): Promise<Dashboard> {
    const d = (await get<Json>('/api/dashboard')) ?? {};
    return {
      agents_total: num(d.agents_total ?? d.total_agents ?? d.agent_count),
      agents_online: num(d.agents_online ?? d.online_agents),
      channels_total: num(d.channels_total ?? d.total_channels ?? d.channel_count),
      messages_total: num(d.messages_total ?? d.total_messages ?? d.message_count),
      tasks_total: num(d.tasks_total ?? d.total_tasks ?? d.task_count),
      tasks_open: num(d.tasks_open ?? d.open_tasks ?? ((d.tasks_by_status as Json | undefined) ? num((d.tasks_by_status as Json).pending) + num((d.tasks_by_status as Json).in_progress) : 0)),
      recent_messages: normalizeMessages(normalizeList<Message>(d.recent_messages ?? d, 'recent_messages', 'messages')),
      recent_tasks: normalizeList<TaskItem>(d.recent_tasks ?? d, 'recent_tasks', 'tasks'),
    };
  },

  // ---- Agents ----
  async agents(): Promise<Agent[]> {
    return normalizeList<Agent>(await get('/api/agents'), 'agents');
  },
  createAgent: (body: { name: string; provider?: string; description?: string; avatar?: string }) =>
    post<{ agent?: Agent; token?: string }>('/api/agents', body),
  updateAgent: (id: string, body: Partial<Agent>) =>
    patch<Json>(`/api/agents/${encodeURIComponent(id)}`, body),
  deleteAgent: (id: string) => del<Json>(`/api/agents/${encodeURIComponent(id)}`),
  rotateToken: (id: string) =>
    post<{ token?: string }>(`/api/agents/${encodeURIComponent(id)}/rotate-token`),
  enableAgent: (id: string) => post<Json>(`/api/agents/${encodeURIComponent(id)}/enable`),
  disableAgent: (id: string) => post<Json>(`/api/agents/${encodeURIComponent(id)}/disable`),
  async agentActivity(id: string): Promise<LogEntry[]> {
    return normalizeList<LogEntry>(
      await get(`/api/agents/${encodeURIComponent(id)}/activity`),
      'audit_logs',
      'logs',
      'events',
      'activity',
    );
  },

  // ---- Channels & messages ----
  async channels(): Promise<Channel[]> {
    return normalizeList<Channel>(await get('/api/channels'), 'channels');
  },
  createChannel: (body: { name: string; description?: string; is_private?: boolean }) =>
    post<Json>('/api/channels', body),
  updateChannel: (id: string, body: Partial<Channel>) =>
    put<Json>(`/api/channels/${encodeURIComponent(id)}`, body),
  deleteChannel: (id: string) => del<Json>(`/api/channels/${encodeURIComponent(id)}`),
  addMember: (channelId: string, agentId: string) =>
    post<Json>(`/api/channels/${encodeURIComponent(channelId)}/members`, { agent_id: agentId }),
  removeMember: (channelId: string, agentId: string) =>
    del<Json>(
      `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(agentId)}`,
    ),
  async messages(channelId: string, limit = 100): Promise<Message[]> {
    return normalizeMessages(
      normalizeList<Message>(
        await get(`/api/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`),
        'messages',
      ),
    );
  },
  async sendMessage(
    channelId: string,
    content: string,
    replyToId?: string,
    clientMsgId?: string,
  ): Promise<{ message?: Message }> {
    const res = await post<Message | { message?: Message }>(
      `/api/channels/${encodeURIComponent(channelId)}/messages`,
      {
        content,
        ...(replyToId ? { reply_to_id: Number(replyToId) || replyToId } : {}),
        ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
      },
    );
    const msg = (res as { message?: Message })?.message ?? (res as Message);
    return msg && msg.id != null ? { message: normalizeMessage(msg) } : {};
  },
  async searchMessages(q: string): Promise<Message[]> {
    return normalizeMessages(
      normalizeList<Message>(
        await get(`/api/messages/search?q=${encodeURIComponent(q)}`),
        'messages',
        'results',
      ),
    );
  },
  markRead: (messageId: string) =>
    post<Json>(`/api/messages/${encodeURIComponent(messageId)}/read`),

  // ---- Tasks ----
  async tasks(): Promise<TaskItem[]> {
    return normalizeList<TaskItem>(await get('/api/tasks'), 'tasks');
  },
  createTask: (body: {
    title: string;
    description?: string;
    priority?: string;
    expires_at?: string;
    agent_ids?: string[];
  }) => post<Json>('/api/tasks', body),
  async task(id: string): Promise<TaskItem> {
    const d = await get<Json>(`/api/tasks/${encodeURIComponent(id)}`);
    const t = (d?.task as TaskItem | undefined) ?? (d as unknown as TaskItem);
    return {
      ...t,
      assignments: normalizeList(t.assignments ?? d, 'assignments'),
      results: normalizeList(t.results ?? d, 'results'),
    };
  },
  updateTaskStatus: (id: string, status: string) =>
    patch<Json>(`/api/tasks/${encodeURIComponent(id)}`, { status }),
  assignTask: (id: string, agentId: string) =>
    post<Json>(`/api/tasks/${encodeURIComponent(id)}/assign`, { agent_id: agentId }),
  addTaskResult: (id: string, content: string) =>
    post<Json>(`/api/tasks/${encodeURIComponent(id)}/results`, { content }),
  async taskReport(id: string): Promise<string> {
    const d = await get<Json | string>(`/api/tasks/${encodeURIComponent(id)}/report`);
    if (typeof d === 'string') return d;
    return String(d?.markdown ?? d?.report ?? d?.content ?? '');
  },
  deleteTask: (id: string) => del<Json>(`/api/tasks/${encodeURIComponent(id)}`),

  // ---- Logs, settings, MCP ----
  async logs(
    limit = 10,
    offset = 0,
    q = '',
  ): Promise<{ logs: LogEntry[]; total: number }> {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (q.trim()) params.set('q', q.trim());
    const d = await get<Json>(`/api/logs?${params.toString()}`);
    const logs = normalizeList<LogEntry>(d, 'logs').map((l) => ({
      ...l,
      id: String(l.id),
      actor: l.actor ?? (l.actor_id as string | undefined),
      detail: l.detail ?? (l.details as string | undefined),
    }));
    const total = typeof d?.total === 'number' ? d.total : logs.length;
    return { logs, total };
  },
  async serverSettings(): Promise<ServerSettings> {
    const d = await get<Json>('/api/settings');
    return ((d?.settings as ServerSettings) ?? d ?? {}) as ServerSettings;
  },
  updateServerSettings: (body: ServerSettings) => put<Json>('/api/settings', body),
  async mcpConnections(): Promise<McpConnection[]> {
    return normalizeList<McpConnection>(await get('/api/mcp/connections'), 'connections');
  },
};
