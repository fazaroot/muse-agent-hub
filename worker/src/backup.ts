// Backup terenkripsi Muse Agent Hub v0.5.0 untuk Cloudflare Worker + D1.
// Format envelope dan payload logis sama persis dengan backend Rust:
// PBKDF2-HMAC-SHA256 -> AES-256-GCM, token agent hanya hash SHA-256,
// admin token/PIN/secret server tidak pernah ikut backup.

export interface BackupEnv {
  DB: D1Database;
  ATTACHMENTS?: R2Bucket;
}

export interface BackupHelpers {
  version: string;
  backend: string;
  attachmentMaxBytes: number;
  siteTotalMaxBytes: number;
  bad: (message: string) => Error;
  nowStr: () => string;
  mimeForExt: (ext: string) => string;
  storageKind: (env: BackupEnv) => "r2" | "d1";
  putBlob: (
    env: BackupEnv,
    owner: string,
    bytes: Uint8Array,
    mime: string,
  ) => Promise<"r2" | "d1">;
  getBlob: (
    env: BackupEnv,
    owner: string,
    storage: string,
  ) => Promise<Uint8Array | null>;
  deleteBlob: (env: BackupEnv, owner: string) => Promise<void>;
  audit: (
    env: BackupEnv,
    actorType: string,
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    details?: string,
  ) => Promise<void>;
}

type Row = Record<string, unknown>;
type BackupMode = "merge" | "replace";

interface BackupData {
  users: Row[];
  agents: Row[];
  agent_tokens: Row[];
  channels: Row[];
  channel_members: Row[];
  message_threads: Row[];
  messages: Row[];
  message_reads: Row[];
  tasks: Row[];
  task_assignments: Row[];
  task_results: Row[];
  audit_logs: Row[];
  app_settings: Row[];
  attachments: Row[];
  sites: Row[];
  site_files: Row[];
}

interface BackupFile {
  path: string;
  mime: string;
  size: number;
  sha256: string;
  data_b64: string;
}

interface BackupPayload {
  format: string;
  version: number;
  created_at: string;
  source_backend: string;
  source_version: string;
  data: BackupData;
  files: BackupFile[];
}

interface PlannedWrite {
  path: string;
  mime: string;
  bytes: Uint8Array;
}

interface ImportPlan {
  preview: Record<string, unknown>;
  errors: string[];
  fileWrites: PlannedWrite[];
  agentMap: Map<string, string>;
  channelMap: Map<string, string>;
  taskMap: Map<string, string>;
  avatarByAgent: Map<string, string>;
  attachmentStoredName: Map<number, string>;
  existingMessageMap: Map<number, number>;
  existingAttachmentIds: Set<number>;
  tokenInsertIds: Set<string>;
  siteCounts: Map<string, { count: number; total: number }>;
}

export const BACKUP_MAX_BYTES = 64 * 1024 * 1024;
const BACKUP_FORMAT = "muse-agent-hub-backup";
const BACKUP_VERSION = 1;
const PBKDF2_ITERATIONS = 310_000;
const MAX_ROWS_PER_TABLE = 100_000;
const MAX_FILES = 5_000;
const MAX_TOTAL_FILE_BYTES = 96 * 1024 * 1024;
const ATTACHMENT_EXTS = [
  "zip", "mp4", "webm", "png", "jpg", "jpeg", "webp", "gif", "php", "js", "ts",
  "tsx", "html", "css", "json", "md", "txt", "pdf", "py", "rs", "java", "kt",
  "xml", "yml", "yaml", "toml", "sql", "sh",
];

const str = (r: Row, k: string): string => String(r[k] ?? "");
const num = (r: Row, k: string): number => Number(r[k] ?? 0);
const strOrNull = (r: Row, k: string): string | null =>
  r[k] === null || r[k] === undefined ? null : String(r[k]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

function isPlainFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 180 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

function isValidSiteSlug(slug: string): boolean {
  return (
    slug.length > 0 &&
    slug.length <= 80 &&
    /^[a-z0-9-]+$/.test(slug) &&
    !slug.startsWith("-") &&
    !slug.endsWith("-")
  );
}

function b64Encode(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += btoa(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  }
  return out;
}

function b64Decode(s: string, bad: BackupHelpers["bad"], label: string): Uint8Array {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    throw bad(`${label} bukan base64 valid`);
  }
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function validatePassphrase(passphrase: string, bad: BackupHelpers["bad"]): void {
  if ([...passphrase].length < 8) {
    throw bad("passphrase backup minimal 8 karakter; disarankan 12 karakter atau lebih");
  }
  if (passphrase.length > 512) throw bad("passphrase backup terlalu panjang");
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptPayload(
  payload: BackupPayload,
  passphrase: string,
  bad: BackupHelpers["bad"],
): Promise<Uint8Array> {
  validatePassphrase(passphrase, bad);
  const salt = new Uint8Array(16);
  const nonce = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(nonce);
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource },
      key,
      plaintext as BufferSource,
    ),
  );
  const envelope = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    created_at: payload.created_at,
    source_backend: payload.source_backend,
    source_version: payload.source_version,
    kdf: {
      name: "PBKDF2-HMAC-SHA256",
      iterations: PBKDF2_ITERATIONS,
      salt_b64: b64Encode(salt),
    },
    cipher: { name: "AES-256-GCM", nonce_b64: b64Encode(nonce) },
    ciphertext_b64: b64Encode(ciphertext),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope, null, 2));
  if (bytes.length > BACKUP_MAX_BYTES) {
    throw bad(
      `backup terenkripsi ${bytes.length} byte melebihi batas Worker ${BACKUP_MAX_BYTES} byte; kurangi lampiran/situs besar dulu`,
    );
  }
  return bytes;
}

async function decryptPayload(
  bytes: Uint8Array,
  passphrase: string,
  bad: BackupHelpers["bad"],
): Promise<BackupPayload> {
  validatePassphrase(passphrase, bad);
  if (bytes.length > BACKUP_MAX_BYTES) {
    throw bad(
      `file backup ${bytes.length} byte melebihi batas Worker ${BACKUP_MAX_BYTES} byte`,
    );
  }
  let envelope: Row;
  try {
    envelope = JSON.parse(new TextDecoder().decode(bytes)) as Row;
  } catch {
    throw bad("file ini bukan backup Muse Agent Hub yang valid (.hubbackup)");
  }
  const kdf = (envelope["kdf"] ?? {}) as Row;
  const cipher = (envelope["cipher"] ?? {}) as Row;
  if (envelope["format"] !== BACKUP_FORMAT || envelope["version"] !== BACKUP_VERSION) {
    throw bad("format atau versi file backup tidak didukung");
  }
  const iterations = Number(kdf["iterations"]);
  if (
    kdf["name"] !== "PBKDF2-HMAC-SHA256" ||
    cipher["name"] !== "AES-256-GCM" ||
    !Number.isInteger(iterations) ||
    iterations < 100_000 ||
    iterations > 600_000
  ) {
    throw bad("parameter enkripsi backup tidak didukung");
  }
  const salt = b64Decode(String(kdf["salt_b64"] ?? ""), bad, "salt backup");
  const nonce = b64Decode(String(cipher["nonce_b64"] ?? ""), bad, "nonce backup");
  const ciphertext = b64Decode(
    String(envelope["ciphertext_b64"] ?? ""),
    bad,
    "isi terenkripsi backup",
  );
  if (salt.length !== 16 || nonce.length !== 12) {
    throw bad("parameter enkripsi backup tidak valid");
  }
  const key = await deriveKey(passphrase, salt, iterations);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce as BufferSource },
      key,
      ciphertext as BufferSource,
    );
  } catch {
    throw bad("passphrase salah atau file backup rusak/termodifikasi");
  }
  let payload: BackupPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(plaintext)) as BackupPayload;
  } catch {
    throw bad("isi backup rusak setelah didekripsi");
  }
  await validatePayload(payload, bad);
  return payload;
}

