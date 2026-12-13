import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Muse Agent Hub adalah KLIEN kontrol/chat.
 * APK tidak menanam server: aplikasi terhubung ke Backend URL eksternal
 * yang diatur pengguna di halaman Pengaturan (disimpan di localStorage).
 */
const config: CapacitorConfig = {
  appId: 'com.fazax.museagenthub',
  appName: 'Muse Agent Hub',
  webDir: 'frontend/dist',
  server: {
    androidScheme: 'https',
    // Backend eksternal boleh http:// (mis. LAN/127.0.0.1 saat pengembangan).
    // Pengguna tetap bertanggung jawab memakai HTTPS untuk server publik.
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
