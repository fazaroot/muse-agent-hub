/**
 * Logika murni "rumah server" v0.4.0: tiga pilihan backend yang bisa
 * dipilih pengguna di Pengaturan.
 *
 *   ondevice — server Rust tertanam di APK (127.0.0.1:8787, .so JNI)
 *   vps      — server Rust di VPS/PC/Termux (URL remote)
 *   worker   — backend Cloudflare Worker + D1 (URL *.workers.dev)
 *
 * File JS polos (+ serverHome.d.ts) agar test jalan di Node CI,
 * sama seperti messages.js / pagination.js. Tidak ada akses
 * localStorage/DOM di sini — pemanggil yang membaca/menulis storage,
 * modul ini hanya memutuskan hasil migrasi & interpretasi health.
 */

export const APP_VERSION = '0.5.0';

/** Alamat server lokal tertanam di APK. */
export const ONDEVICE_URL = 'http://127.0.0.1:8787';

/**
 * Preset contoh rumah VPS: instabox Astr. Hanya contoh yang bisa diubah
 * pengguna di Pengaturan — bukan alamat yang dipaksakan.
 */
export const VPS_PRESET_URL =
  'https://18787-agqxtdpn5ej4wiz2dpyeylpitq.instabox.tech';

/** Preset rumah Worker: custom domain Worker Astr (bisa diubah pengguna). */
export const WORKER_PLACEHOLDER_URL = 'https://hub.xcode.eu.org';

export const SERVER_HOMES = [
  {
    id: 'ondevice',
    title: 'Perangkat ini',
    short: 'Perangkat',
    hint: 'Backend Rust berjalan di dalam aplikasi (http://127.0.0.1:8787), menyala otomatis tanpa setup manual. Data tersimpan di HP ini.',
  },
  {
    id: 'vps',
    title: 'VPS / Server',
    short: 'VPS',
    hint: 'Backend Rust berjalan terpisah di VPS/PC/Termux. Isi URL server dan admin token-nya. Data tersimpan di server itu.',
  },
  {
    id: 'worker',
    title: 'Cloudflare Worker',
    short: 'Worker',
    hint: 'Backend di Cloudflare Worker + database D1. Isi URL Worker dan admin token-nya. Data tersimpan di D1 Cloudflare.',
  },
];

export function homeTitle(home) {
  const found = SERVER_HOMES.find((h) => h.id === home);
  return found ? found.title : String(home ?? '');
}

export function homeShort(home) {
  const found = SERVER_HOMES.find((h) => h.id === home);
  return found ? found.short : String(home ?? '');
}

export function isServerHome(value) {
  return value === 'ondevice' || value === 'vps' || value === 'worker';
}

/**
 * Bersihkan URL backend: trim, buang garis miring akhir, dan buang
 * suffix /api bila pengguna terlanjur menempelkannya (aplikasi sendiri
 * yang menambahkan /api/...). Skema http/https wajib ada.
 * Mengembalikan { ok, url, error } — error berbahasa Indonesia, siap
 * ditampilkan apa adanya.
 */
export function cleanServerUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: false, url: '', error: 'URL backend masih kosong.' };
  }
  if (trimmed.includes('<') || trimmed.includes('>')) {
    return {
      ok: false,
      url: trimmed,
      error:
        'URL masih berisi contoh placeholder (<subdomain>) — ganti dengan alamat aslimu.',
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      url: trimmed,
      error: 'URL tidak valid. Contoh: https://hub.domainkamu.com',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      url: trimmed,
      error: 'URL harus diawali http:// atau https://.',
    };
  }
  let path = parsed.pathname.replace(/\/+$/, '');
  if (path.toLowerCase().endsWith('/api')) {
    path = path.slice(0, -'/api'.length).replace(/\/+$/, '');
  }
  const url = `${parsed.origin}${path}`;
  return { ok: true, url, error: null };
}

