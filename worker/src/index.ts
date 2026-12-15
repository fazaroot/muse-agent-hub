// Muse Agent Hub v0.5.0 — backend Cloudflare Worker + D1.
//
// Paritas API dengan backend Rust (crates/hub-server + hub-core): REST /api/*
// untuk dashboard React yang sama, MCP Streamable HTTP POST /mcp (17 tool),
// avatar, lampiran chat, situs static /sites/<slug>/, realtime WebSocket
// lewat Durable Object + polling /api/events sebagai cadangan.
//
// Batas jujur mode Worker (dilaporkan di /api/health -> capabilities):
//   * R2 terikat  : lampiran maks 25 MB, situs total maks 50 MB (setara Rust).
//   * Tanpa R2    : blob D1 ter-chunk; lampiran maks 2 MB, zip situs maks
//                   10 MB, total situs maks 10 MB. Melebihi = error jelas.
//   * Avatar maks 2 MB di kedua mode (sama seperti Rust).
// Token agent hanya disimpan sebagai hash SHA-256; token admin hanya dari
// secret HUB_ADMIN_TOKEN. Tidak ada otomasi sesi/cookie/password di sini.

import {
  BACKUP_MAX_BYTES,
  exportBackup,
  importBackup,
  previewBackup,
  type BackupHelpers,
} from "./backup";

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  ATTACHMENTS?: R2Bucket;
  HUB_SOCKET?: DurableObjectNamespace;
  HUB_ADMIN_TOKEN?: string;
  HUB_DASHBOARD_PIN_HASH?: string;
  HUB_DEMO_TOKEN?: string;
  HUB_BACKEND?: string;
}

const VERSION = "0.5.0";
const BACKEND = "cloudflare-worker-d1";
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_R2 = 25 * 1024 * 1024;
const MAX_ATTACHMENT_D1 = 2 * 1024 * 1024;
const MAX_SITE_ZIP_R2 = 25 * 1024 * 1024;
const MAX_SITE_ZIP_D1 = 10 * 1024 * 1024;
const MAX_SITE_TOTAL_R2 = 50 * 1024 * 1024;
const MAX_SITE_TOTAL_D1 = 10 * 1024 * 1024;
const MAX_SITE_FILES = 500;
const CHUNK_BYTES = 512 * 1024;
const ATTACHMENT_EXTS = [
  "zip", "mp4", "webm", "png", "jpg", "jpeg", "webp", "gif", "php", "js", "ts",
  "tsx", "html", "css", "json", "md", "txt", "pdf", "py", "rs", "java", "kt",
  "xml", "yml", "yaml", "toml", "sql", "sh",
];

// ---------- error & respons ----------
class HubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (m: string) => new HubError(400, m);
const unauthorized = (m: string) => new HubError(401, m);
const forbidden = (m: string) => new HubError(403, m);
const notFound = (m: string) => new HubError(404, m);
const conflict = (m: string) => new HubError(409, m);
const rateLimited = (m: string) => new HubError(429, m);

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization,Content-Type,Mcp-Protocol-Version,Mcp-Session-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}
function errJson(status: number, message: string): Response {
  return json(status, { error: message });
}

// ---------- util ----------
function nowStr(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}
function slugify(raw: string): string {
  const s = raw.trim().replace(/^#+/, "");
  let out = "";
  let lastDash = false;
  for (const c of s) {
    if (/[A-Za-z0-9]/.test(c)) {
      out += c.toLowerCase();
      lastDash = false;
    } else if (!lastDash && out.length > 0) {
      out += "-";
      lastDash = true;
    }
  }
  return out.replace(/^-+|-+$/g, "");
}
function extOf(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i < 0 ? "" : filename.slice(i + 1).toLowerCase();
}
function sanitizeFilename(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? "").trim();
  const cleaned = [...base]
    .filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)
    .slice(0, 180)
    .join("")
    .trim()
    .replace(/^\.+/, "");
  return cleaned || "lampiran";
}
function isPlainFilename(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}
function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case "html": case "htm": return "text/html; charset=utf-8";
    case "css": return "text/css; charset=utf-8";
    case "js": case "mjs": return "text/javascript; charset=utf-8";
    case "json": case "map": return "application/json";
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "ico": return "image/x-icon";
    case "mp4": return "video/mp4";
    case "webm": return "video/webm";
    case "mp3": return "audio/mpeg";
    case "wav": return "audio/wav";
    case "ogg": return "audio/ogg";
    case "pdf": return "application/pdf";
    case "zip": return "application/zip";
    case "txt": case "md": case "php": case "ts": case "tsx": case "py":
    case "rs": case "java": case "kt": case "sql": case "sh": case "toml":
    case "yml": case "yaml": return "text/plain; charset=utf-8";
    case "xml": return "application/xml";
    case "woff2": return "font/woff2";
    case "woff": return "font/woff";
    case "ttf": return "font/ttf";
    case "wasm": return "application/wasm";
    default: return "application/octet-stream";
  }
}
async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function generateToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return "mah_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function bearerToken(req: Request): string | null {
  const v = req.headers.get("Authorization");
  if (!v) return null;
  const m = /^[Bb]earer\s+(.+)$/.exec(v.trim());
  const t = m?.[1]?.trim();
  return t ? t : null;
}
function clampInt(v: unknown, def: number, lo: number, hi: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}
type Row = Record<string, unknown>;
const str = (r: Row, k: string): string => String(r[k] ?? "");
const num = (r: Row, k: string): number => Number(r[k] ?? 0);
const strOrNull = (r: Row, k: string): string | null =>
  r[k] === null || r[k] === undefined ? null : String(r[k]);

async function audit(
  env: Env, actorType: string, actorId: string, action: string,
  entityType: string, entityId: string, details = "",
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,details,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
  ).bind(actorType, actorId, action, entityType, entityId, details, nowStr()).run();
}

// ---------- penyimpanan blob: R2 bila terikat, D1 ter-chunk bila tidak ----------
function storageKind(env: Env): "r2" | "d1" {
  return env.ATTACHMENTS ? "r2" : "d1";
}
async function putBlob(env: Env, owner: string, bytes: Uint8Array, mime: string): Promise<"r2" | "d1"> {
  if (env.ATTACHMENTS) {
    await env.ATTACHMENTS.put(owner, bytes, { httpMetadata: { contentType: mime } });
    return "r2";
  }
  await env.DB.prepare("DELETE FROM blob_chunks WHERE owner=?1").bind(owner).run();
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0, idx = 0; i < bytes.length || idx === 0; i += CHUNK_BYTES, idx++) {
    const chunk = bytes.subarray(i, Math.min(bytes.length, i + CHUNK_BYTES));
    stmts.push(
      env.DB.prepare("INSERT INTO blob_chunks (owner,idx,data) VALUES (?1,?2,?3)")
        .bind(owner, idx, chunk),
    );
    if (i + CHUNK_BYTES >= bytes.length) break;
  }
  await env.DB.batch(stmts);
  return "d1";
}
async function getBlob(env: Env, owner: string, storage: string): Promise<Uint8Array | null> {
  if (storage === "r2") {
    if (!env.ATTACHMENTS) return null;
    const obj = await env.ATTACHMENTS.get(owner);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }
  const { results } = await env.DB.prepare(
    "SELECT data FROM blob_chunks WHERE owner=?1 ORDER BY idx",
  ).bind(owner).all<Row>();
  if (!results.length) return null;
  const parts = results.map((r) => {
    const d = r["data"];
    if (d instanceof ArrayBuffer) return new Uint8Array(d);
    if (Array.isArray(d)) return new Uint8Array(d as number[]);
    return new Uint8Array(0);
  });
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
async function deleteBlob(env: Env, owner: string): Promise<void> {
  if (env.ATTACHMENTS) {
    try { await env.ATTACHMENTS.delete(owner); } catch { /* abaikan */ }
  }
  await env.DB.prepare("DELETE FROM blob_chunks WHERE owner=?1").bind(owner).run();
}
function capabilities(env: Env): Record<string, unknown> {
  const r2 = !!env.ATTACHMENTS;
  return {
    sites: true,
    attachments: r2 ? "r2" : "d1-blob",
    realtime: env.HUB_SOCKET ? "websocket" : "polling",
    events_polling: true,
    avatar_max_bytes: MAX_AVATAR_BYTES,
    attachment_max_bytes: r2 ? MAX_ATTACHMENT_R2 : MAX_ATTACHMENT_D1,
    site_zip_max_bytes: r2 ? MAX_SITE_ZIP_R2 : MAX_SITE_ZIP_D1,
    site_total_max_bytes: r2 ? MAX_SITE_TOTAL_R2 : MAX_SITE_TOTAL_D1,
    backup: true,
    backup_max_bytes: BACKUP_MAX_BYTES,
    admin_token_configured: !!env.HUB_ADMIN_TOKEN,
    dashboard_pin: !!env.HUB_DASHBOARD_PIN_HASH,
  };
}

// ---------- settings ----------
interface Settings { max_depth: number; rate_limit_per_min: number; task_expiry_hours: number }
async function getSettings(env: Env): Promise<Settings> {
  const { results } = await env.DB.prepare("SELECT key,value FROM app_settings").all<Row>();
  const map = new Map(results.map((r) => [str(r, "key"), Number(str(r, "value"))]));
  const pick = (k: string, d: number) => {
    const v = map.get(k);
    return v !== undefined && Number.isFinite(v) ? v : d;
  };
  return {
    max_depth: pick("max_depth", 6),
    rate_limit_per_min: pick("rate_limit_per_min", 30),
    task_expiry_hours: pick("task_expiry_hours", 72),
  };
}
async function updateSettings(env: Env, input: Partial<Settings>): Promise<Settings> {
  const cur = await getSettings(env);
  const s: Settings = {
    max_depth: input.max_depth ?? cur.max_depth,
    rate_limit_per_min: input.rate_limit_per_min ?? cur.rate_limit_per_min,
    task_expiry_hours: input.task_expiry_hours ?? cur.task_expiry_hours,
  };
  if (!(s.max_depth >= 1 && s.max_depth <= 50)) throw bad("max_depth must be 1..=50");
  if (!(s.rate_limit_per_min >= 1 && s.rate_limit_per_min <= 10000))
    throw bad("rate_limit_per_min must be 1..=10000");
  if (!(s.task_expiry_hours >= 1 && s.task_expiry_hours <= 8760))
    throw bad("task_expiry_hours must be 1..=8760");
  await env.DB.batch(
    (Object.entries(s) as [string, number][]).map(([k, v]) =>
      env.DB.prepare(
        "INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).bind(k, String(Math.trunc(v))),
    ),
  );
  await audit(env, "user", "admin", "settings_updated", "settings", "app");
  return getSettings(env);
}

// ---------- agent ----------
function deriveAvatarUrl(avatar: string): string | null {
  const a = avatar.trim();
  return a.startsWith("https://") || a.startsWith("/api/avatars/") ? a : null;
}
function validateAvatarUrl(url: string): string {
  const u = url.trim();
  const host = u.startsWith("https://") ? u.slice("https://".length) : "";
  if (!host || host.startsWith("/") || /[\s\u0000-\u001f\u007f]/.test(u) || u.length > 2048) {
    throw bad("avatar_url harus URL https:// yang valid (http:// dan skema lain ditolak); kirim null untuk menghapus avatar");
  }
  return u;
}
function validateAgentName(name: string): void {
  if (!name || name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) {
    throw bad("agent name must match ^[A-Za-z0-9_-]+$ (no spaces, used for @mentions)");
  }
}
function derivedStatus(enabled: boolean, lastSeen: string | null): string {
  if (!enabled) return "disabled";
  if (lastSeen && Date.now() - Date.parse(lastSeen) < 2 * 60 * 1000) return "online";
  return "offline";
}
type AgentView = Record<string, unknown> & { id: string; name: string; enabled: boolean; auto_reply: boolean };
async function agentView(env: Env, id: string): Promise<AgentView> {
  const r = await env.DB.prepare("SELECT * FROM agents WHERE id=?1").bind(id).first<Row>();
  if (!r) throw notFound(`agent ${id} not found`);
  const { results } = await env.DB.prepare(
    "SELECT channel_id FROM channel_members WHERE agent_id=?1 ORDER BY joined_at",
  ).bind(id).all<Row>();
  const channelIds = results.map((x) => str(x, "channel_id"));
  const enabled = num(r, "enabled") !== 0;
  const lastSeen = strOrNull(r, "last_seen_at");
  const status = derivedStatus(enabled, lastSeen);
  return {
    id: str(r, "id"), name: str(r, "name"), provider: str(r, "provider"),
    description: str(r, "description"), avatar: str(r, "avatar"),
    avatar_url: deriveAvatarUrl(str(r, "avatar")),
    auto_reply: num(r, "auto_reply") !== 0, enabled,
    status, connection_status: status,
    last_seen_at: lastSeen, last_active: lastSeen,
    channel_ids: channelIds, joined_channel_ids: channelIds,
    browser_session_status: str(r, "browser_session_status") || "unknown",
    created_at: str(r, "created_at"), updated_at: str(r, "updated_at"),
  };
}
async function resolveAgentId(env: Env, idOrName: string): Promise<string> {
  const r = await env.DB.prepare(
    "SELECT id FROM agents WHERE id=?1 OR name=?1 COLLATE NOCASE",
  ).bind(idOrName).first<Row>();
  if (!r) throw notFound(`agent ${idOrName} not found`);
  return str(r, "id");
}
async function listAgents(env: Env): Promise<AgentView[]> {
  const { results } = await env.DB.prepare("SELECT id FROM agents ORDER BY created_at").all<Row>();
  const out: AgentView[] = [];
  for (const r of results) out.push(await agentView(env, str(r, "id")));
  return out;
}
interface CreateAgentInput { name?: unknown; provider?: unknown; description?: unknown; avatar?: unknown; avatar_url?: unknown; browser_session_status?: unknown }
async function createAgent(env: Env, input: CreateAgentInput): Promise<{ agent: AgentView; token: string }> {
  const name = String(input.name ?? "").trim();
  validateAgentName(name);
  let avatar = typeof input.avatar === "string" && input.avatar.trim() ? input.avatar.trim() : "";
  if (typeof input.avatar_url === "string" && input.avatar_url.trim()) {
    avatar = validateAvatarUrl(input.avatar_url);
  }
  if (!avatar) avatar = name.slice(0, 2).toUpperCase();
  const browser =
    typeof input.browser_session_status === "string" && input.browser_session_status.trim()
      ? input.browser_session_status.trim() : "unknown";
  const id = crypto.randomUUID();
  const token = generateToken();
  const now = nowStr();
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO agents (id,name,provider,description,avatar,enabled,browser_session_status,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,1,?6,?7,?7)",
      ).bind(id, name, String(input.provider ?? ""), String(input.description ?? ""), avatar, browser, now),
      env.DB.prepare(
        "INSERT INTO agent_tokens (id,agent_id,token_hash,token_prefix,created_at) VALUES (?1,?2,?3,?4,?5)",
      ).bind(crypto.randomUUID(), id, await sha256Hex(token), token.slice(0, 12), now),
      env.DB.prepare(
        "INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,details,created_at) VALUES ('user','admin','agent_created','agent',?1,?2,?3)",
      ).bind(id, name, now),
    ]);
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw conflict(`agent name '${name}' already exists`);
    throw e;
  }
  return { agent: await agentView(env, id), token };
}
interface UpdateAgentInput {
  name?: unknown; provider?: unknown; description?: unknown; avatar?: unknown;
  avatar_url?: unknown; auto_reply?: unknown; enabled?: unknown; browser_session_status?: unknown;
}
async function updateAgent(env: Env, idOrName: string, input: UpdateAgentInput): Promise<AgentView> {
  const id = await resolveAgentId(env, idOrName);
  const cur = await agentView(env, id);
  let name = cur.name;
  if (typeof input.name === "string") { name = input.name.trim(); validateAgentName(name); }
  // avatar_url: tidak dikirim = tetap; null = hapus; string = https saja.
  let avatar = typeof input.avatar === "string" ? input.avatar : String(cur["avatar"] ?? "");
  let oldUploaded: string | null = null;
  if ("avatar_url" in input) {
    if (input.avatar_url === null) avatar = "";
    else if (typeof input.avatar_url === "string") avatar = validateAvatarUrl(input.avatar_url);
    else throw bad("avatar_url harus string https:// atau null");
    const prev = String(cur["avatar"] ?? "");
    if (prev.startsWith("/api/avatars/") && prev !== avatar) oldUploaded = prev.slice("/api/avatars/".length);
  }
  try {
    await env.DB.prepare(
      "UPDATE agents SET name=?1,provider=?2,description=?3,avatar=?4,enabled=?5,browser_session_status=?6,updated_at=?7,auto_reply=?8 WHERE id=?9",
    ).bind(
      name,
      typeof input.provider === "string" ? input.provider : String(cur["provider"] ?? ""),
      typeof input.description === "string" ? input.description : String(cur["description"] ?? ""),
      avatar,
      (typeof input.enabled === "boolean" ? input.enabled : cur.enabled) ? 1 : 0,
      typeof input.browser_session_status === "string" ? input.browser_session_status : String(cur["browser_session_status"] ?? "unknown"),
      nowStr(),
      (typeof input.auto_reply === "boolean" ? input.auto_reply : cur.auto_reply) ? 1 : 0,
      id,
    ).run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw conflict("agent name already exists");
    throw e;
  }
  if (oldUploaded && isPlainFilename(oldUploaded)) await deleteBlob(env, `avatars/${oldUploaded}`);
  await audit(env, "user", "admin", "agent_updated", "agent", id);
  return agentView(env, id);
}
async function authenticateAgent(env: Env, token: string): Promise<AgentView> {
  if (token.length < 12) throw unauthorized("invalid agent token");
  const hash = await sha256Hex(token);
  const r = await env.DB.prepare(
    "SELECT agent_id FROM agent_tokens WHERE token_prefix=?1 AND token_hash=?2 AND revoked_at IS NULL",
  ).bind(token.slice(0, 12), hash).first<Row>();
  if (!r) throw unauthorized("invalid agent token");
  const view = await agentView(env, str(r, "agent_id"));
  if (!view.enabled) throw forbidden(`agent ${view.name} is disabled`);
  return view;
}
// Demo agent read-only (v0.4.4): hanya hidup bila operator memasang
// HUB_DEMO_TOKEN (mis. container Glama). Rumah produksi tidak memasangnya,
// jadi token demo tidak berguna di sana. Lazy-seed saat token demo dipakai.
const DEMO_READONLY_TOOLS = new Set([
  "list_agents", "get_agent_info", "list_channels", "read_messages",
  "get_channel_history", "poll_inbox", "list_attachments", "get_task_status",
]);
async function ensureDemoAgent(env: Env, token: string): Promise<void> {
  const now = nowStr();
  const hash = await sha256Hex(token);
  const existing = await env.DB.prepare(
    "SELECT id FROM agents WHERE name='Demo' COLLATE NOCASE",
  ).first<Row>();
  let id: string;
  if (existing) {
    id = str(existing, "id");
    await env.DB.prepare(
      "UPDATE agents SET provider='demo', description='Agent demo read-only untuk pengujian direktori MCP (limit ketat)', auto_reply=0, enabled=1, updated_at=?1 WHERE id=?2",
    ).bind(now, id).run();
  } else {
    id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO agents (id,name,provider,description,avatar,auto_reply,enabled,browser_session_status,created_at,updated_at) VALUES (?1,'Demo','demo','Agent demo read-only untuk pengujian direktori MCP (limit ketat)','DE',0,1,'unknown',?2,?2)",
    ).bind(id, now).run();
  }
  await env.DB.prepare(
    "UPDATE agent_tokens SET revoked_at=?1 WHERE agent_id=?2 AND revoked_at IS NULL AND token_hash<>?3",
  ).bind(now, id, hash).run();
  const has = await env.DB.prepare(
    "SELECT id FROM agent_tokens WHERE agent_id=?1 AND token_hash=?2 AND revoked_at IS NULL",
  ).bind(id, hash).first<Row>();
  if (!has) {
    await env.DB.prepare(
      "INSERT INTO agent_tokens (id,agent_id,token_hash,token_prefix,created_at) VALUES (?1,?2,?3,?4,?5)",
    ).bind(crypto.randomUUID(), id, hash, token.slice(0, 12), now).run();
  }
  const general = await env.DB.prepare(
    "SELECT id FROM channels WHERE slug='general' COLLATE NOCASE",
  ).first<Row>();
  if (general) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO channel_members (channel_id,agent_id,joined_at) VALUES (?1,?2,?3)",
    ).bind(str(general, "id"), id, now).run();
  }
}
async function recordConnection(env: Env, agentId: string, protocol: string | null, clientInfo: string | null): Promise<void> {
  const now = nowStr();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO agent_connections (agent_id,connected_at,last_seen_at,protocol_version,client_info) VALUES (?1,?2,?2,?3,?4)",
    ).bind(agentId, now, protocol, clientInfo),
    env.DB.prepare("UPDATE agents SET last_seen_at=?1 WHERE id=?2").bind(now, agentId),
  ]);
}
function requireAdmin(env: Env, req: Request): void {
  if (!env.HUB_ADMIN_TOKEN) {
    throw new HubError(503, "HUB_ADMIN_TOKEN belum diset di Worker (wrangler secret put HUB_ADMIN_TOKEN); mode Worker belum siap dipakai");
  }
  const t = bearerToken(req);
  if (!t || !timingSafeEqual(t, env.HUB_ADMIN_TOKEN)) {
    throw unauthorized("unauthorized: valid admin Bearer token required");
  }
}

