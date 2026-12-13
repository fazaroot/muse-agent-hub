import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Kontrak plugin Capacitor native "HubBackend" (diimplementasikan worker
 * Android). Di web plugin ini tidak tersedia — semua pemanggilan harus
 * digerbangi isNative() lebih dulu.
 */
export interface HubBackendStatus {
  running: boolean;
  healthy: boolean;
  nativeLoaded: boolean;
  bind: string;
  lanEnabled: boolean;
  needsRestart: boolean;
  wakeLockEnabled: boolean;
  autoStartEnabled: boolean;
  backendUrl: string;
  mcpUrl: string;
  lanMcpUrl: string;
  lastError: string;
}

export interface HubBackendConnection {
  backendUrl: string;
  adminToken: string;
  mcpUrl: string;
  lanMcpUrl: string;
  running: boolean;
}

export interface HubBackendPlugin {
  start(): Promise<HubBackendStatus>;
  stop(): Promise<HubBackendStatus>;
  status(): Promise<HubBackendStatus>;
  setLanAccess(options: { enabled: boolean }): Promise<HubBackendStatus>;
  setWakeLock(options: { enabled: boolean }): Promise<HubBackendStatus>;
  setAutoStart(options: { enabled: boolean }): Promise<HubBackendStatus>;
  getConnection(): Promise<HubBackendConnection>;
}

export const HubBackend = registerPlugin<HubBackendPlugin>('HubBackend');

/** True hanya di dalam APK Android (Capacitor native), false di web. */
export function isNative(): boolean {
  return Capacitor.isNativePlatform();
}
