import { cleanBackendUrl, useStore } from '../store/useStore';
import { normalizeMessage, normalizeMessages } from './messages';
import type {
  Agent,
  Attachment,
  BackupImportSummary,
  BackupPreview,
  Channel,
  Dashboard,
  Health,
  LogEntry,
  McpConnection,
  Message,
  ServerSettings,
  Site,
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

/** fetch dengan timeout nyata (AbortController); timeout = error jujur. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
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
    res = await fetchWithTimeout(`${base()}${path}`, { ...init, headers }, 30000);
  } catch (e) {
    throw new ApiError(
      isAbort(e)
        ? `Backend di ${base()} tidak menjawab dalam 30 detik (timeout). Server mungkin mati atau jaringan lambat.`
        : `Tidak dapat menjangkau backend di ${base()}. Periksa URL rumah server dan pastikan server berjalan.`,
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

/**
 * Gabungkan path relatif backend (mis. /api/avatars/x.png, /sites/slug/)
 * dengan base URL aktif — berlaku sama untuk mode lokal .so maupun remote.
 * URL absolut http(s) dikembalikan apa adanya.
 */
export function resolveBackendUrl(pathOrUrl?: string | null): string | null {
  if (!pathOrUrl) return null;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${base()}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
}

/** URL unduh/preview lampiran; download butuh token admin sebagai query. */
export function attachmentUrl(att: Attachment): string {
  const raw = att.download_url ?? `/api/attachments/${encodeURIComponent(att.id)}/download`;
  const url = resolveBackendUrl(raw) ?? raw;
  const { adminToken } = useStore.getState();
  if (!adminToken) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(adminToken)}`;
}

/** URL publik situs hasil deploy dari base URL backend yang aktif. */
export function siteUrl(site: Site): string {
  return resolveBackendUrl(site.url ?? `/sites/${encodeURIComponent(site.slug)}/`) ?? '';
}

/** POST multipart/form-data; Content-Type dibiarkan browser yang mengisi boundary. */
async function postMultipart<T>(
  path: string,
  form: FormData,
  timeoutMs = 180000,
): Promise<T> {
  const { adminToken } = useStore.getState();
  const headers: Record<string, string> = {};
  if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
  let res: Response;
  try {
    // Unggahan file boleh lama: timeout longgar, backup boleh lebih lama.
    res = await fetchWithTimeout(
      `${base()}${path}`,
      { method: 'POST', headers, body: form },
      timeoutMs,
    );
  } catch (e) {
    throw new ApiError(
      isAbort(e)
        ? `Unggahan ke ${base()} timeout setelah ${Math.round(timeoutMs / 60000)} menit. Periksa jaringan dan ukuran file.`
        : `Tidak dapat menjangkau backend di ${base()}. Periksa URL rumah server dan pastikan server berjalan.`,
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
      `Unggahan gagal (HTTP ${res.status})`;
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

export interface ConnectionTestResult {
  health: Health;
  /** true = token diterima, false = ditolak, null = token belum diisi. */
  authOk: boolean | null;
  latencyMs: number;
}

/**
 * Tes koneksi NYATA ke alamat tujuan (bukan koneksi aktif): GET
 * /api/health lalu, bila token diisi, GET /api/auth/check — keduanya
 * dengan timeout. Melempar ApiError berbahasa jujur bila tidak
 * terjangkau/timeout/HTTP error. Token tidak pernah di-log/ditampilkan.
 */
export async function testConnection(
  backendUrl: string,
  adminToken: string,
  timeoutMs = 8000,
): Promise<ConnectionTestResult> {
  const target = cleanBackendUrl(backendUrl);
  const started = performance.now();
  let healthRes: Response;
  try {
    healthRes = await fetchWithTimeout(`${target}/api/health`, {}, timeoutMs);
  } catch (e) {
    throw new ApiError(
      isAbort(e)
        ? `${target} tidak menjawab dalam ${Math.round(timeoutMs / 1000)} detik (timeout). Server mungkin mati, URL salah, atau jaringan memblokir.`
        : `Tidak dapat menjangkau ${target}. Periksa URL, koneksi internet, dan pastikan server berjalan.`,
    );
  }
  const healthText = await healthRes.text();
  let health: Health | null = null;
  try {
    health = JSON.parse(healthText) as Health;
  } catch {
    health = null;
  }
  if (!healthRes.ok) {
    throw new ApiError(
      `Server di ${target} menjawab HTTP ${healthRes.status} pada /api/health — alamat ini mungkin bukan backend Muse Agent Hub.`,
      healthRes.status,
    );
  }
  if (!health || typeof health !== 'object') {
    throw new ApiError(
      `Jawaban /api/health dari ${target} bukan JSON backend Muse Agent Hub. Periksa URL-nya.`,
    );
  }
  const latencyMs = Math.round(performance.now() - started);

  let authOk: boolean | null = null;
  if (adminToken) {
    try {
      const authRes = await fetchWithTimeout(
        `${target}/api/auth/check`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
        timeoutMs,
      );
      authOk = authRes.ok;
    } catch (e) {
      throw new ApiError(
        isAbort(e)
          ? `Health check ${target} berhasil, tetapi pemeriksaan token timeout. Coba lagi.`
          : `Health check ${target} berhasil, tetapi pemeriksaan token gagal dijangkau.`,
      );
    }
  }
  return { health, authOk, latencyMs };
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
  createAgent: (body: {
    name: string;
    provider?: string;
    description?: string;
    avatar_url?: string;
  }) => post<{ agent?: Agent; token?: string }>('/api/agents', body),
  /** PATCH profil: description, avatar_url (https atau null untuk hapus), auto_reply. */
  updateAgent: (
    id: string,
    body: {
      name?: string;
      provider?: string;
      description?: string;
      avatar_url?: string | null;
      auto_reply?: boolean;
    },
  ) => patch<Json>(`/api/agents/${encodeURIComponent(id)}`, body),
  /** Upload file gambar avatar (multipart field "file") -> {avatar_url}. */
  async uploadAgentAvatar(id: string, file: File): Promise<{ avatar_url?: string }> {
    const form = new FormData();
    form.append('file', file);
    return postMultipart<{ avatar_url?: string }>(
      `/api/agents/${encodeURIComponent(id)}/avatar`,
      form,
    );
  },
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
  /** Kirim lampiran (multipart file + content/client_msg_id opsional) -> message view. */
  async sendAttachment(
    channelId: string,
    file: File,
    content?: string,
    clientMsgId?: string,
  ): Promise<{ message?: Message }> {
    const form = new FormData();
    form.append('file', file);
    if (content) form.append('content', content);
    if (clientMsgId) form.append('client_msg_id', clientMsgId);
    const res = await postMultipart<Message | { message?: Message }>(
      `/api/channels/${encodeURIComponent(channelId)}/attachments`,
      form,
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
    /** Nama lama dari halaman Tugas; diterjemahkan ke kontrak backend. */
    agent_ids?: string[];
    assigned_agent_ids?: string[];
  }) => {
    const { agent_ids, assigned_agent_ids, ...rest } = body;
    const assigned = assigned_agent_ids ?? agent_ids;
    return post<Json>('/api/tasks', {
      ...rest,
      ...(assigned?.length ? { assigned_agent_ids: assigned } : {}),
    });
  },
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

  // ---- Backup terenkripsi & migrasi antar rumah ----
  async exportBackup(
    passphrase: string,
  ): Promise<{ blob: Blob; filename: string }> {
    const { adminToken } = useStore.getState();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
    let res: Response;
    try {
      res = await fetchWithTimeout(
        `${base()}/api/backup/export`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ passphrase }),
        },
        600000,
      );
    } catch (e) {
      throw new ApiError(
        isAbort(e)
          ? `Export backup dari ${base()} timeout setelah 10 menit.`
          : `Tidak dapat menjangkau backend di ${base()} untuk export backup.`,
      );
    }
    if (!res.ok) {
      const text = await res.text();
      let message = `Export backup gagal (HTTP ${res.status})`;
      try {
        const data = JSON.parse(text) as Json;
        if (data.error) message = String(data.error);
      } catch {
        /* pakai pesan bawaan */
      }
      throw new ApiError(message, res.status);
    }
    const disposition = res.headers.get('content-disposition') ?? '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    return {
      blob: await res.blob(),
      filename: match?.[1] ?? 'muse-agent-hub-backup.hubbackup',
    };
  },
  async previewBackup(
    file: File,
    passphrase: string,
    mode: 'merge' | 'replace',
  ): Promise<BackupPreview> {
    const form = new FormData();
    form.append('file', file);
    form.append('passphrase', passphrase);
    form.append('mode', mode);
    const data = await postMultipart<{ preview?: BackupPreview }>(
      '/api/backup/preview',
      form,
      600000,
    );
    return data.preview ?? {};
  },
  async importBackup(
    file: File,
    passphrase: string,
    mode: 'merge' | 'replace',
  ): Promise<BackupImportSummary> {
    const form = new FormData();
    form.append('file', file);
    form.append('passphrase', passphrase);
    form.append('mode', mode);
    return postMultipart<BackupImportSummary>('/api/backup/import', form, 600000);
  },

  // ---- Deploy situs static ----
  async sites(): Promise<Site[]> {
    return normalizeList<Site>(await get('/api/sites'), 'sites');
  },
  /** Deploy zip/html (multipart file + name/slug opsional) -> {site}. */
  async deploySite(
    file: File,
    name?: string,
    slug?: string,
  ): Promise<{ site?: Site }> {
    const form = new FormData();
    form.append('file', file);
    if (name?.trim()) form.append('name', name.trim());
    if (slug?.trim()) form.append('slug', slug.trim());
    const res = await postMultipart<{ site?: Site } | Site>('/api/sites', form);
    const site = (res as { site?: Site })?.site ?? (res as Site);
    return site && site.slug ? { site } : {};
  },
  deleteSite: (slug: string) => del<Json>(`/api/sites/${encodeURIComponent(slug)}`),
};