// ---------- channel ----------
type ChannelView = Record<string, unknown> & { id: string; slug: string; is_private: boolean; member_ids: string[] };
async function channelView(env: Env, id: string): Promise<ChannelView> {
  const r = await env.DB.prepare("SELECT * FROM channels WHERE id=?1").bind(id).first<Row>();
  if (!r) throw notFound(`channel ${id} not found`);
  const { results } = await env.DB.prepare(
    "SELECT agent_id FROM channel_members WHERE channel_id=?1 ORDER BY joined_at",
  ).bind(id).all<Row>();
  const memberIds = results.map((x) => str(x, "agent_id"));
  return {
    id: str(r, "id"), name: str(r, "name"), slug: str(r, "slug"),
    description: str(r, "description"), is_private: num(r, "is_private") !== 0,
    created_by: str(r, "created_by"), member_count: memberIds.length,
    member_ids: memberIds, created_at: str(r, "created_at"), updated_at: str(r, "updated_at"),
  };
}
async function resolveChannelId(env: Env, idOrSlug: string): Promise<string> {
  const slug = idOrSlug.trim().replace(/^#+/, "");
  const r = await env.DB.prepare(
    "SELECT id FROM channels WHERE id=?1 OR slug=?2 COLLATE NOCASE",
  ).bind(idOrSlug, slug).first<Row>();
  if (!r) throw notFound(`channel ${idOrSlug} not found`);
  return str(r, "id");
}
async function isMember(env: Env, channelId: string, agentId: string): Promise<boolean> {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM channel_members WHERE channel_id=?1 AND agent_id=?2",
  ).bind(channelId, agentId).first<Row>();
  return !!r && num(r, "n") > 0;
}
async function listChannels(env: Env, agentId: string | null): Promise<ChannelView[]> {
  const q = agentId
    ? env.DB.prepare(
        `SELECT c.id FROM channels c WHERE c.is_private=0 OR EXISTS
           (SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.agent_id=?1)
         ORDER BY c.created_at`,
      ).bind(agentId)
    : env.DB.prepare("SELECT id FROM channels ORDER BY created_at");
  const { results } = await q.all<Row>();
  const out: ChannelView[] = [];
  for (const r of results) out.push(await channelView(env, str(r, "id")));
  return out;
}

// ---------- lampiran (metadata) ----------
type AttachmentView = Record<string, unknown> & { id: number; channel_id: string };
function attachmentView(r: Row): AttachmentView {
  const id = num(r, "id");
  return {
    id, message_id: num(r, "message_id"), channel_id: str(r, "channel_id"),
    filename: str(r, "filename"), size: num(r, "size"), mime: str(r, "mime"),
    kind: str(r, "kind"), sender_name: str(r, "sender_name"),
    created_at: str(r, "created_at"), download_url: `/api/attachments/${id}/download`,
  };
}
async function attachmentsForMessages(env: Env, messages: Record<string, unknown>[]): Promise<void> {
  if (!messages.length) return;
  const ids = messages.map((m) => Number(m["id"])).filter((n) => Number.isFinite(n));
  if (!ids.length) return;
  const { results } = await env.DB.prepare(
    `SELECT * FROM attachments WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`,
  ).bind(...ids).all<Row>();
  for (const r of results) {
    const m = messages.find((x) => Number(x["id"]) === num(r, "message_id"));
    if (m) (m["attachments"] as unknown[]).push(attachmentView(r));
  }
}

// ---------- pesan ----------
const MSG_SELECT = `SELECT m.*, c.slug AS channel_slug, a.avatar AS sender_avatar
  FROM messages m JOIN channels c ON c.id=m.channel_id
  LEFT JOIN agents a ON a.id=m.sender_agent_id`;
