import { HubBackend, isNative, type HubBackendStatus } from './hubBackend';
import { startWs, stopWs } from './ws';
import { DEFAULT_BACKEND, useStore } from '../store/useStore';

let inFlight: Promise<HubBackendStatus> | null = null;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Nyalakan server lokal lewat plugin lalu ambil koneksinya dan jadikan
 * koneksi aktif (bila mode ondevice). Token lokal hanya masuk memori store.
 * Melempar Error dengan pesan asli plugin/backend bila gagal.
 */
export function startLocalBackend(): Promise<HubBackendStatus> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const store = useStore.getState();
    if (!isNative()) {
      throw new Error('Server lokal hanya tersedia di APK Android.');
    }
    store.setLocalState('starting');
    try {
      const status = await HubBackend.start();
      if (!status.running) {
        throw new Error(
          status.lastError || 'Server lokal tidak berjalan setelah perintah start.',
        );
      }
      const conn = await HubBackend.getConnection();
      if (!conn.adminToken) {
        throw new Error('Plugin tidak memberikan admin token lokal (kosong).');
      }
      const s = useStore.getState();
      s.setOnDeviceConnection(conn.backendUrl || status.backendUrl || DEFAULT_BACKEND, conn.adminToken);
      s.setLocalState('ready');
      if (s.backendMode === 'ondevice') startWs();
      return status;
    } catch (e) {
      useStore.getState().setLocalState('error', errMsg(e));
      throw e instanceof Error ? e : new Error(errMsg(e));
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Hentikan server lokal; bila mode ondevice, tandai berhenti & matikan WS. */
export async function stopLocalBackend(): Promise<HubBackendStatus> {
  const status = await HubBackend.stop();
  const s = useStore.getState();
  s.setLocalState('stopped', status.lastError || null);
  if (s.backendMode === 'ondevice') stopWs();
  return status;
}

/** Restart = stop lalu start, mengembalikan status akhir. */
export async function restartLocalBackend(): Promise<HubBackendStatus> {
  await HubBackend.stop();
  return startLocalBackend();
}
