import type { Health } from './types';

export type ServerHome = 'ondevice' | 'vps' | 'worker';
export type BackendKind = 'device-rust' | 'vps-rust' | 'worker-d1';
export type RealtimeMode = 'websocket' | 'polling' | 'none';

export interface ServerHomeInfo {
  id: ServerHome;
  title: string;
  short: string;
  hint: string;
}

export interface StoredServerSettings {
  home?: string | null;
  vpsUrl?: string | null;
  vpsToken?: string | null;
  workerUrl?: string | null;
  workerToken?: string | null;
  legacyMode?: string | null;
  legacyUrl?: string | null;
  legacyToken?: string | null;
}

export interface MigratedServerSettings {
  home: ServerHome;
  vpsUrl: string;
  vpsToken: string;
  workerUrl: string;
  workerToken: string;
}

export interface Capabilities {
  reported: boolean;
  attachments: boolean | null;
  staticDeploy: boolean | null;
  avatarUpload: boolean | null;
  mcp: boolean | null;
  realtime: RealtimeMode | null;
}

export interface CapabilityRow {
  key: string;
  label: string;
  valueText: string;
  ok: boolean;
}

export declare const APP_VERSION: string;
export declare const ONDEVICE_URL: string;
export declare const VPS_PRESET_URL: string;
export declare const WORKER_PLACEHOLDER_URL: string;
export declare const SERVER_HOMES: ServerHomeInfo[];

export declare function homeTitle(home: ServerHome | string): string;
export declare function homeShort(home: ServerHome | string): string;
export declare function isServerHome(value: unknown): value is ServerHome;
export declare function cleanServerUrl(raw: unknown): {
  ok: boolean;
  url: string;
  error: string | null;
};
export declare function migrateServerSettings(
  stored: StoredServerSettings | null | undefined,
  options: { isNative: boolean },
): MigratedServerSettings;
export declare function detectBackendKind(
  health: Health | null | undefined,
  home: ServerHome,
): BackendKind;
export declare function backendKindLabel(kind: BackendKind): string;
export declare function backendMatchesHome(
  health: Health | null | undefined,
  home: ServerHome,
): boolean | null;
export declare function normalizeCapabilities(
  health: Health | null | undefined,
): Capabilities;
export declare function realtimeLabel(realtime: RealtimeMode | null): string;
export declare function capabilityRows(
  health: Health | null | undefined,
): CapabilityRow[];
