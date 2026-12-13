import { create } from 'zustand';
import { isNative } from '../lib/hubBackend';
import { dedupeMessages, normalizeMessage } from '../lib/messages';
import type { Agent, Channel, Health, Message } from '../lib/types';

const LS_BACKEND = 'mah.backendUrl';
const LS_TOKEN = 'mah.adminToken';
const LS_MODE = 'mah.backendMode';
export const DEFAULT_BACKEND = 'http://127.0.0.1:8787';

function load(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function persist(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* localStorage tidak tersedia: tetap simpan di memori */
  }
}

export type WsStatus = 'off' | 'connecting' | 'open' | 'closed';
export type BackendMode = 'ondevice' | 'remote';
/** Keadaan bootstrap server lokal (mode ondevice). */
export type LocalState = 'idle' | 'starting' | 'ready' | 'error' | 'stopped';

function initialMode(): BackendMode {
  const stored = load(LS_MODE, '');
  if (stored === 'remote') return 'remote';
  // Mode ondevice hanya ada di APK Android; di web selalu remote.
  if (!isNative()) return 'remote';
  return 'ondevice';
}

interface State {
  backendMode: BackendMode;
  /**
   * Koneksi AKTIF yang dipakai api.ts/ws, apa pun modenya:
   * remote = nilai remote tersimpan, ondevice = dari plugin HubBackend.
   */
  backendUrl: string;
  adminToken: string;
  /** Koneksi remote tersimpan (kunci localStorage lama v0.1.0). */
  remoteBackendUrl: string;
  remoteAdminToken: string;
  /**
   * Koneksi on-device dari plugin. Admin token lokal HANYA di memori —
   * jangan pernah ditulis ke localStorage.
   */
  onDeviceBackendUrl: string;
  onDeviceAdminToken: string;
  localState: LocalState;
  localError: string | null;
  health: Health | null;
  healthError: string | null;
  wsStatus: WsStatus;
  agents: Agent[];
  channels: Channel[];
  messagesByChannel: Record<string, Message[]>;
  /** Counter dinaikkan event WS agar halaman memuat ulang datanya. */
  tickDashboard: number;
  tickTasks: number;
  tickAgents: number;
  tickChannels: number;
  setBackendMode: (mode: BackendMode) => void;
  /** Simpan koneksi remote (persist) dan jadikan aktif bila mode remote. */
  setSettings: (backendUrl: string, adminToken: string) => void;
  /** Simpan koneksi on-device di memori saja; aktif bila mode ondevice. */
  setOnDeviceConnection: (backendUrl: string, adminToken: string) => void;
  setLocalState: (state: LocalState, error?: string | null) => void;
  setHealth: (h: Health | null, err?: string | null) => void;
  setWsStatus: (s: WsStatus) => void;
  setAgents: (a: Agent[]) => void;
  setChannels: (c: Channel[]) => void;
  setMessages: (channelId: string, msgs: Message[]) => void;
  appendMessage: (msg: Message) => void;
  bump: (kind: 'dashboard' | 'tasks' | 'agents' | 'channels') => void;
}

const startMode = initialMode();
const startRemoteUrl = load(LS_BACKEND, DEFAULT_BACKEND);
const startRemoteToken = load(LS_TOKEN, '');

export const useStore = create<State>((set) => ({
  backendMode: startMode,
  backendUrl: startMode === 'remote' ? startRemoteUrl : DEFAULT_BACKEND,
  adminToken: startMode === 'remote' ? startRemoteToken : '',
  remoteBackendUrl: startRemoteUrl,
  remoteAdminToken: startRemoteToken,
  onDeviceBackendUrl: DEFAULT_BACKEND,
  onDeviceAdminToken: '',
  localState: 'idle',
  localError: null,
  health: null,
  healthError: null,
  wsStatus: 'off',
  agents: [],
  channels: [],
  messagesByChannel: {},
  tickDashboard: 0,
  tickTasks: 0,
  tickAgents: 0,
  tickChannels: 0,
  setBackendMode: (mode) => {
    // Di web mode ondevice tidak tersedia; abaikan permintaan ke sana.
    const next: BackendMode = mode === 'ondevice' && !isNative() ? 'remote' : mode;
    persist(LS_MODE, next);
    set((s) => ({
      backendMode: next,
      backendUrl: next === 'remote' ? s.remoteBackendUrl : s.onDeviceBackendUrl,
      adminToken: next === 'remote' ? s.remoteAdminToken : s.onDeviceAdminToken,
      // Kembali ke ondevice tanpa token di memori (atau setelah berhenti/
      // error) harus memicu bootstrap ulang dari App.
      localState:
        next === 'ondevice' && s.localState !== 'ready' && s.localState !== 'starting'
          ? 'idle'
          : s.localState,
      localError: next === 'ondevice' ? null : s.localError,
      health: null,
      healthError: null,
    }));
  },
  setSettings: (backendUrl, adminToken) => {
    persist(LS_BACKEND, backendUrl);
    persist(LS_TOKEN, adminToken);
    set((s) => ({
      remoteBackendUrl: backendUrl,
      remoteAdminToken: adminToken,
      ...(s.backendMode === 'remote'
        ? { backendUrl, adminToken, health: null, healthError: null }
        : {}),
    }));
  },
  setOnDeviceConnection: (backendUrl, adminToken) => {
    const url = backendUrl || DEFAULT_BACKEND;
    set((s) => ({
      onDeviceBackendUrl: url,
      onDeviceAdminToken: adminToken,
      ...(s.backendMode === 'ondevice'
        ? { backendUrl: url, adminToken, health: null, healthError: null }
        : {}),
    }));
  },
  setLocalState: (localState, error = null) => set({ localState, localError: error }),
  setHealth: (health, err = null) => set({ health, healthError: err }),
  setWsStatus: (wsStatus) => set({ wsStatus }),
  setAgents: (agents) => set({ agents }),
  setChannels: (channels) => set({ channels }),
  setMessages: (channelId, msgs) =>
    set((s) => ({
      messagesByChannel: {
        ...s.messagesByChannel,
        [channelId]: dedupeMessages(msgs.map(normalizeMessage)),
      },
    })),
  appendMessage: (rawMsg) =>
    set((s) => {
      const msg = normalizeMessage(rawMsg);
      if (!msg.channel_id) return s;
      const list = s.messagesByChannel[msg.channel_id] ?? [];
      // Bandingkan sebagai string: id REST angka vs id WS string adalah
      // pesan yang sama (akar bug pesan dobel v0.2.0).
      const existingIdx = list.findIndex((m) => String(m.id) === msg.id);
      if (existingIdx >= 0) {
        // Duplikat dibuang, kecuali salinan baru membawa lampiran yang
        // belum ada di salinan lama (REST vs WS) — gabungkan, jangan dobel.
        const existing = list[existingIdx];
        if (msg.attachments?.length && !existing.attachments?.length) {
          const next = [...list];
          next[existingIdx] = { ...existing, attachments: msg.attachments };
          return { messagesByChannel: { ...s.messagesByChannel, [msg.channel_id]: next } };
        }
        return s;
      }
      return {
        messagesByChannel: {
          ...s.messagesByChannel,
          [msg.channel_id]: [...list, msg],
        },
      };
    }),
  bump: (kind) =>
    set((s) => {
      if (kind === 'dashboard') return { tickDashboard: s.tickDashboard + 1 };
      if (kind === 'tasks') return { tickTasks: s.tickTasks + 1 };
      if (kind === 'agents') return { tickAgents: s.tickAgents + 1 };
      return { tickChannels: s.tickChannels + 1 };
    }),
}));

export function cleanBackendUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}
