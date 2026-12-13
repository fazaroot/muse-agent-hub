import { create } from 'zustand';
import type { Agent, Channel, Health, Message } from '../lib/types';

const LS_BACKEND = 'mah.backendUrl';
const LS_TOKEN = 'mah.adminToken';
export const DEFAULT_BACKEND = 'http://127.0.0.1:8787';

function load(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export type WsStatus = 'off' | 'connecting' | 'open' | 'closed';

interface State {
  backendUrl: string;
  adminToken: string;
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
  setSettings: (backendUrl: string, adminToken: string) => void;
  setHealth: (h: Health | null, err?: string | null) => void;
  setWsStatus: (s: WsStatus) => void;
  setAgents: (a: Agent[]) => void;
  setChannels: (c: Channel[]) => void;
  setMessages: (channelId: string, msgs: Message[]) => void;
  appendMessage: (msg: Message) => void;
  bump: (kind: 'dashboard' | 'tasks' | 'agents' | 'channels') => void;
}

export const useStore = create<State>((set) => ({
  backendUrl: load(LS_BACKEND, DEFAULT_BACKEND),
  adminToken: load(LS_TOKEN, ''),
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
  setSettings: (backendUrl, adminToken) => {
    try {
      localStorage.setItem(LS_BACKEND, backendUrl);
      localStorage.setItem(LS_TOKEN, adminToken);
    } catch {
      /* localStorage tidak tersedia: tetap simpan di memori */
    }
    set({ backendUrl, adminToken, health: null, healthError: null });
  },
  setHealth: (health, err = null) => set({ health, healthError: err }),
  setWsStatus: (wsStatus) => set({ wsStatus }),
  setAgents: (agents) => set({ agents }),
  setChannels: (channels) => set({ channels }),
  setMessages: (channelId, msgs) =>
    set((s) => ({ messagesByChannel: { ...s.messagesByChannel, [channelId]: msgs } })),
  appendMessage: (msg) =>
    set((s) => {
      if (!msg.channel_id) return s;
      const list = s.messagesByChannel[msg.channel_id] ?? [];
      if (list.some((m) => m.id === msg.id)) return s;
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
