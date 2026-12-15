import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_VERSION,
  ONDEVICE_URL,
  VPS_PRESET_URL,
  backendMatchesHome,
  capabilityRows,
  cleanServerUrl,
  detectBackendKind,
  migrateServerSettings,
  normalizeCapabilities,
} from './serverHome.js';

test('versi aplikasi 0.5.0 dan preset VPS adalah instabox Astr', () => {
  assert.equal(APP_VERSION, '0.5.0');
  assert.equal(
    VPS_PRESET_URL,
    'https://18787-agqxtdpn5ej4wiz2dpyeylpitq.instabox.tech',
  );
});

test('migrasi: pengguna remote lama jadi rumah VPS, URL/token utuh', () => {
  const out = migrateServerSettings(
    {
      legacyMode: 'remote',
      legacyUrl: 'https://hub.contoh.com',
      legacyToken: 'token-lama',
    },
    { isNative: true },
  );
  assert.equal(out.home, 'vps');
  assert.equal(out.vpsUrl, 'https://hub.contoh.com');
  assert.equal(out.vpsToken, 'token-lama');
  assert.equal(out.workerUrl, 'https://hub.xcode.eu.org');
  assert.equal(out.workerToken, '');
});

test('migrasi: mode ondevice lama tetap ondevice, remote tersimpan jadi VPS', () => {
  const out = migrateServerSettings(
    {
      legacyMode: 'ondevice',
      legacyUrl: 'https://vps.contoh.com',
      legacyToken: 'token-vps',
    },
    { isNative: true },
  );
  assert.equal(out.home, 'ondevice');
  assert.equal(out.vpsUrl, 'https://vps.contoh.com');
  assert.equal(out.vpsToken, 'token-vps');
});

test('migrasi: belum pernah atur remote -> preset contoh, token kosong', () => {
  const out = migrateServerSettings(
    { legacyMode: 'ondevice', legacyUrl: ONDEVICE_URL, legacyToken: '' },
    { isNative: true },
  );
  assert.equal(out.vpsUrl, VPS_PRESET_URL);
  assert.equal(out.vpsToken, '');
});

test('migrasi: remote lama ke 127.0.0.1 dengan token tidak diganti preset', () => {
  const out = migrateServerSettings(
    { legacyMode: 'remote', legacyUrl: ONDEVICE_URL, legacyToken: 'tok' },
    { isNative: false },
  );
  assert.equal(out.home, 'vps');
  assert.equal(out.vpsUrl, ONDEVICE_URL);
  assert.equal(out.vpsToken, 'tok');
});

test('migrasi: kunci baru menang atas kunci lama, token per rumah terpisah', () => {
  const out = migrateServerSettings(
    {
      home: 'worker',
      vpsUrl: 'https://vps.baru.com',
      vpsToken: 'token-vps',
      workerUrl: 'https://hub.workers.dev',
      workerToken: 'token-worker',
      legacyMode: 'remote',
      legacyUrl: 'https://lama.com',
      legacyToken: 'token-lama',
    },
    { isNative: true },
  );
  assert.equal(out.home, 'worker');
  assert.equal(out.vpsUrl, 'https://vps.baru.com');
  assert.equal(out.vpsToken, 'token-vps');
  assert.equal(out.workerUrl, 'https://hub.workers.dev');
  assert.equal(out.workerToken, 'token-worker');
});

test('migrasi: instalasi baru native=ondevice, web=vps; ondevice di web jatuh ke vps', () => {
  assert.equal(migrateServerSettings({}, { isNative: true }).home, 'ondevice');
  assert.equal(migrateServerSettings({}, { isNative: false }).home, 'vps');
  assert.equal(
    migrateServerSettings({ home: 'ondevice' }, { isNative: false }).home,
    'vps',
  );
});

test('cleanServerUrl: trim, buang slash akhir dan suffix /api', () => {
  assert.deepEqual(cleanServerUrl(' https://hub.contoh.com/ '), {
    ok: true,
    url: 'https://hub.contoh.com',
    error: null,
  });
  assert.equal(
    cleanServerUrl('https://hub.contoh.com/api/').url,
    'https://hub.contoh.com',
  );
  assert.equal(cleanServerUrl('http://127.0.0.1:8787').ok, true);
});

test('cleanServerUrl: kosong/placeholder/tanpa skema ditolak jujur', () => {
  assert.equal(cleanServerUrl('').ok, false);
  assert.equal(
    cleanServerUrl('https://muse-agent-hub.<subdomain>.workers.dev').ok,
    false,
  );
  assert.equal(cleanServerUrl('hub.contoh.com').ok, false);
  assert.equal(cleanServerUrl('ftp://hub.contoh.com').ok, false);
});

test('deteksi backend: worker-d1 dari field backend, tanpa field = Rust', () => {
  assert.equal(
    detectBackendKind({ backend: 'cloudflare-worker-d1' }, 'worker'),
    'worker-d1',
  );
  assert.equal(detectBackendKind({ status: 'ok' }, 'vps'), 'vps-rust');
  assert.equal(detectBackendKind({ status: 'ok' }, 'ondevice'), 'device-rust');
  assert.equal(detectBackendKind({ backend: 'rust' }, 'vps'), 'vps-rust');
});

test('ketidakcocokan rumah vs backend terdeteksi', () => {
  assert.equal(backendMatchesHome({ backend: 'rust' }, 'worker'), false);
  assert.equal(
    backendMatchesHome({ backend: 'cloudflare-worker-d1' }, 'vps'),
    false,
  );
  assert.equal(
    backendMatchesHome({ backend: 'cloudflare-worker-d1' }, 'worker'),
    true,
  );
  assert.equal(backendMatchesHome(null, 'worker'), null);
});

test('capabilities Worker: false eksplisit terbaca, realtime polling', () => {
  const health = {
    version: '0.4.0',
    backend: 'cloudflare-worker-d1',
    capabilities: {
      attachments: false,
      static_deploy: false,
      realtime: 'polling',
      mcp: true,
    },
  };
  const caps = normalizeCapabilities(health);
  assert.equal(caps.reported, true);
  assert.equal(caps.attachments, false);
  assert.equal(caps.staticDeploy, false);
  assert.equal(caps.realtime, 'polling');
  assert.equal(caps.mcp, true);
  const rows = capabilityRows(health);
  assert.ok(rows.some((r) => r.key === 'realtime' && /Polling/.test(r.valueText)));
  assert.ok(rows.some((r) => r.key === 'attachments' && r.ok === false));
});

test('capabilities tidak dilaporkan (Rust lama): null semua, baris kosong', () => {
  const caps = normalizeCapabilities({ status: 'ok', version: '0.3.1' });
  assert.equal(caps.reported, false);
  assert.equal(caps.attachments, null);
  assert.equal(caps.realtime, null);
  assert.deepEqual(capabilityRows({ status: 'ok' }), []);
});

test('capabilities variasi nama field tetap terbaca', () => {
  const caps = normalizeCapabilities({
    capabilities: { deploy: true, websocket: false, avatar_upload: false },
  });
  assert.equal(caps.staticDeploy, true);
  assert.equal(caps.realtime, 'polling');
  assert.equal(caps.avatarUpload, false);
});