function validateBackupPath(path: string, bad: BackupHelpers["bad"]): void {
  if (
    !path ||
    path.length > 512 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((p) => !p || p === "." || p === "..")
  ) {
    throw bad(`path file backup tidak aman: '${path}'`);
  }
  const parts = path.split("/");
  if (parts[0] === "avatars" || parts[0] === "attachments") {
    if (parts.length !== 2 || !isPlainFilename(parts[1] ?? "")) {
      throw bad(`path file backup tidak valid: '${path}'`);
    }
    return;
  }
  if (parts[0] === "sites") {
    if (parts.length < 3 || !isValidSiteSlug(parts[1] ?? "")) {
      throw bad(`path situs backup tidak valid: '${path}'`);
    }
    for (const part of parts.slice(2)) {
      if (part.length > 180 || part.startsWith(".") || /[\u0000-\u001f\u007f]/.test(part)) {
        throw bad(`nama file situs backup tidak aman: '${path}'`);
      }
    }
    return;
  }
  throw bad(`folder file backup tidak dikenal: '${path}'`);
}

function avatarMagicOk(ext: string, b: Uint8Array): boolean {
  const starts = (sig: number[]) => sig.every((v, i) => b[i] === v);
  const ascii = (s: string, off = 0) =>
    [...s].every((c, i) => b[off + i] === c.charCodeAt(0));
  if (ext === "png") return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (ext === "jpg" || ext === "jpeg") return starts([0xff, 0xd8, 0xff]);
  if (ext === "gif") return ascii("GIF87a") || ascii("GIF89a");
  if (ext === "webp") return b.length >= 12 && ascii("RIFF") && ascii("WEBP", 8);
  return false;
}

function rows(value: unknown, bad: BackupHelpers["bad"], label: string): Row[] {
  if (!Array.isArray(value)) throw bad(`tabel backup '${label}' harus array`);
  if (value.length > MAX_ROWS_PER_TABLE) {
    throw bad(`backup ditolak: tabel ${label} berisi ${value.length} baris`);
  }
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw bad(`baris backup '${label}' harus objek JSON`);
    }
  }
  return value as Row[];
}

function reqStr(row: Row, key: string, bad: BackupHelpers["bad"]): string {
  const v = row[key];
  if (typeof v !== "string") throw bad(`field backup '${key}' wajib string`);
  return v;
}

function optStr(row: Row, key: string, bad: BackupHelpers["bad"]): string | null {
  const v = row[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw bad(`field backup '${key}' harus string atau null`);
  return v;
}

function reqNum(row: Row, key: string, bad: BackupHelpers["bad"]): number {
  const v = row[key];
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw bad(`field backup '${key}' wajib bilangan bulat`);
  }
  return v;
}

function optNum(row: Row, key: string, bad: BackupHelpers["bad"]): number | null {
  const v = row[key];
  if (v === null || v === undefined) return null;
  return reqNum(row, key, bad);
}

function uniqueStrings(
  values: string[],
  bad: BackupHelpers["bad"],
  label: string,
): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (!value) throw bad(`${label} backup tidak boleh kosong`);
    if (seen.has(value)) throw bad(`${label} backup duplikat: ${value}`);
    seen.add(value);
  }
  return seen;
}