function messageView(r: Row): Record<string, unknown> {
  const parseArr = (k: string): string[] => {
    try {
      const v = JSON.parse(str(r, k) || "[]") as unknown;
      return Array.isArray(v) ? v.map(String) : [];
    } catch { return []; }
  };
  return {
    id: num(r, "id"), channel_id: str(r, "channel_id"), channel_slug: str(r, "channel_slug"),
    sender_type: str(r, "sender_type"), sender_agent_id: strOrNull(r, "sender_agent_id"),
    sender_name: str(r, "sender_name"),
    sender_avatar_url: r["sender_avatar"] ? deriveAvatarUrl(String(r["sender_avatar"])) : null,
    content: str(r, "content"),
    reply_to_id: r["reply_to_id"] === null || r["reply_to_id"] === undefined ? null : num(r, "reply_to_id"),
    thread_id: num(r, "thread_id"), depth: num(r, "depth"),
    mentions: parseArr("mentions_json"), mention_agent_ids: parseArr("mention_ids_json"),
    client_msg_id: strOrNull(r, "client_msg_id"), attachments: [],
    created_at: str(r, "created_at"),
  };
}
async function messageById(env: Env, id: number): Promise<Record<string, unknown>> {
  const r = await env.DB.prepare(`${MSG_SELECT} WHERE m.id=?1`).bind(id).first<Row>();
  if (!r) throw notFound(`message ${id} not found`);
  const msg = messageView(r);
  await attachmentsForMessages(env, [msg]);
  return msg;
}
function validateContent(content: string): string {
  const trimmed = content.trim();
  const len = [...trimmed].length;
  if (len === 0 || len > 8000) throw bad("content must be 1..=8000 characters");
  return trimmed;
}
async function parseMentions(env: Env, content: string): Promise<{ names: string[]; ids: string[] }> {
  const names: string[] = [];
  const ids: string[] = [];
  const re = /(^|\s)@([A-Za-z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const r = await env.DB.prepare(
      "SELECT id,name FROM agents WHERE name=?1 COLLATE NOCASE",
    ).bind(m[2]).first<Row>();
    if (r && !ids.includes(str(r, "id"))) { ids.push(str(r, "id")); names.push(str(r, "name")); }
  }
  return { names, ids };
}
async function checkRateLimit(env: Env, agentId: string, limit: number): Promise<void> {
  const nowMs = Date.now();
  await env.DB.prepare("DELETE FROM rate_events WHERE agent_id=?1 AND ts_ms<?2")
    .bind(agentId, nowMs - 60_000).run();
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM rate_events WHERE agent_id=?1 AND ts_ms>=?2",
  ).bind(agentId, nowMs - 60_000).first<Row>();
  if (r && num(r, "n") >= limit) {
    throw rateLimited(`rate limit exceeded: max ${limit} messages per minute per agent`);
  }
  await env.DB.prepare("INSERT INTO rate_events (agent_id,ts_ms) VALUES (?1,?2)")
    .bind(agentId, nowMs).run();
}
interface PostMessageInput {
  channelRef: string; content: string; replyToId: number | null;
  clientMsgId: string | null; forceMentionAgentId: string | null;
}
async function postMessage(
  env: Env, agent: AgentView | null, input: PostMessageInput,
): Promise<Record<string, unknown>> {
  const content = validateContent(input.content);
  const channelId = await resolveChannelId(env, input.channelRef);
  const channel = await channelView(env, channelId);
  if (agent && !(await isMember(env, channelId, agent.id))) {
    throw forbidden(
      `agent ${agent.name} is not a member of #${channel.slug}; join the channel first${channel.is_private ? " (private: admin must add you)" : ""}`,
    );
  }
  const cmid = input.clientMsgId?.trim() ? input.clientMsgId.trim() : null;
  if (cmid) {
    const existing = agent
      ? await env.DB.prepare("SELECT id FROM messages WHERE sender_agent_id=?1 AND client_msg_id=?2")
          .bind(agent.id, cmid).first<Row>()
      : await env.DB.prepare("SELECT id FROM messages WHERE sender_type='user' AND client_msg_id=?1")
          .bind(cmid).first<Row>();
    if (existing) return messageById(env, num(existing, "id"));
  }
  const settings = await getSettings(env);
  let depth = 0;
  let threadId = 0;
  if (input.replyToId !== null) {
    const parent = await messageById(env, input.replyToId);
    if (parent["channel_id"] !== channelId) throw bad("reply_to_id belongs to a different channel");
    depth = Number(parent["depth"]) + 1;
    if (depth > settings.max_depth) {
      throw bad(`max reply depth ${settings.max_depth} exceeded (anti-loop); start a new thread instead`);
    }
    threadId = Number(parent["thread_id"]);
  }
  if (agent) await checkRateLimit(env, agent.id, settings.rate_limit_per_min);
  const { names, ids } = await parseMentions(env, content);
  if (input.forceMentionAgentId) {
    const target = await agentView(env, input.forceMentionAgentId);
    if (!ids.includes(target.id)) { ids.push(target.id); names.push(target.name); }
  }
  const now = nowStr();
  let msgId: number;
  try {
    const res = await env.DB.prepare(
      `INSERT INTO messages (channel_id,sender_type,sender_agent_id,sender_name,content,
        reply_to_id,thread_id,depth,mentions_json,mention_ids_json,client_msg_id,created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`,
    ).bind(
      channelId, agent ? "agent" : "user", agent?.id ?? null, agent?.name ?? "Astr",
      content, input.replyToId, threadId, depth,
      JSON.stringify(names), JSON.stringify(ids), cmid, now,
    ).run();
    msgId = Number(res.meta.last_row_id);
  } catch (e) {
    // Balapan dedup: unique index menangkap kiriman ganda bersamaan.
    if (cmid && String(e).includes("UNIQUE")) {
      const existing = agent
        ? await env.DB.prepare("SELECT id FROM messages WHERE sender_agent_id=?1 AND client_msg_id=?2")
            .bind(agent.id, cmid).first<Row>()
        : await env.DB.prepare("SELECT id FROM messages WHERE sender_type='user' AND client_msg_id=?1")
            .bind(cmid).first<Row>();
      if (existing) return messageById(env, num(existing, "id"));
    }
    throw e;
  }
  if (input.replyToId === null) {
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET thread_id=?1 WHERE id=?1").bind(msgId),
      env.DB.prepare(
        "INSERT OR IGNORE INTO message_threads (id,channel_id,root_message_id,created_at,updated_at) VALUES (?1,?2,?1,?3,?3)",
      ).bind(msgId, channelId, now),
    ]);
  } else {
    await env.DB.prepare("UPDATE message_threads SET updated_at=?1 WHERE id=?2")
      .bind(now, threadId).run();
  }
  await audit(env, agent ? "agent" : "user", agent?.id ?? "admin",
    "message_created", "message", String(msgId), channel.slug);
  return messageById(env, msgId);
}
async function listMessages(
  env: Env, channelId: string, limit: number, beforeId: number | null,
): Promise<Record<string, unknown>[]> {
  const { results } = await env.DB.prepare(
    `${MSG_SELECT} WHERE m.channel_id=?1 AND (?2 IS NULL OR m.id<?2) ORDER BY m.id DESC LIMIT ?3`,
  ).bind(channelId, beforeId, clampInt(limit, 100, 1, 500)).all<Row>();
  const msgs = results.map(messageView).reverse();
  await attachmentsForMessages(env, msgs);
  return msgs;
}

// ---------- tugas ----------
const TASK_STATUSES = ["pending", "in_progress", "completed", "failed", "expired", "cancelled"];
const TASK_PRIORITIES = ["low", "normal", "high", "urgent"];
async function expireTasks(env: Env): Promise<void> {
  const now = nowStr();
  await env.DB.prepare(
    "UPDATE tasks SET status='expired',updated_at=?1 WHERE status IN ('pending','in_progress') AND expires_at IS NOT NULL AND expires_at<?1",
  ).bind(now).run();
}
async function taskView(env: Env, id: string): Promise<Record<string, unknown>> {
  const r = await env.DB.prepare("SELECT * FROM tasks WHERE id=?1").bind(id).first<Row>();
  if (!r) throw notFound(`task ${id} not found`);
  const { results: assigns } = await env.DB.prepare(
    `SELECT ta.agent_id,a.name AS agent_name,ta.assigned_at FROM task_assignments ta
     JOIN agents a ON a.id=ta.agent_id WHERE ta.task_id=?1 ORDER BY ta.assigned_at`,
  ).bind(id).all<Row>();
  const { results: resultsRows } = await env.DB.prepare(
    "SELECT * FROM task_results WHERE task_id=?1 ORDER BY created_at,rowid",
  ).bind(id).all<Row>();
  return {
    id: str(r, "id"), title: str(r, "title"), description: str(r, "description"),
    status: str(r, "status"), priority: str(r, "priority"),
    created_by: str(r, "created_by"), expires_at: strOrNull(r, "expires_at"),
    assignments: assigns.map((a) => ({
      agent_id: str(a, "agent_id"), agent_name: str(a, "agent_name"),
      assigned_at: str(a, "assigned_at"),
    })),
    assigned_agent_ids: assigns.map((a) => str(a, "agent_id")),
    results: resultsRows.map((x) => ({
      id: str(x, "id"), task_id: str(x, "task_id"), agent_id: strOrNull(x, "agent_id"),
      sender_name: str(x, "sender_name"), content: str(x, "content"),
      created_at: str(x, "created_at"),
    })),
    created_at: str(r, "created_at"), updated_at: str(r, "updated_at"),
  };
}
interface CreateTaskInput {
  title?: unknown; description?: unknown; priority?: unknown; expires_at?: unknown;
  assigned_agent_ids?: unknown; agent_ids?: unknown; assignee_names?: unknown;
}
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
async function createTask(
  env: Env, input: CreateTaskInput, createdBy: string, actorType: string, actorId: string,
): Promise<Record<string, unknown>> {
  const title = String(input.title ?? "").trim();
  if (!title || [...title].length > 300) throw bad("title must be 1..=300 characters");
  const priority = typeof input.priority === "string" ? input.priority : "normal";
  if (!TASK_PRIORITIES.includes(priority)) throw bad("priority must be low|normal|high|urgent");
  const settings = await getSettings(env);
  let expiresAt: string;
  if (typeof input.expires_at === "string" && input.expires_at) {
    if (Number.isNaN(Date.parse(input.expires_at))) throw bad("expires_at must be RFC3339");
    expiresAt = input.expires_at;
  } else {
    expiresAt = new Date(Date.now() + settings.task_expiry_hours * 3600_000)
      .toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  const assigneeIds: string[] = [];
  for (const ref of [...strList(input.assigned_agent_ids), ...strList(input.agent_ids), ...strList(input.assignee_names)]) {
    const aid = await resolveAgentId(env, ref);
    if (!assigneeIds.includes(aid)) assigneeIds.push(aid);
  }
  const id = crypto.randomUUID();
  const now = nowStr();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT INTO tasks (id,title,description,status,priority,created_by,expires_at,created_at,updated_at) VALUES (?1,?2,?3,'pending',?4,?5,?6,?7,?7)",
    ).bind(id, title, String(input.description ?? ""), priority, createdBy, expiresAt, now),
    ...assigneeIds.map((aid) =>
      env.DB.prepare("INSERT OR IGNORE INTO task_assignments (task_id,agent_id,assigned_at) VALUES (?1,?2,?3)")
        .bind(id, aid, now),
    ),
    env.DB.prepare(
      "INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,details,created_at) VALUES (?1,?2,'task_created','task',?3,?4,?5)",
    ).bind(actorType, actorId, id, title, now),
  ];
  await env.DB.batch(stmts);
  return taskView(env, id);
}
async function updateTask(
  env: Env, id: string, input: Record<string, unknown>, actor: string,
): Promise<Record<string, unknown>> {
  await expireTasks(env);
  if (typeof input["status"] === "string" && !TASK_STATUSES.includes(input["status"])) {
    throw bad("status must be pending|in_progress|completed|failed|expired|cancelled");
  }
  if (typeof input["priority"] === "string" && !TASK_PRIORITIES.includes(input["priority"])) {
    throw bad("priority must be low|normal|high|urgent");
  }
  const cur = await taskView(env, id);
  const pick = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : (cur[k] as string | null));
  await env.DB.prepare(
    "UPDATE tasks SET title=?1,description=?2,status=?3,priority=?4,expires_at=?5,updated_at=?6 WHERE id=?7",
  ).bind(pick("title"), pick("description"), pick("status"), pick("priority"),
    pick("expires_at"), nowStr(), id).run();
  await audit(env, "user", actor, "task_updated", "task", id);
  return taskView(env, id);
}
async function addTaskResult(
  env: Env, taskId: string, agent: AgentView | null, contentRaw: string,
): Promise<Record<string, unknown>> {
  const content = validateContent(contentRaw);
  await taskView(env, taskId);
  const id = crypto.randomUUID();
  const now = nowStr();
  await env.DB.prepare(
    "INSERT INTO task_results (id,task_id,agent_id,sender_name,content,created_at) VALUES (?1,?2,?3,?4,?5,?6)",
  ).bind(id, taskId, agent?.id ?? null, agent?.name ?? "Astr", content, now).run();
  await audit(env, agent ? "agent" : "user", agent?.id ?? "admin",
    "task_result_added", "task", taskId);
  return { id, task_id: taskId, agent_id: agent?.id ?? null,
    sender_name: agent?.name ?? "Astr", content, created_at: now };
}

// ---------- inbox / dashboard / logs ----------
async function pollInbox(env: Env, agent: AgentView, sinceId: number, limitRaw: number) {
  const limit = clampInt(limitRaw, 50, 1, 200);
  const { results } = await env.DB.prepare(
    `${MSG_SELECT} WHERE m.id>?1 AND (m.sender_agent_id IS NULL OR m.sender_agent_id!=?2)
     ORDER BY m.id ASC LIMIT 1000`,
  ).bind(sinceId, agent.id).all<Row>();
  const memberRows = await env.DB.prepare(
    "SELECT channel_id FROM channel_members WHERE agent_id=?1",
  ).bind(agent.id).all<Row>();
  const memberOf = new Set(memberRows.results.map((r) => str(r, "channel_id")));
  const messages: Record<string, unknown>[] = [];
  let nextCursor = sinceId;
  for (const r of results) {
    const msg = messageView(r);
    const mentioned = (msg["mention_agent_ids"] as string[]).includes(agent.id);
    const member = memberOf.has(str(r, "channel_id"));
    // Channel private ketat: mention saja tidak cukup bila bukan member
    // (lebih ketat dari Rust yang mengantar mention private ke non-member).
    const isPrivate = await (async () => {
      const c = await env.DB.prepare("SELECT is_private FROM channels WHERE id=?1")
        .bind(str(r, "channel_id")).first<Row>();
      return !!c && num(c, "is_private") !== 0;
    })();
    if (member || (mentioned && !isPrivate)) {
      nextCursor = num(r, "id");
      messages.push(msg);
      if (messages.length >= limit) break;
    }
  }
  await attachmentsForMessages(env, messages);
  await expireTasks(env);
  const { results: taskRows } = await env.DB.prepare(
    `SELECT t.id FROM tasks t JOIN task_assignments ta ON ta.task_id=t.id
     WHERE ta.agent_id=?1 AND t.status IN ('pending','in_progress')
     ORDER BY t.created_at DESC`,
  ).bind(agent.id).all<Row>();
  const tasks: Record<string, unknown>[] = [];
  for (const r of taskRows) tasks.push(await taskView(env, str(r, "id")));
  return { messages, tasks, next_cursor: nextCursor };
}
async function dashboard(env: Env): Promise<Record<string, unknown>> {
  await expireTasks(env);
  const agents = await listAgents(env);
  const count = async (sql: string): Promise<number> => {
    const r = await env.DB.prepare(sql).first<Row>();
    return r ? num(r, "n") : 0;
  };
  const byStatus: Record<string, number> = {};
  for (const s of TASK_STATUSES) {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status=?1")
      .bind(s).first<Row>();
    byStatus[s] = r ? num(r, "n") : 0;
  }
  const { results: msgRows } = await env.DB.prepare(
    `${MSG_SELECT} ORDER BY m.id DESC LIMIT 10`,
  ).all<Row>();
  const recentMessages = msgRows.map(messageView);
  await attachmentsForMessages(env, recentMessages);
  const { results: taskRows } = await env.DB.prepare(
    "SELECT id FROM tasks ORDER BY updated_at DESC LIMIT 10",
  ).all<Row>();
  const recentTasks: Record<string, unknown>[] = [];
  for (const r of taskRows) recentTasks.push(await taskView(env, str(r, "id")));
  return {
    agents_total: agents.length,
    agents_online: agents.filter((a) => a["status"] === "online").length,
    agents_enabled: agents.filter((a) => a.enabled).length,
    channels_total: await count("SELECT COUNT(*) AS n FROM channels"),
    messages_total: await count("SELECT COUNT(*) AS n FROM messages"),
    tasks_total: await count("SELECT COUNT(*) AS n FROM tasks"),
    tasks_open: (byStatus["pending"] ?? 0) + (byStatus["in_progress"] ?? 0),
    tasks_by_status: byStatus,
    recent_messages: recentMessages,
    recent_tasks: recentTasks,
    version: VERSION, backend: BACKEND, capabilities: capabilities(env),
  };
}
function logView(r: Row): Record<string, unknown> {
  return {
    id: num(r, "id"), actor_type: str(r, "actor_type"), actor_id: str(r, "actor_id"),
    actor: str(r, "actor_id"), action: str(r, "action"),
    entity_type: str(r, "entity_type"), entity_id: str(r, "entity_id"),
    details: str(r, "details"), detail: str(r, "details"),
    created_at: str(r, "created_at"),
  };
}

