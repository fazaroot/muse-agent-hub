import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Muse Agent Hub v0.4.0, tiga rumah server:
 * - Perangkat ini (bawaan di APK): server Rust tertanam sebagai
 *   libmuse_agent_hub.so (crate hub-android, JNI) dan dijalankan lewat
 *   plugin Capacitor "HubBackend" + foreground service, bind
 *   127.0.0.1:8787 (toggle LAN mengubah ke 0.0.0.0:8787).
 * - VPS/Server: backend Rust eksternal (URL diatur di Pengaturan).
 * - Cloudflare Worker: backend Worker + D1 (URL diatur di Pengaturan).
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
