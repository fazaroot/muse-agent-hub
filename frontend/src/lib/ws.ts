import { cleanBackendUrl, useStore } from '../store/useStore';
import { normalizeCapabilities } from './serverHome';
import type { Message } from './types';

/**
 * Realtime ke backend aktif, mengikuti kapabilitas /api/health:
 * - websocket (Rust perangkat/VPS, atau backend yang melaporkannya):
 *   WebSocket ke {backend}/ws?token=<adminToken>.
 * - polling / tanpa realtime (mis. Cloudflare Worker): TIDAK membuka
 *   WebSocket yang pasti gagal; sebagai gantinya tick dinaikkan
 *   berkala agar halaman memuat ulang data, dan status UI jujur
 *   berlabel "polling".
 *
 * Format event WS belum dikunci selain pesan baru, jadi parsing dibuat
 * defensif: cari objek pesan (punya channel_id + content) di berbagai
 * bungkus {type,payload} / {type,data} / {type,message} / pesan polos.
 * Event lain menaikkan tick agar halaman terkait memuat ulang.
 */
let socket: WebSocket | null = null;
let retryTimer: number | undefined;
let pollTimer: number | undefined;
let backoffMs = 1000;
let stopped = true;

const POLL_INTERVAL_MS = 6000;

/**
 * Mode realtime untuk koneksi aktif saat ini. Health belum ada:
 * rumah Worker diasumsikan polling (aman — tidak menembak WS ke
 * Worker), rumah Rust diasumsikan WebSocket seperti v0.3.x.
 */
export function realtimeMode(): 'websocket' | 'polling' {
  const { backendMode, health } = useStore.getState();
  const realtime = normalizeCapabilities(health).realtime;
  if (realtime === 'websocket') return 'websocket';
  if (realtime === 'polling' || realtime === 'none') return 'polling';
  return backendMode === 'worker' ? 'polling' : 'websocket';
}

function startPolling() {
  window.clearInterval(pollTimer);
  useStore.getState().setWsStatus('polling');
  pollTimer = window.setInterval(() => {
    if (stopped) return;
    const store = useStore.getState();
    store.bump('channels');
    store.bump('dashboard');
    store.bump('tasks');
    store.bump('agents');
  }, POLL_INTERVAL_MS);
}

function wsUrl(): string {
  const { backendUrl, adminToken } = useStore.getState();
  const base = cleanBackendUrl(backendUrl).replace(/^http/i, 'ws');
  return `${base}/ws?token=${encodeURIComponent(adminToken)}`;
}

function extractMessage(data: unknown): Message | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  const candidates: unknown[] = [obj, obj.message, obj.payload, obj.data];
  const isMessage = (m: Record<string, unknown>) =>
    typeof m.channel_id === 'string' &&
    m.id != null &&
    // Pesan lampiran-saja bisa tanpa content; attachments tetap terbawa.
    (typeof m.content === 'string' || Array.isArray(m.attachments));
  for (const c of candidates) {
    if (c && typeof c === 'object') {
      const m = c as Record<string, unknown>;
      if (isMessage(m)) {
        return { ...(m as unknown as Message), id: String(m.id) };
      }
      // Bungkus bersarang satu level lagi, mis. payload.message
      const inner = (m as Record<string, unknown>).message;
      if (inner && typeof inner === 'object') {
        const im = inner as Record<string, unknown>;
        if (isMessage(im)) {
          return { ...(im as unknown as Message), id: String(im.id) };
        }
      }
    }
  }
  return null;
}

function handleEvent(raw: string) {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return; // frame non-JSON (mis. ping teks) diabaikan
  }
  const store = useStore.getState();
  const msg = extractMessage(data);
  if (msg) {
    store.appendMessage(msg);
    store.bump('dashboard');
    return;
  }
  const type = String((data as Record<string, unknown>)?.type ?? '').toLowerCase();
  if (type.includes('task')) {
    store.bump('tasks');
    store.bump('dashboard');
  } else if (type.includes('agent')) {
    store.bump('agents');
    store.bump('dashboard');
  } else if (type.includes('channel')) {
    store.bump('channels');
  } else if (type.includes('message')) {
    store.bump('dashboard');
  }
}

function scheduleReconnect() {
  if (stopped) return;
  window.clearTimeout(retryTimer);
  retryTimer = window.setTimeout(() => connect(), backoffMs);
  backoffMs = Math.min(backoffMs * 2, 30000);
}

function connect() {
  const { adminToken, backendUrl } = useStore.getState();
  if (stopped || !adminToken || !backendUrl) return;
  useStore.getState().setWsStatus('connecting');
  try {
    socket = new WebSocket(wsUrl());
  } catch {
    useStore.getState().setWsStatus('closed');
    scheduleReconnect();
    return;
  }
  socket.onopen = () => {
    backoffMs = 1000;
    useStore.getState().setWsStatus('open');
  };
  socket.onmessage = (ev) => {
    if (typeof ev.data === 'string') handleEvent(ev.data);
  };
  socket.onclose = () => {
    socket = null;
    if (!stopped) {
      useStore.getState().setWsStatus('closed');
      scheduleReconnect();
    }
  };
  socket.onerror = () => {
    socket?.close();
  };
}

/** Mulai (atau restart) realtime mengikuti rumah + kapabilitas saat ini. */
export function startWs() {
  stopped = false;
  backoffMs = 1000;
  window.clearTimeout(retryTimer);
  window.clearInterval(pollTimer);
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  if (realtimeMode() === 'polling') {
    startPolling();
    return;
  }
  connect();
}

export function stopWs() {
  stopped = true;
  window.clearTimeout(retryTimer);
  window.clearInterval(pollTimer);
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  useStore.getState().setWsStatus('off');
}