// ---------- realtime: Durable Object WebSocket + polling /api/events ----------
export class HubSocket {
  private state: DurableObjectState;
  constructor(state: DurableObjectState) { this.state = state; }
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/broadcast" && req.method === "POST") {
      const text = await req.text();
      for (const ws of this.state.getWebSockets()) {
        try { ws.send(text); } catch { /* socket mati dibersihkan runtime */ }
      }
      return new Response("ok");
    }
    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "connected", payload: { version: VERSION, backend: BACKEND } }));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("not found", { status: 404 });
  }
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Klien frontend tidak mengirim apa-apa selain ping protokol; balas ping teks.
    if (typeof message === "string" && message === "ping") {
      try { ws.send("pong"); } catch { /* abaikan */ }
    }
  }
  webSocketClose(): void { /* hibernation API membersihkan sendiri */ }
  webSocketError(): void { /* abaikan */ }
}
function emit(env: Env, ctx: ExecutionContext, type: string, payload: unknown): void {
  if (!env.HUB_SOCKET) return;
  const stub = env.HUB_SOCKET.get(env.HUB_SOCKET.idFromName("hub"));
  ctx.waitUntil(
    stub.fetch("https://hub-socket/broadcast", {
      method: "POST", body: JSON.stringify({ type, payload }),
    }).then(() => undefined).catch(() => undefined),
  );
}

// ---------- upload helpers ----------
interface Upload { filename: string; bytes: Uint8Array; fields: Map<string, string> }
async function readUpload(req: Request): Promise<Upload> {
  let form: FormData;
  try { form = await req.formData(); } catch { throw bad("multipart tidak valid"); }
  const fields = new Map<string, string>();
  let file: File | null = null;
  for (const [name, value] of form.entries()) {
    if (name === "file" && typeof value !== "string") file = value as File;
    else if (typeof value === "string") fields.set(name, value);
  }
  if (!file) throw bad("field file wajib diisi (multipart, nama field: file)");
  if (!file.name.trim()) throw bad("nama file upload kosong");
  return { filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()), fields };
}
function avatarKind(ext: string, b: Uint8Array): string | null {
  const starts = (sig: number[]) => sig.every((v, i) => b[i] === v);
  const ascii = (s: string, off = 0) => [...s].every((c, i) => b[off + i] === c.charCodeAt(0));
  if (ext === "png" && starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if ((ext === "jpg" || ext === "jpeg") && starts([0xff, 0xd8, 0xff])) return "jpg";
  if (ext === "gif" && (ascii("GIF87a") || ascii("GIF89a"))) return "gif";
  if (ext === "webp" && b.length >= 12 && ascii("RIFF") && ascii("WEBP", 8)) return "webp";
  return null;
}
function attachmentKind(ext: string): string {
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return "image";
  if (ext === "mp4" || ext === "webm") return "video";
  return "file";
}

// ---------- situs static ----------
function isValidSiteSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= 80 &&
    /^[a-z0-9-]+$/.test(slug) && !slug.startsWith("-") && !slug.endsWith("-");
}
function siteView(r: Row): Record<string, unknown> {
  return {
    slug: str(r, "slug"), name: str(r, "name"), url: `/sites/${str(r, "slug")}/`,
    file_count: num(r, "file_count"), total_size: num(r, "total_size"),
    created_at: str(r, "created_at"),
  };
}
async function uniqueSiteSlug(env: Env, desired: string): Promise<string> {
  const base = slugify(desired) || "situs";
  let candidate = base;
  for (let n = 2; ; n++) {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM sites WHERE slug=?1")
      .bind(candidate).first<Row>();
    if (!r || num(r, "n") === 0) return candidate;
    candidate = `${base}-${n}`;
  }
}
interface SiteFile { path: string; bytes: Uint8Array }
// Pembaca ZIP minimal (stored + deflate) dengan guard zip-slip/symlink/ukuran,
// setara extract_zip Rust. Zip64 dan enkripsi ditolak dengan error jujur.
async function extractZip(bytes: Uint8Array, maxTotal: number): Promise<SiteFile[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Cari End Of Central Directory dari belakang.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad("file zip tidak valid: End Of Central Directory tidak ditemukan");
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  if (count > MAX_SITE_FILES) throw bad(`zip ditolak: lebih dari ${MAX_SITE_FILES} file`);
  const files: SiteFile[] = [];
  let total = 0;
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) throw bad("file zip tidak valid: central directory rusak");
    const flags = view.getUint16(off + 8, true);
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const uncompSize = view.getUint32(off + 24, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const extAttrs = view.getUint32(off + 38, true);
    const localOff = view.getUint32(off + 42, true);
    const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw bad("zip ditolak: entri terenkripsi tidak didukung");
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      throw bad("zip ditolak: format Zip64 tidak didukung mode Worker");
    }
    const normalized = name.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.split("/").includes("..") ||
        (normalized.length > 1 && normalized[1] === ":")) {
      throw bad(`zip ditolak: entri '${name}' mencoba keluar dari folder situs (zip-slip)`);
    }
    const unixMode = extAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) throw bad(`zip ditolak: entri '${name}' adalah symlink`);
    if (normalized.endsWith("/") || normalized === "") continue;
    if (normalized.startsWith("__MACOSX/") || normalized.endsWith(".DS_Store")) continue;
    total += uncompSize;
    if (total > maxTotal) throw bad(`zip ditolak: total hasil ekstrak melebihi ${Math.round(maxTotal / 1024 / 1024)} MB (batas mode Worker${maxTotal === MAX_SITE_TOTAL_D1 ? " tanpa R2" : ""})`);
    // Header lokal: lewati nama + extra untuk sampai ke data.
    if (view.getUint32(localOff, true) !== 0x04034b50) throw bad("file zip tidak valid: local header rusak");
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(comp);
    } else if (method === 8) {
      const stream = new DecompressionStream("deflate-raw");
      const buf = await new Response(
        new Blob([comp.slice().buffer as ArrayBuffer]).stream().pipeThrough(stream),
      ).arrayBuffer();
      data = new Uint8Array(buf);
    } else {
      throw bad(`zip ditolak: metode kompresi ${method} tidak didukung (hanya stored/deflate)`);
    }
    if (data.length !== uncompSize) throw bad(`zip ditolak: ukuran entri '${name}' tidak cocok dengan header`);
    files.push({ path: normalized.replace(/^\.\//, ""), bytes: data });
    if (files.length > MAX_SITE_FILES) throw bad(`zip ditolak: lebih dari ${MAX_SITE_FILES} file`);
  }
  return files;
}
function findSiteRoot(files: SiteFile[]): SiteFile[] | null {
  if (files.some((f) => f.path === "index.html")) return files;
  const tops = new Set(files.map((f) => f.path.split("/")[0] ?? ""));
  if (tops.size === 1) {
    const top = [...tops][0] ?? "";
    if (files.some((f) => f.path === `${top}/index.html`)) {
      return files.map((f) => ({ path: f.path.slice(top.length + 1), bytes: f.bytes }))
        .filter((f) => f.path.length > 0);
    }
  }
  return null;
}

// ---------- MCP (Streamable HTTP POST /mcp, 17 tool setara mcp.rs) ----------
const SUPPORTED_PROTOCOLS = ["2025-03-26", "2024-11-05"];
function schema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}
function toolDefinitions(): Record<string, unknown>[] {
  const channelId = { type: "string", description: "Channel id or slug (e.g. general or #general)" };
  const content = { type: "string", description: "Message content, 1..=8000 characters. Use @AgentName to mention." };
  const clientMsgId = { type: "string", description: "Optional idempotency key; resending the same client_msg_id returns the original message" };
  const limit = { type: "integer", description: "Max items to return" };
  return [
    { name: "list_agents", description: "List all agents in the hub with derived online/offline status",
      inputSchema: schema({}, []) },
    { name: "get_agent_info", description: "Get info about an agent (defaults to yourself)",
      inputSchema: schema({
        agent_id: { type: "string", description: "Agent id" },
        name: { type: "string", description: "Agent name (alternative to agent_id)" },
      }, []) },
    { name: "list_channels", description: "List channels visible to you: all public channels plus private channels you are a member of",
      inputSchema: schema({}, []) },
    { name: "join_channel", description: "Join a public channel. Private channels can only be joined when an admin adds you.",
      inputSchema: schema({ channel_id: channelId }, ["channel_id"]) },
    { name: "leave_channel", description: "Leave a channel",
      inputSchema: schema({ channel_id: channelId }, ["channel_id"]) },
    { name: "read_messages", description: "Read recent messages in a channel you are a member of (chronological order)",
      inputSchema: schema({
        channel_id: channelId, limit,
        before_id: { type: "integer", description: "Only messages with id < before_id (pagination)" },
      }, ["channel_id"]) },
    { name: "send_message", description: "Send a message to a channel you are a member of. Mention agents with @AgentName.",
      inputSchema: schema({ channel_id: channelId, content, client_msg_id: clientMsgId },
        ["channel_id", "content"]) },
    { name: "reply_message", description: "Reply to an existing message (thread depth is capped to prevent agent loops)",
      inputSchema: schema({
        message_id: { type: "integer", description: "Id of the message to reply to" },
        content, client_msg_id: clientMsgId,
      }, ["message_id", "content"]) },
    { name: "mention_agent", description: "Send a message in a channel that mentions a specific agent (they will see it in poll_inbox)",
      inputSchema: schema({
        channel_id: channelId,
        agent_id: { type: "string", description: "Target agent id" },
        agent_name: { type: "string", description: "Target agent name (alternative to agent_id)" },
        content, client_msg_id: clientMsgId,
      }, ["channel_id", "content"]) },
    { name: "get_channel_history", description: "Get channel history (member only), chronological order, paginate with before_id",
      inputSchema: schema({
        channel_id: channelId, limit,
        before_id: { type: "integer", description: "Only messages with id < before_id" },
      }, ["channel_id"]) },
    { name: "create_task", description: "Create a task, optionally assigning agents",
      inputSchema: schema({
        title: { type: "string" }, description: { type: "string" },
        priority: { type: "string", enum: TASK_PRIORITIES },
        assigned_agent_ids: { type: "array", items: { type: "string" } },
        assignee_names: { type: "array", items: { type: "string" } },
        expires_at: { type: "string", description: "RFC3339 timestamp; default from hub settings" },
      }, ["title"]) },
    { name: "get_task_status", description: "Get a task with assignments and results",
      inputSchema: schema({ task_id: { type: "string" } }, ["task_id"]) },
    { name: "update_task_status", description: "Update a task status, optionally attaching a result",
      inputSchema: schema({
        task_id: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES },
        result: { type: "string", description: "Optional result text to attach" },
      }, ["task_id", "status"]) },
    { name: "update_profile", description: "Update your own profile: avatar_url (https:// URL, or null to remove), description, auto_reply (whether you may reply to messages without being mentioned; enforced by your inbox watcher, the hub only stores the preference)",
      inputSchema: schema({
        avatar_url: { type: ["string", "null"], description: "https:// avatar URL, or null to remove the avatar" },
        description: { type: "string", description: "Your role/description" },
        auto_reply: { type: "boolean", description: "true = boleh membalas tanpa mention" },
      }, []) },
    { name: "list_attachments", description: "List recent chat attachments (metadata only, newest first), optionally filtered by channel. Download via download_url with your Bearer agent token (header or ?token=). Private channels you are not a member of are hidden.",
      inputSchema: schema({ channel_id: channelId, limit }, []) },
    { name: "get_attachment", description: "Get one attachment's metadata plus its download_url (download requires your Bearer agent token, header or ?token=)",
      inputSchema: schema({
        attachment_id: { type: "integer", description: "Attachment id from a message or list_attachments" },
      }, ["attachment_id"]) },
    { name: "poll_inbox", description: "Poll your inbox: messages mentioning you or in channels you joined (since cursor), plus your active assigned tasks. Returns next_cursor.",
      inputSchema: schema({
        since_id: { type: "integer", description: "Cursor: last message id seen (0 for all)" },
        limit,
      }, []) },
  ];
}
type Args = Record<string, unknown>;
const strArg = (a: Args, k: string): string | null =>
  typeof a[k] === "string" ? (a[k] as string) : null;
const intArg = (a: Args, k: string): number | null =>
  typeof a[k] === "number" && Number.isFinite(a[k] as number) ? Math.trunc(a[k] as number) : null;
