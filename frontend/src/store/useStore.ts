import { create } from 'zustand';
import { isNative } from '../lib/hubBackend';
import { dedupeMessages, normalizeMessage } from '../lib/messages';
import {
  ONDEVICE_URL,
  migrateServerSettings,
  type ServerHome,
} from '../lib/serverHome';
import type { Agent, Channel, Health, Message } from '../lib/types';

// Kunci v0.4.0: satu rumah aktif + URL/token per rumah (VPS & Worker).
const LS_HOME = 'mah.serverHome';
const LS_VPS_URL = 'mah.vpsBackendUrl';
const LS_VPS_TOKEN = 'mah.vpsAdminToken';
const LS_WORKER_URL = 'mah.workerBackendUrl';
const LS_WORKER_TOKEN = 'mah.workerAdminToken';
// Kunci lama v0.3.x: dibaca untuk migrasi, dan tetap ditulis cermin
// koneksi VPS agar turun versi ke v0.3.1 tidak kehilangan koneksi remote.
const LS_LEGACY_MODE = 'mah.backendMode';
const LS_LEGACY_URL = 'mah.backendUrl';
const LS_LEGACY_TOKEN = 'mah.adminToken';

export const DEFAULT_BACKEND = ONDEVICE_URL;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function persist(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* localStorage tidak tersedia: tetap simpan di memori */
  }
}

export type WsStatus = 'off' | 'connecting' | 'open' | 'closed' | 'polling';
/** Rumah server aktif: perangkat ini / VPS / Cloudflare Worker. */
export type BackendMode = ServerHome;
/** Keadaan bootstrap server lokal (rumah ondevice). */
export type LocalState = 'idle' | 'starting' | 'ready' | 'error' | 'stopped';

const migrated = migrateServerSettings(
  {
    home: load(LS_HOME),
    vpsUrl: load(LS_VPS_URL),
    vpsToken: load(LS_VPS_TOKEN),
    workerUrl: load(LS_WORKER_URL),
    workerToken: load(LS_WORKER_TOKEN),
    legacyMode: load(LS_LEGACY_MODE),
    legacyUrl: load(LS_LEGACY_URL),
    legacyToken: load(LS_LEGACY_TOKEN),
  },
  { isNative: isNative() },
);

interface State {
  backendMode: BackendMode;
  /**
   * Koneksi AKTIF yang dipakai api.ts/ws, apa pun rumahnya:
   * vps/worker = nilai tersimpan rumah itu, ondevice = dari plugin.
   */
  backendUrl: string;
  adminToken: string;
  /** Koneksi rumah VPS tersimpan (persist; cermin kunci lama remote). */
  vpsBackendUrl: string;
  vpsAdminToken: string;
  /** Koneksi rumah Cloudflare Worker tersimpan (persist, terpisah). */
  workerBackendUrl: string;
  workerAdminToken: string;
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
  /** Channel chat aktif terakhir (dipakai Floating Dock). */
  activeChannelId: string | null;
  /** Aksi dock yang menunggu dieksekusi halaman Channel. */
  pendingDockAction: 'lempar' | 'lampiran' | null;
  messagesByChannel: Record<string, Message[]>;
  /** Counter dinaikkan event WS/polling agar halaman memuat ulang datanya. */
  tickDashboard: number;
  tickTasks: number;
  tickAgents: number;
  tickChannels: number;
  setBackendMode: (mode: BackendMode) => void;
  /** Simpan URL/token rumah VPS atau Worker (persist, per rumah). */
  setHomeConnection: (
    home: 'vps' | 'worker',
    backendUrl: string,
    adminToken: string,
  ) => void;
  /** Simpan koneksi on-device di memori saja; aktif bila rumah ondevice. */
  setOnDeviceConnection: (backendUrl: string, adminToken: string) => void;
  setLocalState: (state: LocalState, error?: string | null) => void;
  setHealth: (h: Health | null, err?: string | null) => void;
  setWsStatus: (s: WsStatus) => void;
  setAgents: (a: Agent[]) => void;
  setChannels: (c: Channel[]) => void;
  setActiveChannelId: (id: string | null) => void;
  requestDockAction: (action: 'lempar' | 'lampiran' | null) => void;
  setMessages: (channelId: string, msgs: Message[]) => void;
  appendMessage: (msg: Message) => void;
  bump: (kind: 'dashboard' | 'tasks' | 'agents' | 'channels') => void;
}