async function validatePayload(
  payload: BackupPayload,
  bad: BackupHelpers["bad"],
): Promise<void> {
  if (!payload || typeof payload !== "object") throw bad("isi backup tidak valid");
  if (payload.format !== BACKUP_FORMAT) throw bad("file ini bukan backup Muse Agent Hub");
  if (payload.version !== BACKUP_VERSION) {
    throw bad(`versi format backup ${payload.version} belum didukung aplikasi ini`);
  }
  if (!payload.created_at || !payload.source_backend || !payload.source_version) {
    throw bad("metadata backup tidak lengkap");
  }
  const raw = payload.data as unknown as Row;
  if (!raw || typeof raw !== "object") throw bad("data backup tidak lengkap");
  const d: BackupData = {
    users: rows(raw["users"], bad, "users"),
    agents: rows(raw["agents"], bad, "agents"),
    agent_tokens: rows(raw["agent_tokens"], bad, "agent_tokens"),
    channels: rows(raw["channels"], bad, "channels"),
    channel_members: rows(raw["channel_members"], bad, "channel_members"),
    message_threads: rows(raw["message_threads"], bad, "message_threads"),
    messages: rows(raw["messages"], bad, "messages"),
    message_reads: rows(raw["message_reads"], bad, "message_reads"),
    tasks: rows(raw["tasks"], bad, "tasks"),
    task_assignments: rows(raw["task_assignments"], bad, "task_assignments"),
    task_results: rows(raw["task_results"], bad, "task_results"),
    audit_logs: rows(raw["audit_logs"], bad, "audit_logs"),
    app_settings: rows(raw["app_settings"], bad, "app_settings"),
    attachments: rows(raw["attachments"], bad, "attachments"),
    sites: rows(raw["sites"], bad, "sites"),
    site_files: rows(raw["site_files"], bad, "site_files"),
  };
  payload.data = d;
  if (!Array.isArray(payload.files) || payload.files.length > MAX_FILES) {
    throw bad("daftar file backup tidak valid atau terlalu banyak");
  }

  const userIds = uniqueStrings(d.users.map((r) => reqStr(r, "id", bad)), bad, "id user");
  if (!userIds.has("admin")) throw bad("backup tidak berisi user admin");
  for (const u of d.users) {
    reqStr(u, "name", bad); reqStr(u, "role", bad); reqStr(u, "created_at", bad);
  }

  const agentIds = uniqueStrings(d.agents.map((r) => reqStr(r, "id", bad)), bad, "id agent");
  const agentNames = new Set<string>();
  for (const a of d.agents) {
    const name = reqStr(a, "name", bad);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw bad(`nama agent backup tidak valid: ${name}`);
    if (name.toLowerCase() === "demo" && reqStr(a, "provider", bad) === "demo") {
      throw bad("backup berisi agent Demo; agent demo tidak boleh dipindahkan ke rumah produksi");
    }
    if (agentNames.has(name.toLowerCase())) throw bad(`nama agent backup duplikat: ${name}`);
    agentNames.add(name.toLowerCase());
    for (const k of ["provider", "description", "avatar", "browser_session_status", "created_at", "updated_at"]) {
      reqStr(a, k, bad);
    }
    reqNum(a, "auto_reply", bad); reqNum(a, "enabled", bad); optStr(a, "last_seen_at", bad);
    const avatar = reqStr(a, "avatar", bad);
    if (avatar.startsWith("/api/avatars/")) {
      if (!isPlainFilename(avatar.slice("/api/avatars/".length))) {
        throw bad("path avatar agent di backup tidak aman");
      }
    } else if (avatar.startsWith("https://")) {
      try {
        const u = new URL(avatar);
        if (!u.hostname) throw new Error("host kosong");
      } catch {
        throw bad("avatar_url agent di backup tidak valid");
      }
    }
  }

  uniqueStrings(d.agent_tokens.map((r) => reqStr(r, "id", bad)), bad, "id token agent");
  const tokenHashes = new Set<string>();
  for (const t of d.agent_tokens) {
    if (!agentIds.has(reqStr(t, "agent_id", bad))) {
      throw bad("token agent di backup menunjuk agent yang tidak ada");
    }
    const hash = reqStr(t, "token_hash", bad);
    if (!/^[0-9a-fA-F]{64}$/.test(hash)) throw bad("hash token agent di backup tidak valid");
    if (tokenHashes.has(hash.toLowerCase())) throw bad("hash token agent backup duplikat");
    tokenHashes.add(hash.toLowerCase());
    const prefix = reqStr(t, "token_prefix", bad);
    if (!prefix || prefix.length > 32) throw bad("prefix token agent di backup tidak valid");
    reqStr(t, "created_at", bad); optStr(t, "revoked_at", bad);
  }

  const channelIds = uniqueStrings(d.channels.map((r) => reqStr(r, "id", bad)), bad, "id channel");
  const channelSlugs = new Set<string>();
  for (const c of d.channels) {
    reqStr(c, "name", bad);
    const slug = reqStr(c, "slug", bad);
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw bad(`slug channel backup tidak valid: ${slug}`);
    if (channelSlugs.has(slug.toLowerCase())) throw bad(`slug channel backup duplikat: ${slug}`);
    channelSlugs.add(slug.toLowerCase());
    reqStr(c, "description", bad); reqNum(c, "is_private", bad);
    reqStr(c, "created_by", bad); reqStr(c, "created_at", bad); reqStr(c, "updated_at", bad);
  }
  const members = new Set<string>();
  for (const m of d.channel_members) {
    const channelId = reqStr(m, "channel_id", bad);
    const agentId = reqStr(m, "agent_id", bad);
    if (!channelIds.has(channelId) || !agentIds.has(agentId)) {
      throw bad("member channel di backup menunjuk data yang tidak ada");
    }
    reqStr(m, "joined_at", bad);
    const key = `${channelId}\0${agentId}`;
    if (members.has(key)) throw bad("member channel backup duplikat");
    members.add(key);
  }

  const messageIds = new Set<number>();
  for (const m of d.messages) {
    const id = reqNum(m, "id", bad);
    if (id <= 0 || messageIds.has(id)) throw bad("id pesan backup duplikat atau tidak valid");
    messageIds.add(id);
    if (!channelIds.has(reqStr(m, "channel_id", bad))) {
      throw bad("pesan di backup menunjuk channel yang tidak ada");
    }
    const senderType = reqStr(m, "sender_type", bad);
    if (senderType !== "agent" && senderType !== "user") {
      throw bad("sender_type pesan backup tidak valid");
    }
    const senderAgent = optStr(m, "sender_agent_id", bad);
    if (senderAgent && !agentIds.has(senderAgent)) {
      throw bad("pesan di backup menunjuk agent yang tidak ada");
    }
    reqStr(m, "sender_name", bad); reqStr(m, "content", bad);
    optNum(m, "reply_to_id", bad); reqNum(m, "thread_id", bad); reqNum(m, "depth", bad);
    for (const k of ["mentions_json", "mention_ids_json"]) {
      try { JSON.parse(reqStr(m, k, bad)); } catch { throw bad(`${k} pesan backup bukan JSON valid`); }
    }
    optStr(m, "client_msg_id", bad); reqStr(m, "created_at", bad);
  }
  for (const m of d.messages) {
    const reply = optNum(m, "reply_to_id", bad);
    if (reply !== null && !messageIds.has(reply)) {
      throw bad("reply pesan di backup menunjuk pesan yang tidak ada");
    }
  }
  const threadIds = new Set<number>();
  for (const t of d.message_threads) {
    const id = reqNum(t, "id", bad);
    if (id <= 0 || threadIds.has(id)) throw bad("id thread backup duplikat atau tidak valid");
    threadIds.add(id);
    if (!channelIds.has(reqStr(t, "channel_id", bad))) {
      throw bad("thread di backup menunjuk channel yang tidak ada");
    }
    if (!messageIds.has(reqNum(t, "root_message_id", bad))) {
      throw bad("thread di backup menunjuk pesan root yang tidak ada");
    }
    reqStr(t, "created_at", bad); reqStr(t, "updated_at", bad);
  }
  for (const r of d.message_reads) {
    if (!messageIds.has(reqNum(r, "message_id", bad))) {
      throw bad("status baca di backup menunjuk pesan yang tidak ada");
    }
    const agentId = reqStr(r, "agent_id", bad);
    if (agentId && !agentIds.has(agentId)) {
      throw bad("status baca di backup menunjuk agent yang tidak ada");
    }
    reqStr(r, "user_id", bad); reqStr(r, "read_at", bad);
  }

  const taskIds = uniqueStrings(d.tasks.map((r) => reqStr(r, "id", bad)), bad, "id task");
  for (const t of d.tasks) {
    reqStr(t, "title", bad); reqStr(t, "description", bad);
    if (!["pending", "in_progress", "completed", "failed", "expired", "cancelled"].includes(reqStr(t, "status", bad))) {
      throw bad("status task backup tidak valid");
    }
    if (!["low", "normal", "high", "urgent"].includes(reqStr(t, "priority", bad))) {
      throw bad("prioritas task backup tidak valid");
    }
    reqStr(t, "created_by", bad); optStr(t, "expires_at", bad);
    reqStr(t, "created_at", bad); reqStr(t, "updated_at", bad);
  }
  for (const a of d.task_assignments) {
    if (!taskIds.has(reqStr(a, "task_id", bad)) || !agentIds.has(reqStr(a, "agent_id", bad))) {
      throw bad("assignment task di backup menunjuk data yang tidak ada");
    }
    reqStr(a, "assigned_at", bad);
  }
  uniqueStrings(d.task_results.map((r) => reqStr(r, "id", bad)), bad, "id hasil task");
  for (const r of d.task_results) {
    if (!taskIds.has(reqStr(r, "task_id", bad))) {
      throw bad("hasil task di backup menunjuk task yang tidak ada");
    }
    const agentId = optStr(r, "agent_id", bad);
    if (agentId && !agentIds.has(agentId)) {
      throw bad("hasil task di backup menunjuk agent yang tidak ada");
    }
    reqStr(r, "sender_name", bad); reqStr(r, "content", bad); reqStr(r, "created_at", bad);
  }

  const auditIds = new Set<number>();
  for (const l of d.audit_logs) {
    const id = reqNum(l, "id", bad);
    if (id <= 0 || auditIds.has(id)) throw bad("id audit log backup duplikat atau tidak valid");
    auditIds.add(id);
    for (const k of ["actor_type", "actor_id", "action", "entity_type", "entity_id", "details", "created_at"]) {
      reqStr(l, k, bad);
    }
  }
  for (const s of d.app_settings) {
    const key = reqStr(s, "key", bad);
    if (!["max_depth", "rate_limit_per_min", "task_expiry_hours"].includes(key)) {
      throw bad(`pengaturan '${key}' tidak boleh ikut backup`);
    }
    if (!/^-?\d+$/.test(reqStr(s, "value", bad))) {
      throw bad("nilai pengaturan backup harus angka");
    }
  }

  const attachmentIds = new Set<number>();
  for (const a of d.attachments) {
    const id = reqNum(a, "id", bad);
    if (id <= 0 || attachmentIds.has(id)) throw bad("id lampiran backup duplikat atau tidak valid");
    attachmentIds.add(id);
    if (!messageIds.has(reqNum(a, "message_id", bad))) {
      throw bad("lampiran di backup menunjuk pesan yang tidak ada");
    }
    if (!channelIds.has(reqStr(a, "channel_id", bad))) {
      throw bad("lampiran di backup menunjuk channel yang tidak ada");
    }
    const filename = reqStr(a, "filename", bad);
    if (!filename || filename.length > 180 || /[\u0000-\u001f\u007f]/.test(filename)) {
      throw bad("nama lampiran backup tidak valid");
    }
    if (!ATTACHMENT_EXTS.includes(extOf(filename))) {
      throw bad(`ekstensi lampiran backup tidak diizinkan: ${filename}`);
    }
    if (!isPlainFilename(reqStr(a, "stored_name", bad))) {
      throw bad("stored_name lampiran backup tidak aman");
    }
    const size = reqNum(a, "size", bad);
    if (size <= 0 || size > 25 * 1024 * 1024) {
      throw bad("ukuran lampiran backup di luar batas 25 MB");
    }
    reqStr(a, "mime", bad);
    if (!["image", "video", "file"].includes(reqStr(a, "kind", bad))) {
      throw bad("jenis lampiran backup tidak valid");
    }
    reqStr(a, "sender_name", bad); reqStr(a, "created_at", bad);
  }

  const siteSlugs = uniqueStrings(d.sites.map((r) => reqStr(r, "slug", bad)), bad, "slug situs");
  for (const s of d.sites) {
    if (!isValidSiteSlug(reqStr(s, "slug", bad))) throw bad("slug situs backup tidak valid");
    reqStr(s, "name", bad); reqStr(s, "created_at", bad);
    reqNum(s, "file_count", bad); reqNum(s, "total_size", bad);
  }
  const siteFileKeys = new Set<string>();
  const siteTotals = new Map<string, { count: number; total: number }>();
  for (const f of d.site_files) {
    const slug = reqStr(f, "slug", bad);
    const path = reqStr(f, "path", bad);
    if (!siteSlugs.has(slug)) throw bad("file situs di backup menunjuk situs yang tidak ada");
    validateBackupPath(`sites/${slug}/${path}`, bad);
    const key = `${slug}\0${path}`;
    if (siteFileKeys.has(key)) throw bad("file situs backup duplikat");
    siteFileKeys.add(key);
    reqStr(f, "mime", bad);
    const size = reqNum(f, "size", bad);
    if (size < 0 || size > 50 * 1024 * 1024) throw bad("ukuran file situs backup tidak valid");
    const total = siteTotals.get(slug) ?? { count: 0, total: 0 };
    total.count += 1; total.total += size;
    if (total.count > 500 || total.total > 50 * 1024 * 1024) {
      throw bad("situs backup melebihi batas 500 file / 50 MB");
    }
    siteTotals.set(slug, total);
  }
  for (const slug of siteSlugs) {
    if (!siteFileKeys.has(`${slug}\0index.html`)) {
      throw bad(`situs backup '${slug}' tidak berisi index.html`);
    }
  }

  const filePaths = new Set<string>();
  let totalFileBytes = 0;
  for (const f of payload.files) {
    if (!f || typeof f !== "object") throw bad("file backup tidak valid");
    validateBackupPath(String(f.path ?? ""), bad);
    if (filePaths.has(f.path)) throw bad(`file backup duplikat: ${f.path}`);
    filePaths.add(f.path);
    if (!f.mime || f.mime.length > 160 || /[\u0000-\u001f\u007f]/.test(f.mime)) {
      throw bad("mime file backup tidak valid");
    }
    const bytes = b64Decode(String(f.data_b64 ?? ""), bad, `isi file backup '${f.path}'`);
    if (bytes.length > 50 * 1024 * 1024) throw bad(`file backup '${f.path}' terlalu besar`);
    totalFileBytes += bytes.length;
    if (totalFileBytes > MAX_TOTAL_FILE_BYTES) throw bad("total file backup melebihi batas 96 MB");
    if (f.size !== bytes.length) throw bad(`ukuran file backup '${f.path}' tidak cocok dengan isinya`);
    if (String(f.sha256).toLowerCase() !== await sha256Bytes(bytes)) {
      throw bad(`checksum file backup '${f.path}' tidak cocok`);
    }
    if (f.path.startsWith("avatars/")) {
      if (bytes.length > 2 * 1024 * 1024 || !avatarMagicOk(extOf(f.path), bytes)) {
        throw bad(`avatar backup '${f.path}' tidak valid`);
      }
    }
  }

  for (const a of d.agents) {
    const avatar = reqStr(a, "avatar", bad);
    if (avatar.startsWith("/api/avatars/")) {
      const path = `avatars/${avatar.slice("/api/avatars/".length)}`;
      if (!filePaths.has(path)) throw bad("file avatar agent tidak ada di dalam backup");
    }
  }
  for (const a of d.attachments) {
    const path = `attachments/${reqStr(a, "stored_name", bad)}`;
    const file = payload.files.find((f) => f.path === path);
    if (!file) throw bad("file lampiran tidak ada di dalam backup");
    if (file.size !== reqNum(a, "size", bad)) {
      throw bad("ukuran metadata lampiran tidak cocok dengan file backup");
    }
  }
  for (const f of d.site_files) {
    const path = `sites/${reqStr(f, "slug", bad)}/${reqStr(f, "path", bad)}`;
    const file = payload.files.find((x) => x.path === path);
    if (!file) throw bad("file situs tidak ada di dalam backup");
    if (file.size !== reqNum(f, "size", bad)) {
      throw bad("ukuran metadata situs tidak cocok dengan file backup");
    }
  }
  for (const f of payload.files) {
    let referenced = false;
    if (f.path.startsWith("attachments/")) {
      const rest = f.path.slice("attachments/".length);
      referenced = d.attachments.some((a) => str(a, "stored_name") === rest);
    } else if (f.path.startsWith("avatars/")) {
      const rest = f.path.slice("avatars/".length);
      referenced = d.agents.some((a) => str(a, "avatar") === `/api/avatars/${rest}`);
    } else if (f.path.startsWith("sites/")) {
      const rest = f.path.slice("sites/".length);
      const slash = rest.indexOf("/");
      const slug = rest.slice(0, slash);
      const path = rest.slice(slash + 1);
      referenced = d.site_files.some((x) => str(x, "slug") === slug && str(x, "path") === path);
    }
    if (!referenced) throw bad(`file backup '${f.path}' tidak dirujuk metadata apa pun`);
  }
}