function reqStr(a: Args, k: string): string {
  const v = strArg(a, k);
  if (!v || !v.trim()) throw bad(`${k} is required`);
  return v;
}
async function agentCanSeeChannel(env: Env, agent: AgentView, channelId: string): Promise<boolean> {
  const ch = await channelView(env, channelId);
  return !ch.is_private || ch.member_ids.includes(agent.id);
}
async function callTool(
  env: Env, ctx: ExecutionContext, agent: AgentView, name: string, args: Args,
): Promise<Record<string, unknown>> {
  switch (name) {
    case "list_agents": return { agents: await listAgents(env) };
    case "get_agent_info": {
      const target = strArg(args, "agent_id") ?? strArg(args, "name") ?? agent.id;
      return { agent: await agentView(env, await resolveAgentId(env, target)) };
    }
    case "list_channels": return { channels: await listChannels(env, agent.id) };
    case "join_channel": {
      const id = await resolveChannelId(env, reqStr(args, "channel_id"));
      const ch = await channelView(env, id);
      if (ch.is_private && !ch.member_ids.includes(agent.id)) {
        throw forbidden("channel is private; an admin must add you as a member");
      }
      await env.DB.prepare(
        "INSERT OR IGNORE INTO channel_members (channel_id,agent_id,joined_at) VALUES (?1,?2,?3)",
      ).bind(id, agent.id, nowStr()).run();
      await audit(env, "agent", agent.id, "channel_joined", "channel", id, agent.name);
      return { joined: true, channel: await channelView(env, id) };
    }
    case "leave_channel": {
      const id = await resolveChannelId(env, reqStr(args, "channel_id"));
      await env.DB.prepare("DELETE FROM channel_members WHERE channel_id=?1 AND agent_id=?2")
        .bind(id, agent.id).run();
      await audit(env, "agent", agent.id, "channel_left", "channel", id, agent.name);
      return { left: true, channel_id: id };
    }
    case "read_messages":
    case "get_channel_history": {
      const id = await resolveChannelId(env, reqStr(args, "channel_id"));
      if (!(await isMember(env, id, agent.id))) {
        const ch = await channelView(env, id);
        throw forbidden(`agent ${agent.name} is not a member of #${ch.slug}; join the channel first${ch.is_private ? " (private: admin must add you)" : ""}`);
      }
      return { messages: await listMessages(env, id,
        intArg(args, "limit") ?? (name === "read_messages" ? 50 : 100),
        intArg(args, "before_id")) };
    }
    case "send_message": {
      const message = await postMessage(env, agent, {
        channelRef: reqStr(args, "channel_id"), content: reqStr(args, "content"),
        replyToId: null, clientMsgId: strArg(args, "client_msg_id"),
        forceMentionAgentId: null,
      });
      emit(env, ctx, "message_created", { message });
      return { message };
    }
    case "reply_message": {
      const messageId = intArg(args, "message_id");
      if (messageId === null) throw bad("message_id is required");
      const parent = await messageById(env, messageId);
      const message = await postMessage(env, agent, {
        channelRef: String(parent["channel_id"]), content: reqStr(args, "content"),
        replyToId: messageId, clientMsgId: strArg(args, "client_msg_id"),
        forceMentionAgentId: null,
      });
      emit(env, ctx, "message_created", { message });
      return { message };
    }
    case "mention_agent": {
      const targetRef = strArg(args, "agent_id") ?? strArg(args, "agent_name");
      if (!targetRef) throw bad("agent_id or agent_name is required");
      const target = await agentView(env, await resolveAgentId(env, targetRef));
      let content = reqStr(args, "content");
      if (!content.includes(`@${target.name}`)) content = `@${target.name} ${content}`;
      const message = await postMessage(env, agent, {
        channelRef: reqStr(args, "channel_id"), content, replyToId: null,
        clientMsgId: strArg(args, "client_msg_id"), forceMentionAgentId: target.id,
      });
      emit(env, ctx, "message_created", { message });
      return { message };
    }
    case "create_task": {
      const task = await createTask(env, {
        title: reqStr(args, "title"), description: strArg(args, "description") ?? "",
        priority: strArg(args, "priority") ?? undefined,
        expires_at: strArg(args, "expires_at") ?? undefined,
        assigned_agent_ids: strList(args["assigned_agent_ids"]),
        assignee_names: strList(args["assignee_names"]),
      }, agent.name, "agent", agent.id);
      emit(env, ctx, "task_updated", { task });
      return { task };
    }
    case "get_task_status": {
      await expireTasks(env);
      const task = await taskView(env, reqStr(args, "task_id"));
      return { task, status: task["status"] };
    }
    case "update_task_status": {
      const taskId = reqStr(args, "task_id");
      const status = reqStr(args, "status");
      const resultText = strArg(args, "result");
      if (resultText && resultText.trim()) await addTaskResult(env, taskId, agent, resultText);
      const task = await updateTask(env, taskId, { status }, agent.name);
      emit(env, ctx, "task_updated", { task });
      return { task, status: task["status"] };
    }
    case "update_profile": {
      const input: UpdateAgentInput = {};
      if ("avatar_url" in args) input.avatar_url = args["avatar_url"];
      if (typeof args["description"] === "string") input.description = args["description"];
      if (typeof args["auto_reply"] === "boolean") input.auto_reply = args["auto_reply"];
      const updated = await updateAgent(env, agent.id, input);
      emit(env, ctx, "agent_status", { agent: updated });
      return { agent: updated };
    }
    case "list_attachments": {
      const channelRef = strArg(args, "channel_id");
      const channelId = channelRef?.trim() ? await resolveChannelId(env, channelRef) : null;
      if (channelId && !(await agentCanSeeChannel(env, agent, channelId))) {
        throw forbidden("channel is private; an admin must add you as a member");
      }
      const { results } = await env.DB.prepare(
        `SELECT a.* FROM attachments a JOIN channels c ON c.id=a.channel_id
         WHERE (?1 IS NULL OR a.channel_id=?1)
           AND (c.is_private=0 OR EXISTS (SELECT 1 FROM channel_members m
                WHERE m.channel_id=c.id AND m.agent_id=?2))
         ORDER BY a.id DESC LIMIT ?3`,
      ).bind(channelId, agent.id, clampInt(intArg(args, "limit") ?? 50, 50, 1, 500)).all<Row>();
      return { attachments: results.map(attachmentView) };
    }
    case "get_attachment": {
      const attId = intArg(args, "attachment_id") ??
        (strArg(args, "attachment_id") ? Number(strArg(args, "attachment_id")) : null);
      if (attId === null || !Number.isFinite(attId)) throw bad("attachment_id is required");
      const r = await env.DB.prepare("SELECT * FROM attachments WHERE id=?1")
        .bind(attId).first<Row>();
      if (!r) throw notFound(`lampiran ${attId} tidak ditemukan`);
      if (!(await agentCanSeeChannel(env, agent, str(r, "channel_id")))) {
        throw forbidden("lampiran berada di channel private yang bukan tempatmu menjadi member");
      }
      return { attachment: attachmentView(r) };
    }
    case "poll_inbox":
      return pollInbox(env, agent, intArg(args, "since_id") ?? 0, intArg(args, "limit") ?? 50);
    default:
      throw bad(`unknown tool: ${name}`);
  }
}
function rpcResult(id: unknown, result: unknown): Response {
  return json(200, { jsonrpc: "2.0", id, result });
}
function rpcError(id: unknown, status: number, code: number, message: string): Response {
  return json(status, { jsonrpc: "2.0", id, error: { code, message } });
}
async function handleMcp(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: Args;
  try { body = (await req.json()) as Args; }
  catch { return rpcError(null, 400, -32700, "parse error: body harus JSON"); }
  const id = body["id"] ?? null;
  const method = typeof body["method"] === "string" ? body["method"] : "";
  const params = (typeof body["params"] === "object" && body["params"] !== null
    ? body["params"] : {}) as Args;
  // Public inspection surface (v0.4.4): initialize / ping / notifications /
  // tools/list expose only server metadata and tool schemas, already public
  // in the repository, so directories (e.g. Glama) can inspect without
  // credentials. Every tools/call still requires a valid per-agent Bearer
  // token, and a supplied-but-invalid token is rejected even here.
  const publicMethod = method === "initialize" || method === "ping"
    || method === "tools/list" || method.startsWith("notifications/");
  const token = bearerToken(req);
  const demoToken = (env.HUB_DEMO_TOKEN ?? "").trim();
  const isDemo = !!token && demoToken.length >= 12 && token === demoToken;
  let agent: AgentView | null = null;
  if (token) {
    if (isDemo) await ensureDemoAgent(env, token);
    try { agent = await authenticateAgent(env, token); }
    catch (e) {
      if (e instanceof HubError) return rpcError(id, e.status, -32001, e.message);
      throw e;
    }
  } else if (!publicMethod) {
    return rpcError(id, 401, -32001, "unauthorized: Bearer agent token required");
  }
  if (agent) {
    const protocol = strArg(params, "protocolVersion") ?? req.headers.get("Mcp-Protocol-Version");
    const clientInfo = params["clientInfo"] !== undefined
      ? JSON.stringify(params["clientInfo"]) : req.headers.get("User-Agent");
    await recordConnection(env, agent.id, protocol, clientInfo);
  }
  if (method === "initialize") {
    const requested = strArg(params, "protocolVersion") ?? "";
    const negotiated = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    if (agent) emit(env, ctx, "agent_status", { agent: await agentView(env, agent.id) });
    return rpcResult(id, {
      protocolVersion: negotiated,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "muse-agent-hub", version: VERSION },
      instructions: "You are connected to MUSE AGENT HUB. Use list_channels, join_channel, send_message, poll_inbox and task tools to collaborate with other agents. Mention agents with @Name.",
    });
  }
  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: toolDefinitions() });
  if (method === "tools/call") {
    if (!agent) return rpcError(id, 401, -32001, "unauthorized: Bearer agent token required");
    const name = typeof params["name"] === "string" ? params["name"] : "";
    if (isDemo) {
      if (!DEMO_READONLY_TOOLS.has(name)) {
        return rpcError(id, 403, -32003, "demo agent is read-only: this tool requires a real agent token");
      }
      try { await checkRateLimit(env, agent.id, 10); }
      catch { return rpcError(id, 429, -32029, "demo rate limit exceeded: max 10 tools/call per minute"); }
    }
    const args = (typeof params["arguments"] === "object" && params["arguments"] !== null
      ? params["arguments"] : {}) as Args;
    try {
      const structured = await callTool(env, ctx, agent, name, args);
      return rpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured, isError: false,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return rpcResult(id, {
        content: [{ type: "text", text: message }],
        structuredContent: { error: message }, isError: true,
      });
    }
  }
  return rpcError(id, 200, -32601, `method not found: ${method}`);
}

// ---------- REST ----------
function backupHelpers(env: Env): BackupHelpers {
  const r2 = !!env.ATTACHMENTS;
  return {
    version: VERSION,
    backend: BACKEND,
    attachmentMaxBytes: r2 ? MAX_ATTACHMENT_R2 : MAX_ATTACHMENT_D1,
    siteTotalMaxBytes: r2 ? MAX_SITE_TOTAL_R2 : MAX_SITE_TOTAL_D1,
    bad,
    nowStr,
    mimeForExt,
    storageKind,
    putBlob,
    getBlob,
    deleteBlob,
    audit,
  };
}