function activeConnection(
  s: Pick<
    State,
    | 'vpsBackendUrl'
    | 'vpsAdminToken'
    | 'workerBackendUrl'
    | 'workerAdminToken'
    | 'onDeviceBackendUrl'
    | 'onDeviceAdminToken'
  >,
  home: BackendMode,
): { backendUrl: string; adminToken: string } {
  if (home === 'vps') {
    return { backendUrl: s.vpsBackendUrl, adminToken: s.vpsAdminToken };
  }
  if (home === 'worker') {
    return { backendUrl: s.workerBackendUrl, adminToken: s.workerAdminToken };
  }
  return { backendUrl: s.onDeviceBackendUrl, adminToken: s.onDeviceAdminToken };
}

const startConnection = activeConnection(
  {
    vpsBackendUrl: migrated.vpsUrl,
    vpsAdminToken: migrated.vpsToken,
    workerBackendUrl: migrated.workerUrl,
    workerAdminToken: migrated.workerToken,
    onDeviceBackendUrl: DEFAULT_BACKEND,
    onDeviceAdminToken: '',
  },
  migrated.home,
);

export const useStore = create<State>((set) => ({
  backendMode: migrated.home,
  backendUrl: startConnection.backendUrl,
  adminToken: startConnection.adminToken,
  vpsBackendUrl: migrated.vpsUrl,
  vpsAdminToken: migrated.vpsToken,
  workerBackendUrl: migrated.workerUrl,
  workerAdminToken: migrated.workerToken,
  onDeviceBackendUrl: DEFAULT_BACKEND,
  onDeviceAdminToken: '',
  localState: 'idle',
  localError: null,
  health: null,
  healthError: null,
  wsStatus: 'off',
  agents: [],
  channels: [],
  activeChannelId: null,
  pendingDockAction: null,
  messagesByChannel: {},
  tickDashboard: 0,
  tickTasks: 0,
  tickAgents: 0,
  tickChannels: 0,
  setBackendMode: (mode) => {
    // Di web rumah ondevice tidak tersedia; abaikan permintaan ke sana.
    const next: BackendMode =
      mode === 'ondevice' && !isNative() ? 'vps' : mode;
    persist(LS_HOME, next);
    // Cermin kunci lama: v0.3.1 hanya mengenal ondevice|remote.
    persist(LS_LEGACY_MODE, next === 'ondevice' ? 'ondevice' : 'remote');
    set((s) => {
      if (s.backendMode === next) return s;
      return {
        backendMode: next,
        ...activeConnection(s, next),
        // Data tiap rumah terpisah: buang data rumah sebelumnya agar
        // tidak tampil seolah milik rumah baru.
        agents: [],
        channels: [],
        activeChannelId: null,
        pendingDockAction: null,
        messagesByChannel: {},
        tickDashboard: s.tickDashboard + 1,
        tickTasks: s.tickTasks + 1,
        tickAgents: s.tickAgents + 1,
        tickChannels: s.tickChannels + 1,
        // Kembali ke ondevice tanpa token di memori (atau setelah
        // berhenti/error) harus memicu bootstrap ulang dari App.
        localState:
          next === 'ondevice' &&
          s.localState !== 'ready' &&
          s.localState !== 'starting'
            ? 'idle'
            : s.localState,
        localError: next === 'ondevice' ? null : s.localError,
        health: null,
        healthError: null,
      };
    });
  },
  setHomeConnection: (home, backendUrl, adminToken) => {
    if (home === 'vps') {
      persist(LS_VPS_URL, backendUrl);
      persist(LS_VPS_TOKEN, adminToken);
      // Cermin kunci lama agar downgrade v0.3.1 tetap terhubung ke VPS.
      persist(LS_LEGACY_URL, backendUrl);
      persist(LS_LEGACY_TOKEN, adminToken);
    } else {
      persist(LS_WORKER_URL, backendUrl);
      persist(LS_WORKER_TOKEN, adminToken);
    }
    set((s) => ({
      ...(home === 'vps'
        ? { vpsBackendUrl: backendUrl, vpsAdminToken: adminToken }
        : { workerBackendUrl: backendUrl, workerAdminToken: adminToken }),
      ...(s.backendMode === home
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
  setActiveChannelId: (activeChannelId) => set({ activeChannelId }),
  requestDockAction: (pendingDockAction) => set({ pendingDockAction }),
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