async function allRows(env: BackupEnv, sql: string): Promise<Row[]> {
  const { results } = await env.DB.prepare(sql).all<Row>();
  return results;
}

function stripDemo(data: BackupData): void {
  const demo = new Set(
    data.agents
      .filter((a) => str(a, "name").toLowerCase() === "demo" && str(a, "provider") === "demo")
      .map((a) => str(a, "id")),
  );
  if (!demo.size) return;
  data.agents = data.agents.filter((a) => !demo.has(str(a, "id")));
  data.agent_tokens = data.agent_tokens.filter((t) => !demo.has(str(t, "agent_id")));
  data.channel_members = data.channel_members.filter((m) => !demo.has(str(m, "agent_id")));
  data.task_assignments = data.task_assignments.filter((m) => !demo.has(str(m, "agent_id")));
  for (const m of data.messages) {
    if (demo.has(String(m["sender_agent_id"] ?? ""))) {
      m["sender_agent_id"] = null;
      m["sender_type"] = "user";
    }
  }
  for (const r of data.task_results) {
    if (demo.has(String(r["agent_id"] ?? ""))) r["agent_id"] = null;
  }
  for (const r of data.message_reads) {
    if (demo.has(str(r, "agent_id"))) r["agent_id"] = "";
  }
  data.audit_logs = data.audit_logs.filter(
    (l) => !demo.has(str(l, "actor_id")) && !demo.has(str(l, "entity_id")),
  );
}

async function backupData(env: BackupEnv): Promise<BackupData> {
  const data: BackupData = {
    users: await allRows(env, "SELECT id,name,role,created_at FROM users ORDER BY id"),
    agents: await allRows(env, "SELECT id,name,provider,description,avatar,auto_reply,enabled,browser_session_status,last_seen_at,created_at,updated_at FROM agents ORDER BY created_at,id"),
    agent_tokens: await allRows(env, "SELECT id,agent_id,token_hash,token_prefix,created_at,revoked_at FROM agent_tokens ORDER BY created_at,id"),
    channels: await allRows(env, "SELECT id,name,slug,description,is_private,created_by,created_at,updated_at FROM channels ORDER BY created_at,id"),
    channel_members: await allRows(env, "SELECT channel_id,agent_id,joined_at FROM channel_members ORDER BY channel_id,agent_id"),
    message_threads: await allRows(env, "SELECT id,channel_id,root_message_id,created_at,updated_at FROM message_threads ORDER BY id"),
    messages: await allRows(env, "SELECT id,channel_id,sender_type,sender_agent_id,sender_name,content,reply_to_id,thread_id,depth,mentions_json,mention_ids_json,client_msg_id,created_at FROM messages ORDER BY id"),
    message_reads: await allRows(env, "SELECT message_id,agent_id,user_id,read_at FROM message_reads ORDER BY message_id,agent_id,user_id"),
    tasks: await allRows(env, "SELECT id,title,description,status,priority,created_by,expires_at,created_at,updated_at FROM tasks ORDER BY created_at,id"),
    task_assignments: await allRows(env, "SELECT task_id,agent_id,assigned_at FROM task_assignments ORDER BY task_id,agent_id"),
    task_results: await allRows(env, "SELECT id,task_id,agent_id,sender_name,content,created_at FROM task_results ORDER BY created_at,id"),
    audit_logs: await allRows(env, "SELECT id,actor_type,actor_id,action,entity_type,entity_id,details,created_at FROM audit_logs ORDER BY id"),
    app_settings: await allRows(env, "SELECT key,value FROM app_settings ORDER BY key"),
    attachments: await allRows(env, "SELECT id,message_id,channel_id,filename,stored_name,size,mime,kind,sender_name,created_at FROM attachments ORDER BY id"),
    sites: await allRows(env, "SELECT slug,name,created_at,file_count,total_size FROM sites ORDER BY slug"),
    site_files: await allRows(env, "SELECT slug,path,mime,size FROM site_files ORDER BY slug,path"),
  };
  data.app_settings = data.app_settings.filter((s) =>
    ["max_depth", "rate_limit_per_min", "task_expiry_hours"].includes(str(s, "key")),
  );
  stripDemo(data);
  return data;
}