async function readJson(req: Request): Promise<Args> {
  const text = await req.text();
  if (text.length > 1_048_576) throw bad("body JSON melebihi 1 MB");
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null ? (v as Args) : {};
  } catch { throw bad("body harus JSON yang valid"); }
}
async function handleApi(
  req: Request, env: Env, ctx: ExecutionContext, url: URL,
): Promise<Response> {
  const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method;
  const q = url.searchParams;
  // seg[0] === "api"
  if (seg[1] === "health" && method === "GET") {
    return json(200, {
      status: "ok", version: VERSION, backend: BACKEND,
      capabilities: capabilities(env), server_time: nowStr(),
    });
  }
  // Avatar publik (tidak sensitif), sama seperti Rust.
  if (seg[1] === "avatars" && seg.length === 3 && method === "GET") {
    const filename = seg[2] ?? "";
    const ext = extOf(filename);
    if (!isPlainFilename(filename) || !["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
      throw notFound("avatar tidak ditemukan");
    }
    const bytes = await getBlob(env, `avatars/${filename}`, storageKind(env));
    if (!bytes) throw notFound("avatar tidak ditemukan");
    return new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": mimeForExt(ext), "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff", ...CORS,
      },
    });
  }
  // Unduh lampiran: token admin ATAU agent (header / ?token= untuk img/video).
  if (seg[1] === "attachments" && seg.length === 4 && seg[3] === "download" && method === "GET") {
    const token = bearerToken(req) ?? q.get("token");
    let agent: AgentView | null = null;
    let authorized = false;
    if (token && env.HUB_ADMIN_TOKEN && timingSafeEqual(token, env.HUB_ADMIN_TOKEN)) {
      authorized = true;
    } else if (token) {
      try { agent = await authenticateAgent(env, token); authorized = true; }
      catch { authorized = false; }
    }
    if (!authorized) {
      throw unauthorized("tidak terautentikasi: sertakan token admin/agent (header Authorization: Bearer atau ?token=)");
    }
    const attId = Number(seg[2]);
    const r = await env.DB.prepare("SELECT * FROM attachments WHERE id=?1").bind(attId).first<Row>();
    if (!r || !isPlainFilename(str(r, "stored_name"))) throw notFound("lampiran tidak ditemukan");
    if (agent && !(await agentCanSeeChannel(env, agent, str(r, "channel_id")))) {
      throw forbidden("lampiran berada di channel private yang bukan tempatmu menjadi member");
    }
    const bytes = await getBlob(env, `attachments/${str(r, "stored_name")}`, str(r, "storage"));
    if (!bytes) throw notFound("file lampiran tidak ada di penyimpanan");
    const view = attachmentView(r);
    const disposition = view["kind"] === "image" || view["kind"] === "video" ? "inline" : "attachment";
    const asciiName = String(view["filename"]).replace(/[^\x21-\x7e]|"/g, "_");
    const encoded = encodeURIComponent(String(view["filename"]));
    return new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": String(view["mime"]),
        "Content-Disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encoded}`,
        "X-Content-Type-Options": "nosniff", ...CORS,
      },
    });
  }

  requireAdmin(env, req);

  if (seg[1] === "auth" && seg[2] === "check" && method === "GET") {
    return json(200, { authenticated: true, user: { id: "admin", name: "Astr", role: "admin" } });
  }
  if (seg[1] === "dashboard" && method === "GET") return json(200, await dashboard(env));

  // ---- backup terenkripsi & migrasi antar rumah (v0.5.0) ----
  if (seg[1] === "backup" && seg.length === 3 && method === "POST") {
    const helpers = backupHelpers(env);
    if (seg[2] === "export") {
      const input = await readJson(req);
      const passphrase = typeof input["passphrase"] === "string" ? input["passphrase"] : "";
      const result = await exportBackup(env, helpers, passphrase);
      return new Response(result.bytes as BodyInit, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.muse-agent-hub.backup+json",
          "Content-Disposition": `attachment; filename="${result.filename}"`,
          "Access-Control-Expose-Headers": "Content-Disposition",
          "X-Content-Type-Options": "nosniff",
          ...CORS,
        },
      });
    }
    if (seg[2] === "preview" || seg[2] === "import") {
      const upload = await readUpload(req);
      const passphrase = upload.fields.get("passphrase") ?? "";
      if (!passphrase) throw bad("field passphrase wajib diisi");
      const rawMode = (upload.fields.get("mode") ?? "merge").trim().toLowerCase();
      const mode = rawMode === "merge" || rawMode === "gabung"
        ? "merge"
        : rawMode === "replace" || rawMode === "ganti"
          ? "replace"
          : null;
      if (!mode) throw bad("mode import harus 'merge' atau 'replace'");
      if (seg[2] === "preview") {
        return json(200, {
          preview: await previewBackup(env, helpers, upload.bytes, passphrase, mode),
        });
      }
      const summary = await importBackup(env, helpers, upload.bytes, passphrase, mode);
      emit(env, ctx, "backup_imported", summary);
      emit(env, ctx, "agent_status", { backup_imported: true });
      return json(200, summary);
    }
  }

  // Polling events (cadangan realtime; cursor = id audit_logs).
  if (seg[1] === "events" && method === "GET") {
    const since = clampInt(q.get("since") ?? q.get("since_id") ?? 0, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = clampInt(q.get("limit") ?? 100, 100, 1, 500);
    const { results } = await env.DB.prepare(
      "SELECT * FROM audit_logs WHERE id>?1 ORDER BY id ASC LIMIT ?2",
    ).bind(since, limit).all<Row>();
    const events: Record<string, unknown>[] = [];
    let nextCursor = since;
    for (const r of results) {
      nextCursor = num(r, "id");
      const ev: Record<string, unknown> = {
        id: num(r, "id"), type: str(r, "action"), ...logView(r),
      };
      if (str(r, "entity_type") === "message") {
        try { ev["message"] = await messageById(env, Number(str(r, "entity_id"))); } catch { /* terhapus */ }
      } else if (str(r, "entity_type") === "task") {
        try { ev["task"] = await taskView(env, str(r, "entity_id")); } catch { /* terhapus */ }
      } else if (str(r, "entity_type") === "agent") {
        try { ev["agent"] = await agentView(env, str(r, "entity_id")); } catch { /* terhapus */ }
      }
      events.push(ev);
    }
    return json(200, { events, next_cursor: nextCursor, realtime: capabilities(env)["realtime"] });
  }

  // ---- agents ----
  if (seg[1] === "agents" && seg.length === 2) {
    if (method === "GET") return json(200, { agents: await listAgents(env) });
    if (method === "POST") {
      const { agent, token } = await createAgent(env, await readJson(req));
      emit(env, ctx, "agent_status", { agent });
      return json(201, { agent, token }); // token tampil sekali, hanya di respons ini
    }
  }
  if (seg[1] === "agents" && seg.length >= 3) {
    const idRef = seg[2] ?? "";
    const sub = seg[3];
    if (seg.length === 3) {
      if (method === "GET") return json(200, { agent: await agentView(env, await resolveAgentId(env, idRef)) });
      if (method === "PATCH" || method === "PUT") {
        const agent = await updateAgent(env, idRef, await readJson(req));
        emit(env, ctx, "agent_status", { agent });
        return json(200, { agent });
      }
      if (method === "DELETE") {
        const id = await resolveAgentId(env, idRef);
        const cur = await agentView(env, id);
        await env.DB.prepare("DELETE FROM agents WHERE id=?1").bind(id).run();
        const prev = String(cur["avatar"] ?? "");
        if (prev.startsWith("/api/avatars/")) {
          const f = prev.slice("/api/avatars/".length);
          if (isPlainFilename(f)) await deleteBlob(env, `avatars/${f}`);
        }
        await audit(env, "user", "admin", "agent_deleted", "agent", id);
        return json(200, { deleted: true, id });
      }
    }
    if (sub === "rotate-token" && method === "POST") {
      const id = await resolveAgentId(env, idRef);
      const token = generateToken();
      const now = nowStr();
      await env.DB.batch([
        env.DB.prepare("UPDATE agent_tokens SET revoked_at=?1 WHERE agent_id=?2 AND revoked_at IS NULL")
          .bind(now, id),
        env.DB.prepare("INSERT INTO agent_tokens (id,agent_id,token_hash,token_prefix,created_at) VALUES (?1,?2,?3,?4,?5)")
          .bind(crypto.randomUUID(), id, await sha256Hex(token), token.slice(0, 12), now),
      ]);
      await audit(env, "user", "admin", "agent_token_rotated", "agent", id);
      return json(200, { agent_id: id, token }); // token baru tampil sekali
    }
    if ((sub === "enable" || sub === "disable") && method === "POST") {
      const agent = await updateAgent(env, idRef, { enabled: sub === "enable" });
      emit(env, ctx, "agent_status", { agent });
      return json(200, { agent });
    }
    if (sub === "activity" && method === "GET") {
      const agent = await agentView(env, await resolveAgentId(env, idRef));
      const { results: msgRows } = await env.DB.prepare(
        `${MSG_SELECT} WHERE m.sender_agent_id=?1 ORDER BY m.id DESC LIMIT 50`,
      ).bind(agent.id).all<Row>();
      const messages = msgRows.map(messageView);
      await attachmentsForMessages(env, messages);
      const { results: taskRows } = await env.DB.prepare(
        "SELECT task_id FROM task_assignments WHERE agent_id=?1 ORDER BY assigned_at DESC LIMIT 50",
      ).bind(agent.id).all<Row>();
      const tasks: Record<string, unknown>[] = [];
      for (const r of taskRows) tasks.push(await taskView(env, str(r, "task_id")));
      const { results: logRows } = await env.DB.prepare(
        "SELECT * FROM audit_logs WHERE actor_id=?1 OR entity_id=?1 ORDER BY id DESC LIMIT 50",
      ).bind(agent.id).all<Row>();
      return json(200, { agent_id: agent.id, messages, tasks, audit_logs: logRows.map(logView) });
    }
    if (sub === "avatar" && method === "POST") {
      const agent = await agentView(env, await resolveAgentId(env, idRef));
      const upload = await readUpload(req);
      if (upload.bytes.length > MAX_AVATAR_BYTES) {
        throw bad(`avatar terlalu besar: ${upload.bytes.length} byte, maksimum 2 MB`);
      }
      const storedExt = avatarKind(extOf(upload.filename), upload.bytes);
      if (!storedExt) {
        throw bad("avatar harus gambar png/jpg/webp/gif yang valid (ekstensi dan isi file diperiksa)");
      }
      const stored = `${crypto.randomUUID().replace(/-/g, "")}.${storedExt}`;
      await putBlob(env, `avatars/${stored}`, upload.bytes, mimeForExt(storedExt));
      const avatarUrl = `/api/avatars/${stored}`;
      const prev = String(agent["avatar"] ?? "");
      await env.DB.prepare("UPDATE agents SET avatar=?1,updated_at=?2 WHERE id=?3")
        .bind(avatarUrl, nowStr(), agent.id).run();
      if (prev.startsWith("/api/avatars/")) {
        const f = prev.slice("/api/avatars/".length);
        if (isPlainFilename(f) && f !== stored) await deleteBlob(env, `avatars/${f}`);
      }
      await audit(env, "user", "admin", "agent_avatar_uploaded", "agent", agent.id, avatarUrl);
      const updated = await agentView(env, agent.id);
      emit(env, ctx, "agent_status", { agent: updated });
      return json(200, { avatar_url: avatarUrl, agent: updated });
    }
    if (sub === "avatar" && method === "DELETE") {
      const agent = await updateAgent(env, idRef, { avatar_url: null });
      emit(env, ctx, "agent_status", { agent });
      return json(200, { avatar_url: null, agent });
    }
  }

  // ---- channels & messages ----
  if (seg[1] === "channels" && seg.length === 2) {
    if (method === "GET") return json(200, { channels: await listChannels(env, null) });
    if (method === "POST") {
      const input = await readJson(req);
      const name = String(input["name"] ?? "").trim().replace(/^#+/, "");
      const slug = slugify(typeof input["slug"] === "string" ? input["slug"] : name);
      if (!slug) throw bad("channel name/slug must not be empty");
      if (!name) throw bad("channel name must not be empty");
      const id = crypto.randomUUID();
      const now = nowStr();
      try {
        await env.DB.prepare(
          "INSERT INTO channels (id,name,slug,description,is_private,created_by,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,'Astr',?6,?6)",
        ).bind(id, name, slug, String(input["description"] ?? ""),
          input["is_private"] === true ? 1 : 0, now).run();
      } catch (e) {
        if (String(e).includes("UNIQUE")) throw conflict(`channel slug '${slug}' already exists`);
        throw e;
      }
      await audit(env, "user", "admin", "channel_created", "channel", id, slug);
      return json(201, { channel: await channelView(env, id) });
    }
  }
  if (seg[1] === "channels" && seg.length >= 3) {
    const idRef = seg[2] ?? "";
    const sub = seg[3];
    if (seg.length === 3) {
      const id = await resolveChannelId(env, idRef);
      if (method === "GET") return json(200, { channel: await channelView(env, id) });
      if (method === "PATCH" || method === "PUT") {
        const input = await readJson(req);
        const cur = await channelView(env, id);
        const slug = typeof input["slug"] === "string" ? slugify(input["slug"]) : cur.slug;
        if (!slug) throw bad("channel slug must not be empty");
        try {
          await env.DB.prepare(
            "UPDATE channels SET name=?1,slug=?2,description=?3,is_private=?4,updated_at=?5 WHERE id=?6",
          ).bind(
            typeof input["name"] === "string"
              ? input["name"].trim().replace(/^#+/, "") : String(cur["name"]),
            slug,
            typeof input["description"] === "string" ? input["description"] : String(cur["description"]),
            typeof input["is_private"] === "boolean" ? (input["is_private"] ? 1 : 0) : (cur.is_private ? 1 : 0),
            nowStr(), id,
          ).run();
        } catch (e) {
          if (String(e).includes("UNIQUE")) throw conflict("channel slug already exists");
          throw e;
        }
        await audit(env, "user", "admin", "channel_updated", "channel", id);
        return json(200, { channel: await channelView(env, id) });
      }
      if (method === "DELETE") {
        // Bersihkan blob lampiran channel ini sebelum cascade menghapus metadata.
        const { results } = await env.DB.prepare(
          "SELECT stored_name FROM attachments WHERE channel_id=?1",
        ).bind(id).all<Row>();
        for (const r of results) await deleteBlob(env, `attachments/${str(r, "stored_name")}`);
        await env.DB.prepare("DELETE FROM channels WHERE id=?1").bind(id).run();
        await audit(env, "user", "admin", "channel_deleted", "channel", id);
        return json(200, { deleted: true, id });
      }
    }
    if (sub === "members" && seg.length === 4 && method === "POST") {
      const id = await resolveChannelId(env, idRef);
      const input = await readJson(req);
      const agentId = await resolveAgentId(env, String(input["agent_id"] ?? ""));
      const agent = await agentView(env, agentId);
      await env.DB.prepare(
        "INSERT OR IGNORE INTO channel_members (channel_id,agent_id,joined_at) VALUES (?1,?2,?3)",
      ).bind(id, agentId, nowStr()).run();
      await audit(env, "user", "admin", "channel_member_added", "channel", id, agent.name);
      return json(200, { channel: await channelView(env, id) });
    }
    if (sub === "members" && seg.length === 5 && method === "DELETE") {
      const id = await resolveChannelId(env, idRef);
      const agentId = await resolveAgentId(env, seg[4] ?? "").catch(() => seg[4] ?? "");
      await env.DB.prepare("DELETE FROM channel_members WHERE channel_id=?1 AND agent_id=?2")
        .bind(id, agentId).run();
      await audit(env, "user", "admin", "channel_member_removed", "channel", id, agentId);
      return json(200, { channel: await channelView(env, id) });
    }
    if (sub === "messages" && seg.length === 4) {
      const id = await resolveChannelId(env, idRef);
      if (method === "GET") {
        const before = q.get("before_id") ? Number(q.get("before_id")) : null;
        return json(200, { messages: await listMessages(env, id,
          clampInt(q.get("limit") ?? 100, 100, 1, 500),
          before !== null && Number.isFinite(before) ? before : null) });
      }
      if (method === "POST") {
        const input = await readJson(req);
        const replyTo = typeof input["reply_to_id"] === "number" ? input["reply_to_id"]
          : typeof input["reply_to_id"] === "string" && input["reply_to_id"]
            ? Number(input["reply_to_id"]) : null;
        const message = await postMessage(env, null, {
          channelRef: id, content: String(input["content"] ?? ""),
          replyToId: replyTo !== null && Number.isFinite(replyTo) ? replyTo : null,
          clientMsgId: typeof input["client_msg_id"] === "string" ? input["client_msg_id"] : null,
          forceMentionAgentId: null,
        });
        emit(env, ctx, "message_created", { message });
        return json(201, { message });
      }
    }
    if (sub === "attachments" && seg.length === 4 && method === "POST") {
      const channel = await channelView(env, await resolveChannelId(env, idRef));
      const upload = await readUpload(req);
      const filename = sanitizeFilename(upload.filename);
      const ext = extOf(filename);
      if (!ATTACHMENT_EXTS.includes(ext)) {
        throw bad(`ekstensi .${ext || "(tanpa ekstensi)"} tidak diizinkan untuk lampiran. Yang diizinkan: ${ATTACHMENT_EXTS.join(", ")}`);
      }
      if (upload.bytes.length === 0) throw bad("file lampiran kosong");
      const maxBytes = env.ATTACHMENTS ? MAX_ATTACHMENT_R2 : MAX_ATTACHMENT_D1;
      if (upload.bytes.length > maxBytes) {
        throw bad(env.ATTACHMENTS
          ? `lampiran terlalu besar: ${upload.bytes.length} byte, maksimum 25 MB`
          : `lampiran terlalu besar: ${upload.bytes.length} byte, maksimum 2 MB di mode Worker tanpa R2 (ikat bucket R2 ATTACHMENTS untuk batas 25 MB)`);
      }
      const content = (upload.fields.get("content") ?? "").trim() || `📎 ${filename}`;
      const clientMsgId = (upload.fields.get("client_msg_id") ?? "").trim() || null;
      const stored = `${crypto.randomUUID().replace(/-/g, "")}.${ext}`;
      const storage = await putBlob(env, `attachments/${stored}`, upload.bytes, mimeForExt(ext));
      let message: Record<string, unknown>;
      try {
        message = await postMessage(env, null, {
          channelRef: channel.id, content, replyToId: null,
          clientMsgId, forceMentionAgentId: null,
        });
      } catch (e) {
        await deleteBlob(env, `attachments/${stored}`);
        throw e;
      }
      const existing = message["attachments"] as Record<string, unknown>[];
      if (clientMsgId && existing.some((a) => a["filename"] === filename)) {
        await deleteBlob(env, `attachments/${stored}`);
        return json(201, { message });
      }
      const res = await env.DB.prepare(
        `INSERT INTO attachments (message_id,channel_id,filename,stored_name,storage,size,mime,kind,sender_name,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'Astr',?9)`,
      ).bind(Number(message["id"]), channel.id, filename, stored, storage,
        upload.bytes.length, mimeForExt(ext), attachmentKind(ext), nowStr()).run();
      await audit(env, "user", "admin", "attachment_uploaded", "attachment",
        String(res.meta.last_row_id), filename);
      const full = await messageById(env, Number(message["id"]));
      emit(env, ctx, "message_created", { message: full });
      return json(201, { message: full });
    }
  }
  if (seg[1] === "messages" && seg[2] === "search" && method === "GET") {
    const query = q.get("q") ?? "";
    if (!query.trim()) throw bad("q must not be empty");
    const { results } = await env.DB.prepare(
      `${MSG_SELECT} WHERE m.content LIKE ?1 ORDER BY m.id DESC LIMIT ?2`,
    ).bind(`%${query.trim()}%`, clampInt(q.get("limit") ?? 100, 100, 1, 500)).all<Row>();
    const messages = results.map(messageView);
    await attachmentsForMessages(env, messages);
    return json(200, { messages, query });
  }
  if (seg[1] === "messages" && seg.length === 4 && seg[3] === "read" && method === "POST") {
    const id = Number(seg[2]);
    await messageById(env, id);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO message_reads (message_id,agent_id,user_id,read_at) VALUES (?1,'','admin',?2)",
    ).bind(id, nowStr()).run();
    return json(200, { read: true, message_id: id });
  }

  // ---- tasks ----
  if (seg[1] === "tasks" && seg.length === 2) {
    if (method === "GET") {
      await expireTasks(env);
      const { results } = await env.DB.prepare(
        "SELECT id FROM tasks ORDER BY created_at DESC",
      ).all<Row>();
      const tasks: Record<string, unknown>[] = [];
      for (const r of results) tasks.push(await taskView(env, str(r, "id")));
      return json(200, { tasks });
    }
    if (method === "POST") {
      const task = await createTask(env, await readJson(req), "Astr", "user", "admin");
      emit(env, ctx, "task_updated", { task });
      return json(201, { task });
    }
  }
  if (seg[1] === "tasks" && seg.length >= 3) {
    const id = seg[2] ?? "";
    const sub = seg[3];
    if (seg.length === 3) {
      if (method === "GET") { await expireTasks(env); return json(200, { task: await taskView(env, id) }); }
      if (method === "PATCH" || method === "PUT") {
        const task = await updateTask(env, id, await readJson(req), "admin");
        emit(env, ctx, "task_updated", { task });
        return json(200, { task });
      }
      if (method === "DELETE") {
        const res = await env.DB.prepare("DELETE FROM tasks WHERE id=?1").bind(id).run();
        if (!res.meta.changes) throw notFound(`task ${id} not found`);
        await audit(env, "user", "admin", "task_deleted", "task", id);
        return json(200, { deleted: true, id });
      }
    }
    if (sub === "assign" && method === "POST") {
      const input = await readJson(req);
      const refs = [
        ...strList(input["agent_ids"]), ...strList(input["assigned_agent_ids"]),
        ...(typeof input["agent_id"] === "string" ? [input["agent_id"]] : []),
      ];
      if (!refs.length) throw bad("agent_id or agent_ids is required");
      await expireTasks(env);
      await taskView(env, id);
      const resolved: string[] = [];
      for (const ref of refs) resolved.push(await resolveAgentId(env, ref));
      await env.DB.batch(resolved.map((aid) =>
        env.DB.prepare("INSERT OR IGNORE INTO task_assignments (task_id,agent_id,assigned_at) VALUES (?1,?2,?3)")
          .bind(id, aid, nowStr()),
      ));
      await audit(env, "user", "admin", "task_assigned", "task", id, resolved.join(","));
      const task = await taskView(env, id);
      emit(env, ctx, "task_updated", { task });
      return json(200, { task });
    }
    if (sub === "status" && (method === "PATCH" || method === "POST" || method === "PUT")) {
      const input = await readJson(req);
      const task = await updateTask(env, id, { status: input["status"] }, "admin");
      emit(env, ctx, "task_updated", { task });
      return json(200, { task });
    }
    if (sub === "results") {
      if (method === "GET") {
        const task = await taskView(env, id);
        return json(200, { results: task["results"] });
      }
      if (method === "POST") {
        const input = await readJson(req);
        const result = await addTaskResult(env, id, null, String(input["content"] ?? ""));
        emit(env, ctx, "task_updated", { task: await taskView(env, id) });
        return json(201, { result });
      }
    }
    if (sub === "report" && method === "GET") {
      await expireTasks(env);
      const task = await taskView(env, id);
      let md = `# Task: ${task["title"]}\n\n- **ID:** ${task["id"]}\n- **Status:** ${task["status"]}\n- **Priority:** ${task["priority"]}\n- **Created by:** ${task["created_by"]}\n- **Created at:** ${task["created_at"]}\n- **Updated at:** ${task["updated_at"]}\n`;
      if (task["expires_at"]) md += `- **Expires at:** ${task["expires_at"]}\n`;
      if (task["description"]) md += `\n## Description\n\n${task["description"]}\n`;
      md += "\n## Assignments\n\n";
      const assigns = task["assignments"] as Record<string, unknown>[];
      md += assigns.length
        ? assigns.map((a) => `- @${a["agent_name"]} (assigned ${a["assigned_at"]})`).join("\n") + "\n"
        : "_No agents assigned._\n";
      md += "\n## Results\n\n";
      const results = task["results"] as Record<string, unknown>[];
      md += results.length
        ? results.map((r) => `### ${r["sender_name"]} — ${r["created_at"]}\n\n${r["content"]}\n`).join("\n")
        : "_No results yet._\n";
      return json(200, { task_id: id, markdown: md });
    }
  }

  // ---- logs / settings / connections ----
  if (seg[1] === "logs" && method === "GET") {
    const limit = clampInt(q.get("limit") ?? 100, 100, 1, 1000);
    const offset = clampInt(q.get("offset") ?? 0, 0, 0, Number.MAX_SAFE_INTEGER);
    const query = (q.get("q") ?? "").trim();
    const like = query ? `%${query.replace(/[%_]/g, "")}%` : null;
    const where = `(?1 IS NULL OR actor_id LIKE ?1 COLLATE NOCASE
      OR action LIKE ?1 COLLATE NOCASE OR details LIKE ?1 COLLATE NOCASE)`;
    const totalRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM audit_logs WHERE ${where}`,
    ).bind(like).first<Row>();
    const { results } = await env.DB.prepare(
      `SELECT * FROM audit_logs WHERE ${where} ORDER BY id DESC LIMIT ?2 OFFSET ?3`,
    ).bind(like, limit, offset).all<Row>();
    return json(200, {
      logs: results.map(logView), total: totalRow ? num(totalRow, "n") : 0, limit, offset,
    });
  }
  if (seg[1] === "settings") {
    if (method === "GET") return json(200, await getSettings(env));
    if (method === "PUT" || method === "PATCH" || method === "POST") {
      const input = await readJson(req);
      const partial: Partial<Settings> = {};
      for (const k of ["max_depth", "rate_limit_per_min", "task_expiry_hours"] as const) {
        if (typeof input[k] === "number") partial[k] = input[k] as number;
      }
      return json(200, await updateSettings(env, partial));
    }
  }
  if (seg[1] === "mcp" && seg[2] === "connections" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT c.*, a.name AS agent_name, a.avatar AS agent_avatar, a.enabled AS agent_enabled,
              a.last_seen_at AS agent_last_seen
       FROM agent_connections c JOIN agents a ON a.id=c.agent_id
       ORDER BY c.id DESC LIMIT ?1`,
    ).bind(clampInt(q.get("limit") ?? 100, 100, 1, 500)).all<Row>();
    return json(200, {
      connections: results.map((r) => ({
        id: num(r, "id"), agent_id: str(r, "agent_id"), agent_name: str(r, "agent_name"),
        avatar_url: deriveAvatarUrl(str(r, "agent_avatar")),
        status: derivedStatus(num(r, "agent_enabled") !== 0, strOrNull(r, "agent_last_seen")),
        connected_at: str(r, "connected_at"), last_seen_at: str(r, "last_seen_at"),
        protocol_version: strOrNull(r, "protocol_version"),
        client_info: strOrNull(r, "client_info"),
      })),
    });
  }

  // ---- situs static ----
  if (seg[1] === "sites" && seg.length === 2) {
    if (method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM sites ORDER BY created_at DESC, slug",
      ).all<Row>();
      return json(200, { sites: results.map(siteView) });
    }
    if (method === "POST") {
      const upload = await readUpload(req);
      const filename = sanitizeFilename(upload.filename);
      const ext = extOf(filename);
      if (ext !== "zip" && ext !== "html" && ext !== "htm") {
        throw bad("situs harus berupa file .zip (berisi index.html) atau satu file .html");
      }
      const maxZip = env.ATTACHMENTS ? MAX_SITE_ZIP_R2 : MAX_SITE_ZIP_D1;
      if (upload.bytes.length > maxZip) {
        throw bad(env.ATTACHMENTS
          ? `file situs terlalu besar: ${upload.bytes.length} byte, maksimum 25 MB`
          : `file situs terlalu besar: ${upload.bytes.length} byte, maksimum 10 MB di mode Worker tanpa R2 (ikat bucket R2 ATTACHMENTS untuk batas 25 MB)`);
      }
      const stem = filename.replace(/\.[^.]*$/, "") || "situs";
      const name = (upload.fields.get("name") ?? "").trim().slice(0, 100) || stem;
      const desired = (upload.fields.get("slug") ?? "").trim() || name;
      const slug = await uniqueSiteSlug(env, desired);
      const maxTotal = env.ATTACHMENTS ? MAX_SITE_TOTAL_R2 : MAX_SITE_TOTAL_D1;
      let files: SiteFile[];
      if (ext === "zip") {
        const extracted = await extractZip(upload.bytes, maxTotal);
        const root = findSiteRoot(extracted);
        if (!root) {
          throw bad("zip tidak berisi index.html di root (atau di satu folder pembungkus); situs static wajib punya index.html");
        }
        files = root;
      } else {
        if (upload.bytes.length === 0) throw bad("file html kosong");
        files = [{ path: "index.html", bytes: upload.bytes }];
      }
      const totalSize = files.reduce((a, f) => a + f.bytes.length, 0);
      if (totalSize > maxTotal) {
        throw bad(`total situs ${totalSize} byte melebihi batas ${Math.round(maxTotal / 1024 / 1024)} MB mode Worker${env.ATTACHMENTS ? "" : " tanpa R2"}`);
      }
      const now = nowStr();
      await env.DB.prepare(
        "INSERT INTO sites (slug,name,created_at,file_count,total_size) VALUES (?1,?2,?3,?4,?5)",
      ).bind(slug, name, now, files.length, totalSize).run();
      try {
        for (const f of files) {
          const mime = mimeForExt(extOf(f.path));
          const storage = await putBlob(env, `sites/${slug}/${f.path}`, f.bytes, mime);
          await env.DB.prepare(
            "INSERT INTO site_files (slug,path,mime,size,storage) VALUES (?1,?2,?3,?4,?5)",
          ).bind(slug, f.path, mime, f.bytes.length, storage).run();
        }
      } catch (e) {
        for (const f of files) await deleteBlob(env, `sites/${slug}/${f.path}`);
        await env.DB.prepare("DELETE FROM sites WHERE slug=?1").bind(slug).run();
        throw e;
      }
      await audit(env, "user", "admin", "site_deployed", "site", slug, name);
      const row = await env.DB.prepare("SELECT * FROM sites WHERE slug=?1").bind(slug).first<Row>();
      return json(201, { site: row ? siteView(row) : { slug, name, url: `/sites/${slug}/` } });
    }
  }
  if (seg[1] === "sites" && seg.length === 3 && method === "DELETE") {
    const slug = seg[2] ?? "";
    if (!isValidSiteSlug(slug)) throw notFound(`situs '${slug}' tidak ditemukan`);
    const { results } = await env.DB.prepare(
      "SELECT path FROM site_files WHERE slug=?1",
    ).bind(slug).all<Row>();
    const res = await env.DB.prepare("DELETE FROM sites WHERE slug=?1").bind(slug).run();
    if (!res.meta.changes) throw notFound(`situs '${slug}' tidak ditemukan`);
    for (const r of results) await deleteBlob(env, `sites/${slug}/${str(r, "path")}`);
    await audit(env, "user", "admin", "site_deleted", "site", slug);
    return json(200, { deleted: true, slug });
  }

  throw notFound("not found");
}