/**
 * Migrasi pengaturan lama (v0.3.x: mode ondevice|remote + satu URL/token
 * remote) ke tiga rumah v0.4.0, tanpa menghilangkan URL/token pengguna
 * remote lama.
 *
 * stored: nilai mentah localStorage (null bila kunci tidak ada):
 *   { home, vpsUrl, vpsToken, workerUrl, workerToken,
 *     legacyMode, legacyUrl, legacyToken }
 * options: { isNative } — rumah ondevice hanya ada di APK Android.
 *
 * Hasil: { home, vpsUrl, vpsToken, workerUrl, workerToken }
 */
export function migrateServerSettings(stored, options) {
  const isNative = Boolean(options && options.isNative);
  const s = stored || {};
  const legacyUrl = typeof s.legacyUrl === 'string' ? s.legacyUrl.trim() : '';
  const legacyToken =
    typeof s.legacyToken === 'string' ? s.legacyToken : '';

  // URL/token VPS: utamakan kunci baru; bila belum ada, warisi koneksi
  // remote lama. URL lama yang masih default lokal (127.0.0.1:8787)
  // tanpa token berarti pengguna belum pernah mengatur remote —
  // tampilkan preset contoh instabox agar form tidak menyesatkan.
  let vpsUrl = typeof s.vpsUrl === 'string' ? s.vpsUrl.trim() : '';
  let vpsToken = typeof s.vpsToken === 'string' ? s.vpsToken : '';
  if (!vpsUrl && !vpsToken) {
    if (legacyUrl && (legacyToken || legacyUrl !== ONDEVICE_URL)) {
      vpsUrl = legacyUrl;
      vpsToken = legacyToken;
    } else {
      vpsUrl = VPS_PRESET_URL;
      vpsToken = '';
    }
  } else if (!vpsUrl) {
    vpsUrl = VPS_PRESET_URL;
  }

  const workerUrl =
    (typeof s.workerUrl === 'string' ? s.workerUrl.trim() : '') ||
    WORKER_PLACEHOLDER_URL;
  const workerToken =
    typeof s.workerToken === 'string' ? s.workerToken : '';

  let home;
  if (isServerHome(s.home)) {
    home = s.home;
  } else if (s.legacyMode === 'remote') {
    // Pengguna remote lama = rumah VPS, koneksinya utuh di atas.
    home = 'vps';
  } else if (s.legacyMode === 'ondevice') {
    home = 'ondevice';
  } else {
    // Instalasi baru: APK mulai dari perangkat ini, web dari VPS.
    home = isNative ? 'ondevice' : 'vps';
  }
  if (home === 'ondevice' && !isNative) home = 'vps';

  return { home, vpsUrl, vpsToken, workerUrl, workerToken };
}

/**
 * Jenis backend dari respons /api/health.
 * Worker melaporkan backend:"cloudflare-worker-d1"; Rust lama belum
 * punya field backend — ketiadaannya berarti Rust.
 * Hasil: 'device-rust' | 'vps-rust' | 'worker-d1'
 */
export function detectBackendKind(health, home) {
  const backend =
    health && typeof health.backend === 'string'
      ? health.backend.toLowerCase()
      : '';
  if (backend.includes('worker') || backend.includes('d1')) {
    return 'worker-d1';
  }
  return home === 'ondevice' ? 'device-rust' : 'vps-rust';
}

export function backendKindLabel(kind) {
  if (kind === 'worker-d1') return 'Worker-D1';
  if (kind === 'device-rust') return 'Perangkat (Rust)';
  return 'VPS-Rust';
}

/**
 * Apakah jenis backend yang menjawab cocok dengan rumah yang dipilih?
 * null bila health belum ada. Ketidakcocokan (mis. rumah Worker tetapi
 * yang menjawab Rust) layak diperingatkan, bukan disembunyikan.
 */
export function backendMatchesHome(health, home) {
  if (!health) return null;
  const kind = detectBackendKind(health, home);
  if (home === 'worker') return kind === 'worker-d1';
  return kind !== 'worker-d1';
}