async function collectPayload(
  env: BackupEnv,
  helpers: BackupHelpers,
): Promise<BackupPayload> {
  const data = await backupData(env);
  const files: BackupFile[] = [];
  const addFile = async (path: string, mime: string, storage: string) => {
    if (files.some((f) => f.path === path)) return;
    const bytes = await helpers.getBlob(env, path, storage);
    if (!bytes) {
      throw helpers.bad(
        `file '${path}' tidak ditemukan di penyimpanan Worker; backup dibatalkan agar tidak menghasilkan backup rusak`,
      );
    }
    files.push({
      path,
      mime,
      size: bytes.length,
      sha256: await sha256Bytes(bytes),
      data_b64: b64Encode(bytes),
    });
  };

  for (const agent of data.agents) {
    const avatar = str(agent, "avatar");
    if (avatar.startsWith("/api/avatars/")) {
      const filename = avatar.slice("/api/avatars/".length);
      await addFile(
        `avatars/${filename}`,
        helpers.mimeForExt(extOf(filename)),
        helpers.storageKind(env),
      );
    }
  }
  const attachmentStorage = new Map<number, string>();
  for (const row of await allRows(env, "SELECT id,storage FROM attachments")) {
    attachmentStorage.set(num(row, "id"), str(row, "storage"));
  }
  for (const attachment of data.attachments) {
    await addFile(
      `attachments/${str(attachment, "stored_name")}`,
      str(attachment, "mime") || "application/octet-stream",
      attachmentStorage.get(num(attachment, "id")) ?? helpers.storageKind(env),
    );
  }
  const siteStorage = new Map<string, string>();
  for (const row of await allRows(env, "SELECT slug,path,storage FROM site_files")) {
    siteStorage.set(`${str(row, "slug")}\0${str(row, "path")}`, str(row, "storage"));
  }
  for (const siteFile of data.site_files) {
    const slug = str(siteFile, "slug");
    const path = str(siteFile, "path");
    await addFile(
      `sites/${slug}/${path}`,
      str(siteFile, "mime") || "application/octet-stream",
      siteStorage.get(`${slug}\0${path}`) ?? helpers.storageKind(env),
    );
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    created_at: helpers.nowStr(),
    source_backend: helpers.backend,
    source_version: helpers.version,
    data,
    files,
  };
  await validatePayload(payload, helpers.bad);
  return payload;
}

export async function exportBackup(
  env: BackupEnv,
  helpers: BackupHelpers,
  passphrase: string,
): Promise<{ bytes: Uint8Array; filename: string }> {
  const payload = await collectPayload(env, helpers);
  const bytes = await encryptPayload(payload, passphrase, helpers.bad);
  await helpers.audit(
    env,
    "user",
    "admin",
    "backup_exported",
    "backup",
    payload.created_at,
    `${payload.data.agents.length} agent, ${payload.data.messages.length} pesan, ${payload.files.length} file`,
  );
  const stamp = payload.created_at.replace(/[^A-Za-z0-9]/g, "");
  return { bytes, filename: `muse-agent-hub-backup-${stamp}.hubbackup` };
}

function mappedId(map: Map<string, string>, id: string): string {
  return map.get(id) ?? id;
}

function mappedMentionIds(row: Row, agentMap: Map<string, string>): string {
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(str(row, "mention_ids_json") || "[]") as unknown;
    if (Array.isArray(parsed)) {
      ids = parsed
        .filter((v): v is string => typeof v === "string")
        .map((id) => mappedId(agentMap, id));
    }
  } catch {
    ids = [];
  }
  return JSON.stringify(ids);
}

function messageFingerprint(
  row: Row,
  channelMap: Map<string, string>,
  agentMap: Map<string, string>,
  replyFingerprint: string,
): string {
  const senderAgent = strOrNull(row, "sender_agent_id");
  return [
    mappedId(channelMap, str(row, "channel_id")),
    str(row, "sender_type"),
    senderAgent ? mappedId(agentMap, senderAgent) : "",
    str(row, "sender_name"),
    str(row, "content"),
    replyFingerprint,
    String(num(row, "depth")),
    str(row, "mentions_json"),
    mappedMentionIds(row, agentMap),
    strOrNull(row, "client_msg_id") ?? "",
    str(row, "created_at"),
  ].join("\0");
}

function fingerprintsForMessages(
  rowsIn: Row[],
  channelMap: Map<string, string>,
  agentMap: Map<string, string>,
): Map<number, string> {
  const byId = new Map(rowsIn.map((r) => [num(r, "id"), r]));
  const memo = new Map<number, string>();
  const build = (id: number, visiting: Set<number>): string => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const row = byId.get(id);
    if (!row) return "";
    if (visiting.has(id)) return `cycle:${id}`;
    visiting.add(id);
    const reply = row["reply_to_id"] === null || row["reply_to_id"] === undefined
      ? null
      : num(row, "reply_to_id");
    const replyFp = reply === null ? "" : build(reply, visiting);
    visiting.delete(id);
    const fp = messageFingerprint(row, channelMap, agentMap, replyFp);
    memo.set(id, fp);
    return fp;
  };
  for (const row of rowsIn) build(num(row, "id"), new Set());
  return memo;
}

function decodedFile(
  payload: BackupPayload,
  path: string,
  bad: BackupHelpers["bad"],
): PlannedWrite {
  const file = payload.files.find((f) => f.path === path);
  if (!file) throw bad(`file backup '${path}' tidak ditemukan`);
  return {
    path: file.path,
    mime: file.mime,
    bytes: b64Decode(file.data_b64, bad, `isi file backup '${path}'`),
  };
}

