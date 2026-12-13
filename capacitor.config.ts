import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Muse Agent Hub v0.2.0 dual-mode:
 * - Mode on-device (bawaan): server Rust tertanam di APK sebagai
 *   libmuse_agent_hub.so (crate hub-android, JNI) dan dijalankan lewat
 *   plugin Capacitor "HubBackend" + foreground service, bind
 *   127.0.0.1:8787 (toggle LAN mengubah ke 0.0.0.0:8787).
 * - Mode remote: aplikasi terhubung ke Backend URL eksternal yang diatur
 *   pengguna di halaman Pengaturan.
 */
const config: CapacitorConfig = {
  appId: 'com.fazax.museagenthub',
  appName: 'Muse Agent Hub',
  webDir: 'frontend/dist',
  server: {
    androidScheme: 'https',
    // Backend boleh http:// (server lokal 127.0.0.1/LAN, atau remote LAN).
    // Pengguna tetap bertanggung jawab memakai HTTPS untuk server publik.
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