function boolOrNull(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function pickBool(caps, keys) {
  for (const key of keys) {
    const v = boolOrNull(caps[key]);
    if (v !== null) return v;
  }
  return null;
}

/**
 * Normalisasi capabilities dari /api/health. Toleran terhadap variasi
 * nama field antar backend; nilai null = backend tidak melaporkannya
 * (fitur TIDAK dimatikan hanya karena tidak dilaporkan — yang
 * menonaktifkan fitur hanyalah false eksplisit).
 *
 * Hasil: {
 *   reported: boolean,            // health membawa objek capabilities
 *   attachments: boolean|null,    // lampiran file chat
 *   staticDeploy: boolean|null,   // deploy situs static
 *   avatarUpload: boolean|null,   // upload file avatar agent
 *   mcp: boolean|null,            // endpoint MCP
 *   backup: boolean|null,         // backup terenkripsi antar rumah
 *   realtime: 'websocket'|'polling'|'none'|null,
 * }
 */
export function normalizeCapabilities(health) {
  const caps =
    health && health.capabilities && typeof health.capabilities === 'object'
      ? health.capabilities
      : null;
  if (!caps) {
    return {
      reported: false,
      attachments: null,
      staticDeploy: null,
      avatarUpload: null,
      mcp: null,
      backup: null,
      realtime: null,
    };
  }

  let realtime = null;
  const rt = caps.realtime;
  if (typeof rt === 'string') {
    const v = rt.toLowerCase();
    if (v.includes('poll')) realtime = 'polling';
    else if (v.includes('websocket') || v === 'ws' || v.includes('socket'))
      realtime = 'websocket';
    else if (v === 'none' || v === 'off' || v === 'disabled')
      realtime = 'none';
  } else if (rt === true) {
    realtime = 'websocket';
  } else if (rt === false) {
    realtime = 'none';
  }
  if (realtime === null) {
    const ws = pickBool(caps, ['websocket', 'web_socket', 'ws']);
    if (ws === true) realtime = 'websocket';
    else if (ws === false) realtime = 'polling';
  }

  return {
    reported: true,
    attachments: pickBool(caps, ['attachments', 'attachment', 'files', 'file_upload']),
    staticDeploy: pickBool(caps, [
      'static_deploy',
      'staticDeploy',
      'deploy',
      'sites',
      'static_sites',
    ]),
    avatarUpload: pickBool(caps, ['avatar_upload', 'avatarUpload', 'avatars']),
    mcp: pickBool(caps, ['mcp']),
    backup: pickBool(caps, ['backup', 'encrypted_backup']),
    realtime,
  };
}

export function realtimeLabel(realtime) {
  if (realtime === 'polling') return 'Polling berkala';
  if (realtime === 'none') return 'Tanpa realtime';
  if (realtime === 'websocket') return 'WebSocket';
  return 'Tidak dilaporkan backend';
}

/**
 * Baris kapabilitas siap tampil di UI (Pengaturan/Dasbor).
 * Hanya baris yang benar-benar dilaporkan backend; backend Rust lama
 * tanpa capabilities menghasilkan daftar kosong (bukan karangan).
 */
export function capabilityRows(health) {
  const caps = normalizeCapabilities(health);
  if (!caps.reported) return [];
  const rows = [];
  const boolRow = (key, label, value) => {
    if (value === null) return;
    rows.push({ key, label, valueText: value ? 'Didukung' : 'Tidak didukung', ok: value });
  };
  boolRow('attachments', 'Lampiran file chat', caps.attachments);
  boolRow('staticDeploy', 'Deploy situs static', caps.staticDeploy);
  boolRow('avatarUpload', 'Upload avatar agent', caps.avatarUpload);
  boolRow('mcp', 'Endpoint MCP', caps.mcp);
  boolRow('backup', 'Backup terenkripsi', caps.backup);
  if (caps.realtime !== null) {
    rows.push({
      key: 'realtime',
      label: 'Realtime chat',
      valueText: realtimeLabel(caps.realtime),
      ok: caps.realtime !== 'none',
    });
  }
  return rows;
}