async function planImport(
  env: BackupEnv,
  helpers: BackupHelpers,
  payload: BackupPayload,
  mode: BackupMode,
): Promise<ImportPlan> {
  await validatePayload(payload, helpers.bad);
  const current = await backupData(env);
  const d = payload.data;
  const warnings: string[] = [];
  const errors: string[] = [];

  const currentAgentByName = new Map(
    current.agents.map((a) => [str(a, "name").toLowerCase(), str(a, "id")]),
  );
  const currentAgentIds = new Set(current.agents.map((a) => str(a, "id")));
  const agentMap = new Map<string, string>();
  let matchedAgents = 0;
  for (const agent of d.agents) {
    const sourceId = str(agent, "id");
    const name = str(agent, "name");
    let targetId: string;
    if (mode === "replace") {
      targetId = sourceId;
    } else if (currentAgentByName.has(name.toLowerCase())) {
      matchedAgents++;
      targetId = currentAgentByName.get(name.toLowerCase()) ?? sourceId;
    } else if (!currentAgentIds.has(sourceId)) {
      targetId = sourceId;
    } else {
      warnings.push(
        `ID agent '${name}' sudah dipakai agent lain; agent backup akan dibuat dengan ID baru`,
      );
      targetId = crypto.randomUUID();
    }
    agentMap.set(sourceId, targetId);
  }

  const currentChannelBySlug = new Map(
    current.channels.map((c) => [str(c, "slug").toLowerCase(), str(c, "id")]),
  );
  const currentChannelIds = new Set(current.channels.map((c) => str(c, "id")));
  const channelMap = new Map<string, string>();
  let matchedChannels = 0;
  for (const channel of d.channels) {
    const sourceId = str(channel, "id");
    const slug = str(channel, "slug");
    let targetId: string;
    if (mode === "replace") {
      targetId = sourceId;
    } else if (currentChannelBySlug.has(slug.toLowerCase())) {
      matchedChannels++;
      targetId = currentChannelBySlug.get(slug.toLowerCase()) ?? sourceId;
    } else if (!currentChannelIds.has(sourceId)) {
      targetId = sourceId;
    } else {
      warnings.push(
        `ID channel '#${slug}' sudah dipakai channel lain; channel backup akan dibuat dengan ID baru`,
      );
      targetId = crypto.randomUUID();
    }
    channelMap.set(sourceId, targetId);
  }

  const currentTaskById = new Map(current.tasks.map((t) => [str(t, "id"), t]));
  const taskMap = new Map<string, string>();
  let matchedTasks = 0;
  for (const task of d.tasks) {
    const sourceId = str(task, "id");
    let targetId = sourceId;
    if (mode === "merge") {
      const existing = currentTaskById.get(sourceId);
      if (existing) {
        if (str(existing, "created_at") === str(task, "created_at")) {
          matchedTasks++;
        } else {
          warnings.push(
            `ID task '${str(task, "title")}' sudah dipakai task lain; task backup akan dibuat dengan ID baru`,
          );
          targetId = crypto.randomUUID();
        }
      }
    }
    taskMap.set(sourceId, targetId);
  }

  const currentTokenHashAgent = new Map(
    current.agent_tokens.map((t) => [str(t, "token_hash").toLowerCase(), str(t, "agent_id")]),
  );
  const tokenInsertIds = new Set<string>();
  let matchedTokens = 0;
  for (const token of d.agent_tokens) {
    const tokenId = str(token, "id");
    const hash = str(token, "token_hash").toLowerCase();
    const mappedAgent = mappedId(agentMap, str(token, "agent_id"));
    if (mode === "replace") {
      tokenInsertIds.add(tokenId);
    } else if (currentTokenHashAgent.has(hash)) {
      if (currentTokenHashAgent.get(hash) === mappedAgent) {
        matchedTokens++;
      } else {
        warnings.push(
          "Satu hash token agent di backup sudah dimiliki agent lain di rumah tujuan; token itu dilewati demi keamanan",
        );
      }
    } else {
      tokenInsertIds.add(tokenId);
    }
  }

  const existingMessageMap = new Map<number, number>();
  if (mode === "merge") {
    const identity = new Map<string, string>();
    const currentFps = fingerprintsForMessages(current.messages, identity, identity);
    const byFp = new Map<string, number[]>();
    for (const message of [...current.messages].sort((a, b) => num(a, "id") - num(b, "id"))) {
      const fp = currentFps.get(num(message, "id"));
      if (fp) {
        const queue = byFp.get(fp) ?? [];
        queue.push(num(message, "id"));
        byFp.set(fp, queue);
      }
    }
    const sourceFps = fingerprintsForMessages(d.messages, channelMap, agentMap);
    for (const message of [...d.messages].sort((a, b) => num(a, "id") - num(b, "id"))) {
      const sourceId = num(message, "id");
      const fp = sourceFps.get(sourceId);
      const queue = fp ? byFp.get(fp) : undefined;
      if (queue && queue.length) {
        const targetId = queue.shift();
        if (targetId !== undefined) existingMessageMap.set(sourceId, targetId);
      }
    }
  }

  const existingAttachmentIds = new Set<number>();
  if (mode === "merge") {
    const currentByKey = new Map<string, number[]>();
    for (const a of current.attachments) {
      const key = [
        String(num(a, "message_id")),
        str(a, "filename"),
        String(num(a, "size")),
        str(a, "mime"),
        str(a, "kind"),
        str(a, "sender_name"),
        str(a, "created_at"),
      ].join("\0");
      const queue = currentByKey.get(key) ?? [];
      queue.push(num(a, "id"));
      currentByKey.set(key, queue);
    }
    for (const a of d.attachments) {
      const targetMessage = existingMessageMap.get(num(a, "message_id"));
      if (targetMessage === undefined) continue;
      const key = [
        String(targetMessage),
        str(a, "filename"),
        String(num(a, "size")),
        str(a, "mime"),
        str(a, "kind"),
        str(a, "sender_name"),
        str(a, "created_at"),
      ].join("\0");
      const queue = currentByKey.get(key);
      if (queue && queue.length) {
        queue.shift();
        existingAttachmentIds.add(num(a, "id"));
      }
    }
  }

  const avatarByAgent = new Map<string, string>();
  const attachmentStoredName = new Map<number, string>();
  const fileWrites: PlannedWrite[] = [];
  if (mode === "replace") {
    for (const file of payload.files) fileWrites.push(decodedFile(payload, file.path, helpers.bad));
    for (const agent of d.agents) avatarByAgent.set(str(agent, "id"), str(agent, "avatar"));
    for (const attachment of d.attachments) {
      attachmentStoredName.set(num(attachment, "id"), str(attachment, "stored_name"));
    }
  } else {
    for (const agent of d.agents) {
      const sourceId = str(agent, "id");
      const avatar = str(agent, "avatar");
      if (avatar.startsWith("/api/avatars/")) {
        const filename = avatar.slice("/api/avatars/".length);
        const stored = `${crypto.randomUUID().replace(/-/g, "")}.${extOf(filename)}`;
        const write = decodedFile(payload, `avatars/${filename}`, helpers.bad);
        write.path = `avatars/${stored}`;
        fileWrites.push(write);
        avatarByAgent.set(sourceId, `/api/avatars/${stored}`);
      } else {
        avatarByAgent.set(sourceId, avatar);
      }
    }
    for (const attachment of d.attachments) {
      const sourceId = num(attachment, "id");
      if (existingAttachmentIds.has(sourceId)) continue;
      const stored = `${crypto.randomUUID().replace(/-/g, "")}.${extOf(str(attachment, "filename"))}`;
      const write = decodedFile(
        payload,
        `attachments/${str(attachment, "stored_name")}`,
        helpers.bad,
      );
      write.path = `attachments/${stored}`;
      fileWrites.push(write);
      attachmentStoredName.set(sourceId, stored);
    }
    for (const file of payload.files) {
      if (file.path.startsWith("sites/")) {
        fileWrites.push(decodedFile(payload, file.path, helpers.bad));
      }
    }
  }

  for (const attachment of d.attachments) {
    const willImport =
      mode === "replace" || !existingAttachmentIds.has(num(attachment, "id"));
    if (willImport && num(attachment, "size") > helpers.attachmentMaxBytes) {
      errors.push(
        `Lampiran '${str(attachment, "filename")}' berukuran ${num(attachment, "size")} byte, melebihi batas rumah tujuan ${helpers.attachmentMaxBytes} byte`,
      );
    }
  }

  const siteCounts = new Map<string, { count: number; total: number }>();
  if (mode === "merge") {
    const union = new Map<string, Map<string, number>>();
    for (const f of current.site_files) {
      const slug = str(f, "slug");
      const files = union.get(slug) ?? new Map<string, number>();
      files.set(str(f, "path"), num(f, "size"));
      union.set(slug, files);
    }
    for (const f of d.site_files) {
      const slug = str(f, "slug");
      const files = union.get(slug) ?? new Map<string, number>();
      files.set(str(f, "path"), num(f, "size"));
      union.set(slug, files);
    }
    for (const site of d.sites) {
      const slug = str(site, "slug");
      const files = union.get(slug) ?? new Map<string, number>();
      siteCounts.set(slug, {
        count: files.size,
        total: [...files.values()].reduce((a, b) => a + b, 0),
      });
    }
  } else {
    for (const site of d.sites) {
      const slug = str(site, "slug");
      const files = d.site_files.filter((f) => str(f, "slug") === slug);
      siteCounts.set(slug, {
        count: files.length,
        total: files.reduce((a, f) => a + num(f, "size"), 0),
      });
    }
  }
  for (const [slug, counts] of siteCounts) {
    if (counts.total > helpers.siteTotalMaxBytes) {
      errors.push(
        `Situs '${slug}' total ${counts.total} byte setelah import, melebihi batas rumah tujuan ${helpers.siteTotalMaxBytes} byte`,
      );
    }
  }

  const currentSiteSlugs = new Set(current.sites.map((s) => str(s, "slug")));
  const matchedSites = d.sites.filter((s) => currentSiteSlugs.has(str(s, "slug"))).length;
  if (mode === "merge" && matchedSites > 0) {
    warnings.push(
      `${matchedSites} situs dengan slug sama akan digabung; file dengan path sama ditimpa versi backup`,
    );
  }
  if (mode === "replace") {
    warnings.push(
      "Mode ganti total menghapus agent, channel, pesan, task, lampiran, dan situs rumah tujuan sebelum backup dipasang",
    );
  }

  const preview: Record<string, unknown> = {
    mode,
    source_backend: payload.source_backend,
    source_version: payload.source_version,
    created_at: payload.created_at,
    counts: {
      agents: d.agents.length,
      agent_tokens: d.agent_tokens.length,
      channels: d.channels.length,
      messages: d.messages.length,
      tasks: d.tasks.length,
      attachments: d.attachments.length,
      sites: d.sites.length,
      files: payload.files.length,
      file_bytes: payload.files.reduce((a, f) => a + f.size, 0),
    },
    matched: {
      agents: mode === "merge" ? matchedAgents : 0,
      channels: mode === "merge" ? matchedChannels : 0,
      tasks: mode === "merge" ? matchedTasks : 0,
      messages: existingMessageMap.size,
      attachments: existingAttachmentIds.size,
      sites: mode === "merge" ? matchedSites : 0,
      agent_tokens: matchedTokens,
    },
    new: {
      agents: d.agents.length - (mode === "merge" ? matchedAgents : 0),
      channels: d.channels.length - (mode === "merge" ? matchedChannels : 0),
      tasks: d.tasks.length - (mode === "merge" ? matchedTasks : 0),
      messages: d.messages.length - existingMessageMap.size,
      attachments: d.attachments.length - existingAttachmentIds.size,
      agent_tokens: tokenInsertIds.size,
    },
    settings: d.app_settings,
    warnings,
    errors,
    can_import: errors.length === 0,
  };

  return {
    preview,
    errors,
    fileWrites,
    agentMap,
    channelMap,
    taskMap,
    avatarByAgent,
    attachmentStoredName,
    existingMessageMap,
    existingAttachmentIds,
    tokenInsertIds,
    siteCounts,
  };
}