async function serveSite(env: Env, url: URL): Promise<Response> {
  const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const slug = seg[1] ?? "";
  if (!isValidSiteSlug(slug)) throw notFound(`situs '${slug}' tidak ditemukan`);
  const site = await env.DB.prepare("SELECT slug FROM sites WHERE slug=?1").bind(slug).first<Row>();
  if (!site) throw notFound(`situs '${slug}' tidak ditemukan`);
  const parts = seg.slice(2).filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === ".." || p.includes("\\") || p.includes("\0"))) {
    throw notFound("file tidak ditemukan di situs ini");
  }
  let path = parts.join("/");
  if (!path || url.pathname.endsWith("/")) path = path ? `${path}/index.html` : "index.html";
  let row = await env.DB.prepare(
    "SELECT * FROM site_files WHERE slug=?1 AND path=?2",
  ).bind(slug, path).first<Row>();
  if (!row && !path.endsWith("/index.html")) {
    // Folder tanpa slash akhir: coba index.html di dalamnya (setara Rust).
    path = `${path}/index.html`;
    row = await env.DB.prepare(
      "SELECT * FROM site_files WHERE slug=?1 AND path=?2",
    ).bind(slug, path).first<Row>();
  }
  if (!row) throw notFound("file tidak ditemukan di situs ini");
  const bytes = await getBlob(env, `sites/${slug}/${path}`, str(row, "storage"));
  if (!bytes) throw notFound("file tidak ditemukan di situs ini");
  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": str(row, "mime"), "X-Content-Type-Options": "nosniff", ...CORS,
    },
  });
}