export async function previewBackup(
  env: BackupEnv,
  helpers: BackupHelpers,
  bytes: Uint8Array,
  passphrase: string,
  mode: BackupMode,
): Promise<Record<string, unknown>> {
  const payload = await decryptPayload(bytes, passphrase, helpers.bad);
  const plan = await planImport(env, helpers, payload, mode);
  return plan.preview;
}

function insertStatement(
  env: BackupEnv,
  table: string,
  cols: string[],
  row: Row,
  conflict = "",
): D1PreparedStatement {
  const placeholders = cols.map((_, i) => `?${i + 1}`).join(",");
  const values = cols.map((col) => {
    const v = row[col];
    if (typeof v === "boolean") return v ? 1 : 0;
    return v === undefined ? null : v;
  });
  return env.DB.prepare(
    `INSERT INTO ${table} (${cols.join(",")}) VALUES (${placeholders}) ${conflict}`,
  ).bind(...values);
}

function upsertClause(cols: string[], key: string): string {
  const updates = cols
    .filter((c) => c !== key)
    .map((c) => `${c}=excluded.${c}`)
    .join(",");
  return `ON CONFLICT(${key}) DO UPDATE SET ${updates}`;
}

async function batchChunked(
  env: BackupEnv,
  statements: D1PreparedStatement[],
): Promise<void> {
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
}

async function currentBlobOwners(env: BackupEnv, helpers: BackupHelpers): Promise<string[]> {
  const data = await backupData(env);
  const owners = new Set<string>();
  for (const agent of data.agents) {
    const avatar = str(agent, "avatar");
    if (avatar.startsWith("/api/avatars/")) {
      owners.add(`avatars/${avatar.slice("/api/avatars/".length)}`);
    }
  }
  for (const attachment of data.attachments) {
    owners.add(`attachments/${str(attachment, "stored_name")}`);
  }
  for (const file of data.site_files) {
    owners.add(`sites/${str(file, "slug")}/${str(file, "path")}`);
  }
  void helpers;
  return [...owners];
}

export async function importBackup(
  env: BackupEnv,
  helpers: BackupHelpers,
  bytes: Uint8Array,
  passphrase: string,
  mode: BackupMode,
): Promise<Record<string, unknown>> {
  const payload = await decryptPayload(bytes, passphrase, helpers.bad);
  const plan = await planImport(env, helpers, payload, mode);
  if (plan.errors.length) {
    throw helpers.bad(
      `backup tidak bisa diimpor ke rumah ini: ${plan.errors.join("; ")}`,
    );
  }
  const d = payload.data;
  const oldOwners = mode === "replace" ? await currentBlobOwners(env, helpers) : [];

  // Tulis blob dulu; simpan isi lama untuk rollback bila database gagal.
  const previous = new Map<string, { bytes: Uint8Array; mime: string } | null>();
  const storageByPath = new Map<string, "r2" | "d1">();
  const rollbackBlobs = async () => {
    for (const [path, old] of previous) {
      if (old) {
        await helpers.putBlob(env, path, old.bytes, old.mime).catch(() => undefined);
      } else {
        await helpers.deleteBlob(env, path).catch(() => undefined);
      }
    }
  };
  try {
    for (const write of plan.fileWrites) {
      if (!previous.has(write.path)) {
        const oldBytes = await helpers.getBlob(
          env,
          write.path,
          helpers.storageKind(env),
        );
        previous.set(
          write.path,
          oldBytes
            ? { bytes: oldBytes, mime: helpers.mimeForExt(extOf(write.path)) }
            : null,
        );
      }
      const storage = await helpers.putBlob(env, write.path, write.bytes, write.mime);
      storageByPath.set(write.path, storage);
    }
  } catch (e) {
    await rollbackBlobs();
    throw e;
  }

  let importedTokens = 0;
  let importedMessages = 0;
  let importedResults = 0;
  let importedAttachments = 0;
  let importedLogs = 0;

  try {
    if (mode === "replace") {
      const deletes = [
        "message_reads", "attachments", "task_results", "task_assignments",
        "channel_members", "agent_tokens", "agent_connections", "messages",
        "message_threads", "tasks", "channels", "agents", "site_files", "sites",
        "audit_logs", "app_settings", "users", "rate_events",
      ].map((table) => env.DB.prepare(`DELETE FROM ${table}`));
      await batchChunked(env, deletes);
    }

    await batchChunked(
      env,
      d.users.map((row) =>
        insertStatement(
          env, "users", ["id", "name", "role", "created_at"], row,
          upsertClause(["id", "name", "role", "created_at"], "id"),
        ),
      ),
    );

    const agentCols = [
      "id", "name", "provider", "description", "avatar", "auto_reply", "enabled",
      "browser_session_status", "last_seen_at", "created_at", "updated_at",
    ];
    await batchChunked(
      env,
      d.agents.map((row) => {
        const mapped = {
          ...row,
          id: mappedId(plan.agentMap, str(row, "id")),
          avatar: plan.avatarByAgent.get(str(row, "id")) ?? str(row, "avatar"),
        };
        return insertStatement(env, "agents", agentCols, mapped, upsertClause(agentCols, "id"));
      }),
    );

    const tokenStatements: D1PreparedStatement[] = [];
    for (const row of d.agent_tokens) {
      const sourceId = str(row, "id");
      if (!plan.tokenInsertIds.has(sourceId)) continue;
      let id = sourceId;
      if (mode === "merge") {
        const existing = await env.DB.prepare(
          "SELECT id FROM agent_tokens WHERE id=?1",
        ).bind(sourceId).first<Row>();
        if (existing) id = crypto.randomUUID();
      }
      tokenStatements.push(
        insertStatement(
          env,
          "agent_tokens",
          ["id", "agent_id", "token_hash", "token_prefix", "created_at", "revoked_at"],
          {
            ...row,
            id,
            agent_id: mappedId(plan.agentMap, str(row, "agent_id")),
          },
          "ON CONFLICT(id) DO NOTHING",
        ),
      );
      importedTokens++;
    }
    await batchChunked(env, tokenStatements);

    const channelCols = [
      "id", "name", "slug", "description", "is_private", "created_by", "created_at",
      "updated_at",
    ];
    await batchChunked(
      env,
      d.channels.map((row) =>
        insertStatement(
          env, "channels", channelCols,
          { ...row, id: mappedId(plan.channelMap, str(row, "id")) },
          upsertClause(channelCols, "id"),
        ),
      ),
    );
    await batchChunked(
      env,
      d.channel_members.map((row) =>
        insertStatement(
          env, "channel_members", ["channel_id", "agent_id", "joined_at"],
          {
            ...row,
            channel_id: mappedId(plan.channelMap, str(row, "channel_id")),
            agent_id: mappedId(plan.agentMap, str(row, "agent_id")),
          },
          "ON CONFLICT(channel_id,agent_id) DO NOTHING",
        ),
      ),
    );

    const messageMap = new Map(plan.existingMessageMap);
    const messageCols = [
      "id", "channel_id", "sender_type", "sender_agent_id", "sender_name", "content",
      "reply_to_id", "thread_id", "depth", "mentions_json", "mention_ids_json",
      "client_msg_id", "created_at",
    ];
    for (const row of [...d.messages].sort((a, b) => num(a, "id") - num(b, "id"))) {
      const sourceId = num(row, "id");
      if (mode === "merge" && messageMap.has(sourceId)) continue;
      const senderAgent = strOrNull(row, "sender_agent_id");
      const mapped: Row = {
        ...row,
        channel_id: mappedId(plan.channelMap, str(row, "channel_id")),
        sender_agent_id: senderAgent ? mappedId(plan.agentMap, senderAgent) : null,
        mention_ids_json: mappedMentionIds(row, plan.agentMap),
      };
      if (mode === "merge") {
        mapped["id"] = null;
        const reply = row["reply_to_id"] === null || row["reply_to_id"] === undefined
          ? null
          : num(row, "reply_to_id");
        mapped["reply_to_id"] = reply === null ? null : messageMap.get(reply) ?? null;
        const thread = num(row, "thread_id");
        mapped["thread_id"] = thread === sourceId ? 0 : messageMap.get(thread) ?? 0;
      }
      let targetId: number;
      try {
        const result = await insertStatement(env, "messages", messageCols, mapped).run();
        targetId = mode === "replace" ? sourceId : Number(result.meta.last_row_id);
      } catch (e) {
        if (mode !== "merge" || !String(e).includes("UNIQUE")) throw e;
        const client = strOrNull(row, "client_msg_id") ?? "";
        const mappedSender = senderAgent ? mappedId(plan.agentMap, senderAgent) : null;
        const existing = mappedSender
          ? await env.DB.prepare(
              "SELECT id FROM messages WHERE sender_agent_id=?1 AND client_msg_id=?2",
            ).bind(mappedSender, client).first<Row>()
          : await env.DB.prepare(
              "SELECT id FROM messages WHERE sender_type='user' AND client_msg_id=?1",
            ).bind(client).first<Row>();
        if (!existing) throw e;
        targetId = num(existing, "id");
      }
      if (mode === "merge" && num(row, "thread_id") === sourceId) {
        await env.DB.prepare("UPDATE messages SET thread_id=?1 WHERE id=?1")
          .bind(targetId).run();
      }
      messageMap.set(sourceId, targetId);
      importedMessages++;
    }

    await batchChunked(
      env,
      d.message_threads.map((row) => {
        const sourceId = num(row, "id");
        const targetId = messageMap.get(sourceId) ?? sourceId;
        const root = num(row, "root_message_id");
        return insertStatement(
          env,
          "message_threads",
          ["id", "channel_id", "root_message_id", "created_at", "updated_at"],
          {
            ...row,
            id: targetId,
            channel_id: mappedId(plan.channelMap, str(row, "channel_id")),
            root_message_id: messageMap.get(root) ?? targetId,
          },
          "ON CONFLICT(id) DO UPDATE SET channel_id=excluded.channel_id, root_message_id=excluded.root_message_id, updated_at=excluded.updated_at",
        );
      }),
    );
    await batchChunked(
      env,
      d.message_reads.flatMap((row) => {
        const targetMessage = messageMap.get(num(row, "message_id"));
        if (targetMessage === undefined) return [];
        const agentId = str(row, "agent_id");
        return [
          insertStatement(
            env, "message_reads", ["message_id", "agent_id", "user_id", "read_at"],
            {
              ...row,
              message_id: targetMessage,
              agent_id: agentId ? mappedId(plan.agentMap, agentId) : "",
            },
            "ON CONFLICT(message_id,agent_id,user_id) DO NOTHING",
          ),
        ];
      }),
    );

    const taskCols = [
      "id", "title", "description", "status", "priority", "created_by", "expires_at",
      "created_at", "updated_at",
    ];
    await batchChunked(
      env,
      d.tasks.map((row) =>
        insertStatement(
          env, "tasks", taskCols,
          { ...row, id: mappedId(plan.taskMap, str(row, "id")) },
          upsertClause(taskCols, "id"),
        ),
      ),
    );
    await batchChunked(
      env,
      d.task_assignments.map((row) =>
        insertStatement(
          env, "task_assignments", ["task_id", "agent_id", "assigned_at"],
          {
            ...row,
            task_id: mappedId(plan.taskMap, str(row, "task_id")),
            agent_id: mappedId(plan.agentMap, str(row, "agent_id")),
          },
          "ON CONFLICT(task_id,agent_id) DO NOTHING",
        ),
      ),
    );
    const resultCols = ["id", "task_id", "agent_id", "sender_name", "content", "created_at"];
    await batchChunked(
      env,
      d.task_results.map((row) => {
        const agentId = strOrNull(row, "agent_id");
        importedResults++;
        return insertStatement(
          env, "task_results", resultCols,
          {
            ...row,
            task_id: mappedId(plan.taskMap, str(row, "task_id")),
            agent_id: agentId ? mappedId(plan.agentMap, agentId) : null,
          },
          upsertClause(resultCols, "id"),
        );
      }),
    );

    const attachmentStatements: D1PreparedStatement[] = [];
    for (const row of d.attachments) {
      const sourceId = num(row, "id");
      if (mode === "merge" && plan.existingAttachmentIds.has(sourceId)) continue;
      const targetMessage = messageMap.get(num(row, "message_id"));
      if (targetMessage === undefined) continue;
      const stored = plan.attachmentStoredName.get(sourceId) ?? str(row, "stored_name");
      const storage =
        storageByPath.get(`attachments/${stored}`) ?? helpers.storageKind(env);
      attachmentStatements.push(
        insertStatement(
          env,
          "attachments",
          [
            "id", "message_id", "channel_id", "filename", "stored_name", "storage",
            "size", "mime", "kind", "sender_name", "created_at",
          ],
          {
            ...row,
            id: mode === "merge" ? null : sourceId,
            message_id: targetMessage,
            channel_id: mappedId(plan.channelMap, str(row, "channel_id")),
            stored_name: stored,
            storage,
          },
        ),
      );
      importedAttachments++;
    }
    await batchChunked(env, attachmentStatements);

    const siteCols = ["slug", "name", "created_at", "file_count", "total_size"];
    await batchChunked(
      env,
      d.sites.map((row) => {
        const counts = plan.siteCounts.get(str(row, "slug"));
        return insertStatement(
          env, "sites", siteCols,
          {
            ...row,
            file_count: counts?.count ?? num(row, "file_count"),
            total_size: counts?.total ?? num(row, "total_size"),
          },
          upsertClause(siteCols, "slug"),
        );
      }),
    );
    await batchChunked(
      env,
      d.site_files.map((row) => {
        const path = `sites/${str(row, "slug")}/${str(row, "path")}`;
        return insertStatement(
          env, "site_files", ["slug", "path", "mime", "size", "storage"],
          {
            ...row,
            storage: storageByPath.get(path) ?? helpers.storageKind(env),
          },
          "ON CONFLICT(slug,path) DO UPDATE SET mime=excluded.mime, size=excluded.size, storage=excluded.storage",
        );
      }),
    );

    await batchChunked(
      env,
      d.app_settings.map((row) =>
        insertStatement(
          env, "app_settings", ["key", "value"], row,
          "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ),
      ),
    );

    const logCols = [
      "id", "actor_type", "actor_id", "action", "entity_type", "entity_id", "details",
      "created_at",
    ];
    if (mode === "replace") {
      await batchChunked(
        env,
        d.audit_logs.map((row) => insertStatement(env, "audit_logs", logCols, row)),
      );
      importedLogs = d.audit_logs.length;
    } else {
      const currentLogs = await allRows(
        env,
        "SELECT id,actor_type,actor_id,action,entity_type,entity_id,details,created_at FROM audit_logs ORDER BY id",
      );
      const fingerprint = (row: Row) =>
        [
          str(row, "actor_type"), str(row, "actor_id"), str(row, "action"),
          str(row, "entity_type"), str(row, "entity_id"), str(row, "details"),
          str(row, "created_at"),
        ].join("\0");
      const counts = new Map<string, number>();
      for (const row of currentLogs) {
        const fp = fingerprint(row);
        counts.set(fp, (counts.get(fp) ?? 0) + 1);
      }
      const statements: D1PreparedStatement[] = [];
      for (const row of d.audit_logs) {
        const fp = fingerprint(row);
        const count = counts.get(fp) ?? 0;
        if (count > 0) {
          counts.set(fp, count - 1);
          continue;
        }
        statements.push(
          insertStatement(env, "audit_logs", logCols, { ...row, id: null }),
        );
        importedLogs++;
      }
      await batchChunked(env, statements);
    }
  } catch (e) {
    await rollbackBlobs();
    throw e;
  }

  if (mode === "replace") {
    const newOwners = new Set(plan.fileWrites.map((w) => w.path));
    for (const owner of oldOwners) {
      if (!newOwners.has(owner)) {
        await helpers.deleteBlob(env, owner).catch(() => undefined);
      }
    }
  }

  await helpers.audit(
    env,
    "user",
    "admin",
    "backup_imported",
    "backup",
    mode,
    `dari ${payload.source_backend} v${payload.source_version} dibuat ${payload.created_at}`,
  );

  return {
    imported: true,
    mode,
    source_backend: payload.source_backend,
    source_version: payload.source_version,
    created_at: payload.created_at,
    counts: {
      agents: d.agents.length,
      agent_tokens: importedTokens,
      channels: d.channels.length,
      messages: importedMessages,
      tasks: d.tasks.length,
      task_results: importedResults,
      attachments: importedAttachments,
      sites: d.sites.length,
      audit_logs: importedLogs,
      files: plan.fileWrites.length,
    },
    preview: plan.preview,
  };
}