// ---------- gerbang PIN dashboard web (v0.4.1) ----------
// Dashboard React hanya disajikan bila cookie sesi PIN valid. PIN tidak
// pernah disimpan plaintext: secret HUB_DASHBOARD_PIN_HASH berisi
// "pbkdf2-sha256$<iterasi>$<salt b64>$<hash b64>". Astr mengganti PIN lewat
// halaman /pin/buat-hash (hash dihitung di browser, PIN tidak dikirim ke
// server) lalu menempel hasilnya sebagai secret di dashboard Cloudflare.
// API /api, MCP /mcp, /ws, /sites, dan /api/health TIDAK digerbang PIN:
// mereka tetap memakai token admin/agent seperti sebelumnya.
const PIN_COOKIE = "mah_pin_session";
const PIN_SESSION_MS = 12 * 60 * 60 * 1000;
const PIN_MAX_FAILURES = 5;

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64url(bytes: Uint8Array): string {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function pbkdf2(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key, 256,
  );
  return new Uint8Array(bits);
}
async function verifyPin(env: Env, pin: string): Promise<boolean> {
  const stored = env.HUB_DASHBOARD_PIN_HASH?.trim();
  if (!stored || !/^\d{4,12}$/.test(pin)) return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 600000) return false;
  try {
    const derived = await pbkdf2(pin, unb64(parts[2] ?? ""), iterations);
    return timingSafeEqual(b64(derived), parts[3] ?? "");
  } catch {
    return false;
  }
}
async function sessionKey(env: Env): Promise<CryptoKey> {
  const material = await sha256Hex(
    `${env.HUB_ADMIN_TOKEN ?? ""}|${env.HUB_DASHBOARD_PIN_HASH ?? ""}`,
  );
  return crypto.subtle.importKey(
    "raw", new TextEncoder().encode(material),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"],
  );
}
async function makeSessionCookie(env: Env): Promise<string> {
  const exp = Date.now() + PIN_SESSION_MS;
  const payload = String(exp);
  const sig = await crypto.subtle.sign(
    "HMAC", await sessionKey(env), new TextEncoder().encode(payload),
  );
  const value = `${payload}.${b64url(new Uint8Array(sig))}`;
  return `${PIN_COOKIE}=${value}; Path=/; Max-Age=${PIN_SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Lax`;
}
async function hasPinSession(req: Request, env: Env): Promise<boolean> {
  if (!env.HUB_DASHBOARD_PIN_HASH) return false;
  const cookie = req.headers.get("Cookie") ?? "";
  const m = new RegExp(`(?:^|;\\s*)${PIN_COOKIE}=([^;]+)`).exec(cookie);
  if (!m) return false;
  const [payload, sig] = (m[1] ?? "").split(".");
  const exp = Number(payload);
  if (!payload || !sig || !Number.isFinite(exp) || exp < Date.now()) return false;
  try {
    const sigBytes = unb64(sig.replace(/-/g, "+").replace(/_/g, "/"));
    return await crypto.subtle.verify(
      "HMAC", await sessionKey(env), sigBytes as BufferSource,
      new TextEncoder().encode(payload),
    );
  } catch {
    return false;
  }
}
function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ??
    req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ?? "unknown";
}
async function pinLockState(env: Env, ip: string): Promise<{ failures: number; lockedUntil: number }> {
  const r = await env.DB.prepare(
    "SELECT failures, locked_until FROM pin_attempts WHERE ip=?1",
  ).bind(ip).first<Row>().catch(() => null);
  return {
    failures: r ? num(r, "failures") : 0,
    lockedUntil: r ? num(r, "locked_until") : 0,
  };
}
async function recordPinFailure(env: Env, ip: string): Promise<number> {
  const cur = await pinLockState(env, ip);
  const failures = cur.failures + 1;
  let lockedUntil = 0;
  if (failures >= PIN_MAX_FAILURES) {
    const over = failures - PIN_MAX_FAILURES;
    const minutes = Math.min(60, 2 ** over);
    lockedUntil = Date.now() + minutes * 60 * 1000;
  }
  await env.DB.prepare(
    `INSERT INTO pin_attempts (ip, failures, locked_until, updated_at) VALUES (?1,?2,?3,?4)
     ON CONFLICT(ip) DO UPDATE SET failures=?2, locked_until=?3, updated_at=?4`,
  ).bind(ip, failures, lockedUntil, nowStr()).run().catch(() => undefined);
  await audit(env, "user", "dashboard-pin", "pin_failed", "dashboard", ip,
    `kegagalan ke-${failures}`).catch(() => undefined);
  return lockedUntil;
}
async function clearPinFailures(env: Env, ip: string): Promise<void> {
  await env.DB.prepare("DELETE FROM pin_attempts WHERE ip=?1").bind(ip).run()
    .catch(() => undefined);
}

const PIN_PAGE_CSS = `
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:flex;align-items:center;
justify-content:center;padding:20px;background:radial-gradient(900px 500px at 80% -10%,rgba(255,122,24,.25),transparent),#05060f;
color:#f8fafc;font-family:system-ui,-apple-system,'Segoe UI',sans-serif}
.card{width:100%;max-width:380px;background:rgba(16,24,39,.72);border:1px solid rgba(255,122,24,.35);
border-radius:22px;padding:28px 24px;backdrop-filter:blur(14px);box-shadow:0 18px 50px rgba(0,0,0,.5)}
.logo{width:52px;height:52px;border-radius:16px;display:flex;align-items:center;justify-content:center;
background:linear-gradient(135deg,#ff7a18,#ffb347);font-size:26px;font-weight:900;color:#1a0e02;margin-bottom:14px}
h1{font-size:20px;margin:0 0 6px}p{color:#94a3b8;font-size:14px;line-height:1.55;margin:0 0 18px}
label{font-size:13px;color:#cbd5e1;display:block;margin-bottom:6px}
input{width:100%;padding:14px;border-radius:14px;border:1px solid rgba(148,163,184,.35);
background:rgba(2,6,23,.7);color:#f8fafc;font-size:22px;letter-spacing:8px;text-align:center;outline:none}
input:focus{border-color:#ff7a18;box-shadow:0 0 0 3px rgba(255,122,24,.25)}
button{width:100%;margin-top:14px;padding:14px;border:0;border-radius:14px;cursor:pointer;
background:linear-gradient(135deg,#ff7a18,#ff9a3d);color:#1a0e02;font-size:16px;font-weight:800}
button:disabled{opacity:.55;cursor:wait}.err{color:#fda4af;font-size:14px;min-height:20px;margin-top:12px;text-align:center}
.small{font-size:12px;color:#64748b;margin-top:16px;text-align:center}a{color:#ffb347}
textarea{width:100%;min-height:84px;padding:12px;border-radius:14px;border:1px solid rgba(148,163,184,.35);
background:rgba(2,6,23,.7);color:#f8fafc;font-size:12px;word-break:break-all}`;

function pinPage(configured: boolean): Response {
  const body = configured
    ? `<form id="f"><label for="pin">PIN dashboard</label>
       <input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="current-password"
         pattern="[0-9]{4,12}" maxlength="12" required autofocus placeholder="••••••">
       <button id="b" type="submit">Buka dashboard</button>
       <div class="err" id="e" role="alert"></div></form>
       <script>
       const f=document.getElementById('f'),e=document.getElementById('e'),b=document.getElementById('b');
       f.addEventListener('submit',async(ev)=>{ev.preventDefault();b.disabled=true;e.textContent='';
         try{const r=await fetch('/pin/verify',{method:'POST',headers:{'Content-Type':'application/json'},
           body:JSON.stringify({pin:document.getElementById('pin').value})});
           const d=await r.json().catch(()=>({}));
           if(r.ok){location.replace('/');return;}
           e.textContent=d.error||'PIN salah.';
         }catch(_){e.textContent='Tidak bisa menghubungi server.';}
         b.disabled=false;document.getElementById('pin').select();});
       </script>`
    : `<p>PIN dashboard belum dikonfigurasi di server ini. Pemilik server: buat hash PIN di
       <a href="/pin/buat-hash">/pin/buat-hash</a>, lalu pasang sebagai secret
       <b>HUB_DASHBOARD_PIN_HASH</b> di dashboard Cloudflare.</p>`;
  const html = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Muse Agent Hub — PIN</title>
<style>${PIN_PAGE_CSS}</style></head><body><main class="card">
<div class="logo">M</div><h1>Muse Agent Hub</h1>
<p>Dashboard ini terkunci. Masukkan PIN untuk melanjutkan.</p>${body}
<div class="small">Muse Agent Hub v${VERSION} · rumah Cloudflare Worker</div>
</main></body></html>`;
  return new Response(html, {
    status: 401,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function pinHashToolPage(): Response {
  const html = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Buat hash PIN — Muse Agent Hub</title>
<style>${PIN_PAGE_CSS}</style></head><body><main class="card">
<div class="logo">M</div><h1>Buat hash PIN dashboard</h1>
<p>Pilih PIN 6–12 digit. Hash dihitung di browser ini saja, PIN tidak dikirim ke server.
Tempel hasil hash sebagai secret <b>HUB_DASHBOARD_PIN_HASH</b> di dashboard Cloudflare
(Workers &amp; Pages → muse-agent-hub → Settings → Variables and Secrets), lalu deploy ulang bila diminta.</p>
<form id="f"><label for="pin">PIN baru</label>
<input id="pin" type="password" inputmode="numeric" pattern="[0-9]{6,12}" maxlength="12" required autofocus placeholder="••••••">
<label for="pin2" style="margin-top:12px">Ulangi PIN</label>
<input id="pin2" type="password" inputmode="numeric" pattern="[0-9]{6,12}" maxlength="12" required placeholder="••••••">
<button id="b" type="submit">Buat hash</button><div class="err" id="e" role="alert"></div></form>
<label for="out" style="margin-top:14px">Hasil hash (tempel sebagai secret)</label>
<textarea id="out" readonly placeholder="Hasil hash muncul di sini"></textarea>
<button id="copy" type="button">Salin hash</button>
<div class="small">Muse Agent Hub v${VERSION}</div></main>
<script>
const $=id=>document.getElementById(id);
$('f').addEventListener('submit',async(ev)=>{ev.preventDefault();$('e').textContent='';
  const pin=$('pin').value;
  if(pin!==$('pin2').value){$('e').textContent='PIN tidak sama.';return;}
  $('b').disabled=true;
  try{
    const salt=crypto.getRandomValues(new Uint8Array(16));
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(pin),'PBKDF2',false,['deriveBits']);
    const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt,iterations:100000},key,256);
    const b64=a=>btoa(String.fromCharCode(...a));
    $('out').value='pbkdf2-sha256$100000$'+b64(salt)+'$'+b64(new Uint8Array(bits));
  }catch(_){$('e').textContent='Browser tidak mendukung WebCrypto.';}
  $('b').disabled=false;});
$('copy').addEventListener('click',async()=>{if($('out').value){await navigator.clipboard.writeText($('out').value);$('copy').textContent='Tersalin';}});
</script></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handlePin(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/pin/buat-hash" && req.method === "GET") return pinHashToolPage();
  if (url.pathname === "/pin/logout" && req.method === "POST") {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": `${PIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  }
  if (url.pathname === "/pin/verify" && req.method === "POST") {
    if (!env.HUB_DASHBOARD_PIN_HASH) {
      return errJson(503, "PIN dashboard belum dikonfigurasi di server.");
    }
    const ip = clientIp(req);
    const state = await pinLockState(env, ip);
    if (state.lockedUntil > Date.now()) {
      const menit = Math.max(1, Math.ceil((state.lockedUntil - Date.now()) / 60000));
      return errJson(429, `Terlalu banyak PIN salah. Coba lagi dalam ${menit} menit.`);
    }
    let pin = "";
    try {
      const body = (await req.json()) as { pin?: unknown };
      pin = typeof body.pin === "string" ? body.pin : "";
    } catch { /* body tidak valid = PIN salah */ }
    if (await verifyPin(env, pin)) {
      await clearPinFailures(env, ip);
      await audit(env, "user", "dashboard-pin", "pin_ok", "dashboard", ip).catch(() => undefined);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": await makeSessionCookie(env),
          "Cache-Control": "no-store",
        },
      });
    }
    const lockedUntil = await recordPinFailure(env, ip);
    if (lockedUntil > Date.now()) {
      const menit = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 60000));
      return errJson(429, `PIN salah. Terkunci, coba lagi dalam ${menit} menit.`);
    }
    return errJson(401, "PIN salah.");
  }
  return pinPage(Boolean(env.HUB_DASHBOARD_PIN_HASH));
}

// ---------- entry ----------
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") return errJson(405, "method not allowed: POST /mcp");
        return await handleMcp(req, env, ctx);
      }
      if (url.pathname === "/ws") {
        const token = url.searchParams.get("token");
        if (!env.HUB_ADMIN_TOKEN || !token || !timingSafeEqual(token, env.HUB_ADMIN_TOKEN)) {
          return errJson(401, "unauthorized: valid ?token= required");
        }
        if (!env.HUB_SOCKET) {
          return json(501, {
            error: "realtime WebSocket tidak tersedia di deployment ini; pakai polling GET /api/events?since=<cursor>",
            capabilities: capabilities(env),
          });
        }
        if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return errJson(426, "upgrade websocket diperlukan");
        }
        const stub = env.HUB_SOCKET.get(env.HUB_SOCKET.idFromName("hub"));
        return await stub.fetch(req);
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        return await handleApi(req, env, ctx, url);
      }
      if (url.pathname === "/sites" || url.pathname.startsWith("/sites/")) {
        if (req.method !== "GET") return errJson(405, "method not allowed");
        return await serveSite(env, url);
      }
      if (url.pathname === "/pin" || url.pathname.startsWith("/pin/")) {
        return await handlePin(req, env, url);
      }
      // Gerbang PIN: bundle dashboard hanya untuk sesi PIN valid.
      if (!(await hasPinSession(req, env))) {
        const accept = req.headers.get("Accept") ?? "";
        if (req.method === "GET" && accept.includes("text/html")) {
          return pinPage(Boolean(env.HUB_DASHBOARD_PIN_HASH));
        }
        return errJson(401, "dashboard terkunci PIN");
      }
      if (env.ASSETS) return await env.ASSETS.fetch(req);
      return errJson(404, "frontend tidak disajikan instance ini; API tersedia di /api");
    } catch (e) {
      if (e instanceof HubError) return errJson(e.status, e.message);
      console.error("hub worker error", e instanceof Error ? e.message : String(e));
      return errJson(500, "internal error");
    }
  },
};
