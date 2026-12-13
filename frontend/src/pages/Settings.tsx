import { useCallback, useEffect, useRef, useState } from 'react';
import { api, testConnection, type ConnectionTestResult } from '../lib/api';
import { HubBackend, isNative, type HubBackendStatus } from '../lib/hubBackend';
import { restartLocalBackend, startLocalBackend, stopLocalBackend } from '../lib/localBackend';
import {
  APP_VERSION,
  SERVER_HOMES,
  VPS_PRESET_URL,
  WORKER_PLACEHOLDER_URL,
  backendKindLabel,
  backendMatchesHome,
  capabilityRows,
  cleanServerUrl,
  detectBackendKind,
  homeTitle,
  type ServerHome,
} from '../lib/serverHome';
import type { Health, ServerSettings } from '../lib/types';
import { startWs } from '../lib/ws';
import { DEFAULT_BACKEND, useStore } from '../store/useStore';
import { Badge, Btn, ErrorBox, Field, Loading, PageTitle } from '../components/ui';

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Salin ke clipboard; fallback textarea + execCommand untuk WebView lama. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function Toggle({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange?: (enabled: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p className="text-sm font-medium text-fg">{label}</p>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-muted">{hint}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange?.(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full border transition disabled:cursor-not-allowed disabled:opacity-40 ${
          checked ? 'border-neon2/60 bg-neon/40' : 'border-white/15 bg-white/5'
        }`}
      >
        <span
          className={`absolute top-0.5 h-5 w-5 rounded-full transition-all ${
            checked ? 'left-[26px] bg-neon2' : 'left-0.5 bg-muted'
          }`}
        />
      </button>
    </div>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  return (
    <div>
      <p className="text-sm text-muted">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="glass-soft min-w-0 flex-1 break-all px-3 py-2 text-sm text-neon3">
          {value}
        </code>
        <Btn
          variant="ghost"
          type="button"
          onClick={() =>
            void copyText(value).then((ok) => {
              setState(ok ? 'ok' : 'fail');
              window.setTimeout(() => setState('idle'), 2500);
            })
          }
        >
          {state === 'ok' ? 'Tersalin' : state === 'fail' ? 'Gagal salin' : 'Salin'}
        </Btn>
      </div>
      {state === 'fail' && (
        <p className="mt-1 text-xs text-err">
          Clipboard tidak tersedia di perangkat ini — salin alamat di atas secara manual.
        </p>
      )}
    </div>
  );
}

interface TestStep {
  label: string;
  state: 'running' | 'ok' | 'fail' | 'skipped';
  detail: string;
}

function LocalServerCard() {
  const native = isNative();
  const backendMode = useStore((s) => s.backendMode);
  const [status, setStatus] = useState<HubBackendStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [steps, setSteps] = useState<TestStep[] | null>(null);
  const [testing, setTesting] = useState(false);

  const refresh = useCallback(async () => {
    if (!isNative()) return;
    try {
      const s = await HubBackend.status();
      setStatus(s);
      setStatusError(null);
      // Sinkronkan gerbang App bila server ternyata berhenti di luar UI ini.
      const store = useStore.getState();
      if (store.backendMode === 'ondevice' && store.localState === 'ready' && !s.running) {
        store.setLocalState('stopped', s.lastError || null);
      }
    } catch (e) {
      setStatusError(errMsg(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(action: string, fn: () => Promise<HubBackendStatus>) {
    setBusy(action);
    setActionError(null);
    try {
      setStatus(await fn());
    } catch (e) {
      setActionError(errMsg(e));
    } finally {
      setBusy(null);
      void refresh();
    }
  }

  async function testDeviceBackend() {
    setTesting(true);
    const result: TestStep[] = [
      { label: 'Status plugin HubBackend', state: 'running', detail: 'Memeriksa…' },
      { label: 'Health check backend perangkat', state: 'skipped', detail: 'Menunggu langkah sebelumnya' },
      { label: 'Auth check admin token lokal', state: 'skipped', detail: 'Menunggu langkah sebelumnya' },
    ];
    setSteps([...result]);
    const update = (i: number, patch: Partial<TestStep>) => {
      result[i] = { ...result[i], ...patch };
      setSteps([...result]);
    };
    try {
      const s = await HubBackend.status();
      setStatus(s);
      update(0, {
        state: s.running ? 'ok' : 'fail',
        detail: s.running
          ? `Berjalan di ${s.bind || s.backendUrl}${s.healthy ? ', sehat' : ', belum sehat'}${s.nativeLoaded ? ', library native termuat' : ', library native BELUM termuat'}`
          : `Tidak berjalan${s.lastError ? `: ${s.lastError}` : ''}. Nyalakan server lokal dulu.`,
      });
      if (!s.running) return;

      const conn = await HubBackend.getConnection();
      const base = (conn.backendUrl || s.backendUrl || DEFAULT_BACKEND).replace(/\/+$/, '');

      update(1, { state: 'running', detail: `GET ${base}/api/health` });
      try {
        const res = await fetch(`${base}/api/health`);
        const data = (await res.json().catch(() => null)) as Health | null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        update(1, {
          state: 'ok',
          detail: `Server menjawab ${data?.status ?? 'online'}${data?.version ? ` versi ${data.version}` : ''} · ${backendKindLabel(detectBackendKind(data, 'ondevice'))} (HTTP ${res.status})`,
        });
      } catch (e) {
        update(1, { state: 'fail', detail: errMsg(e) });
        return;
      }

      update(2, { state: 'running', detail: `GET ${base}/api/auth/check` });
      if (!conn.adminToken) {
        update(2, { state: 'fail', detail: 'Plugin tidak memberikan admin token lokal (kosong).' });
        return;
      }
      try {
        const res = await fetch(`${base}/api/auth/check`, {
          headers: { Authorization: `Bearer ${conn.adminToken}` },
        });
        if (!res.ok) throw new Error(`Admin token lokal ditolak (HTTP ${res.status})`);
        update(2, { state: 'ok', detail: 'Admin token lokal diterima server perangkat.' });
      } catch (e) {
        update(2, { state: 'fail', detail: errMsg(e) });
      }
    } catch (e) {
      update(0, { state: 'fail', detail: errMsg(e) });
    } finally {
      setTesting(false);
      void refresh();
    }
  }

  if (!native) {
    return (
      <section className="glass min-w-0 mt-5 space-y-4 p-5">
        <h2 className="font-bold text-fg">Server Lokal</h2>
        <p className="text-sm leading-relaxed text-muted">
          Rumah <b className="text-fg">Perangkat ini</b> hanya tersedia di APK Android Muse
          Agent Hub, karena backend dijalankan oleh plugin native di dalam aplikasi. Di web,
          gunakan rumah <b className="text-fg">VPS / Server</b> atau{' '}
          <b className="text-fg">Cloudflare Worker</b> di bawah — kontrol server lokal
          dinonaktifkan di sini karena tidak ada server lokal yang bisa dikendalikan dari browser.
        </p>
        <div className="flex flex-wrap gap-3">
          <Btn disabled title="Hanya tersedia di APK Android">Start</Btn>
          <Btn variant="ghost" disabled title="Hanya tersedia di APK Android">Stop</Btn>
          <Btn variant="soft" disabled title="Hanya tersedia di APK Android">
            Tes backend perangkat
          </Btn>
        </div>
        <Toggle label="Akses LAN" hint="Hanya tersedia di APK Android." checked={false} disabled />
        <Toggle label="WakeLock" hint="Hanya tersedia di APK Android." checked={false} disabled />
        <Toggle
          label="Auto-start saat boot"
          hint="Hanya tersedia di APK Android."
          checked={false}
          disabled
        />
      </section>
    );
  }

  const running = status?.running ?? false;
  return (
    <section className="glass min-w-0 mt-5 space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-bold text-fg">Server Lokal</h2>
        {status === null && !statusError ? (
          <Badge tone="muted">Memeriksa status…</Badge>
        ) : running ? (
          <Badge tone={status?.healthy ? 'ok' : 'warn'}>
            {status?.healthy ? 'Berjalan & sehat' : 'Berjalan, belum sehat'}
          </Badge>
        ) : (
          <Badge tone="err">Berhenti</Badge>
        )}
      </div>

      {statusError && <ErrorBox message={statusError} onRetry={() => void refresh()} />}
      {status && (
        <div className="glass-soft space-y-1 px-4 py-3 text-sm">
          <p className="text-muted">
            Alamat backend: <code className="break-all text-neon3">{status.backendUrl || DEFAULT_BACKEND}</code>
          </p>
          {status.bind && (
            <p className="text-muted">
              Bind: <code className="text-neon3">{status.bind}</code>
            </p>
          )}
          <p className="text-muted">
            Library native: {status.nativeLoaded ? 'termuat' : 'belum termuat'}
          </p>
          {status.lastError && (
            <p className="text-err">Error terakhir: {status.lastError}</p>
          )}
        </div>
      )}
      {backendMode !== 'ondevice' && (
        <p className="text-sm text-muted">
          Rumah aktif saat ini bukan Perangkat ini — menyalakan/mematikan server lokal di sini
          tidak mengubah koneksi aplikasi sampai kamu memilih rumah “Perangkat ini” di atas.
        </p>
      )}

      <div className="flex flex-wrap gap-3">
        <Btn
          disabled={busy !== null || running}
          onClick={() => void run('start', startLocalBackend)}
        >
          {busy === 'start' ? 'Menyalakan…' : 'Start'}
        </Btn>
        <Btn
          variant="danger"
          disabled={busy !== null || !running}
          onClick={() => void run('stop', stopLocalBackend)}
        >
          {busy === 'stop' ? 'Menghentikan…' : 'Stop'}
        </Btn>
        {status?.needsRestart && (
          <Btn
            variant="soft"
            disabled={busy !== null}
            onClick={() => void run('restart', restartLocalBackend)}
          >
            {busy === 'restart' ? 'Restart…' : 'Restart server'}
          </Btn>
        )}
        <Btn variant="ghost" disabled={busy !== null} onClick={() => void refresh()}>
          Refresh status
        </Btn>
      </div>
      {status?.needsRestart && (
        <p className="text-sm text-warn">
          Pengaturan bind berubah — restart server agar perubahan diterapkan.
        </p>
      )}
      {actionError && <p className="text-sm text-err">{actionError}</p>}

      <div className="space-y-4 border-t border-white/10 pt-4">
        <Toggle
          label="Akses LAN"
          hint="Mengikat server ke jaringan lokal (0.0.0.0) agar perangkat lain di Wi-Fi yang sama bisa mengakses MCP. Perlu restart server untuk diterapkan."
          checked={status?.lanEnabled ?? false}
          disabled={busy !== null || status === null}
          onChange={(enabled) =>
            void run('lan', () => HubBackend.setLanAccess({ enabled }))
          }
        />
        {status?.lanEnabled && (
          <div className="rounded-xl border border-warn/35 bg-warn/10 p-3 text-sm text-warn">
            Peringatan keamanan: dengan Akses LAN aktif, siapa pun di jaringan yang sama dapat
            menjangkau server ini. Token agent tetap wajib untuk MCP, tetapi jangan aktifkan di
            Wi-Fi publik, dan matikan bila tidak dipakai.
          </div>
        )}
        <Toggle
          label="WakeLock"
          hint="Menahan CPU tetap bangun selama server lokal berjalan agar tidak dibekukan saat layar mati. Memakai baterai lebih banyak."
          checked={status?.wakeLockEnabled ?? false}
          disabled={busy !== null || status === null}
          onChange={(enabled) =>
            void run('wakelock', () => HubBackend.setWakeLock({ enabled }))
          }
        />
        <Toggle
          label="Auto-start saat boot"
          hint="Menyalakan server lokal otomatis setelah perangkat restart."
          checked={status?.autoStartEnabled ?? false}
          disabled={busy !== null || status === null}
          onChange={(enabled) =>
            void run('autostart', () => HubBackend.setAutoStart({ enabled }))
          }
        />
      </div>

      {status?.mcpUrl && (
        <div className="space-y-3 border-t border-white/10 pt-4">
          <CopyRow label="Alamat MCP lokal (perangkat ini)" value={status.mcpUrl} />
          {status.lanMcpUrl && (
            <CopyRow label="Alamat MCP LAN (perangkat lain)" value={status.lanMcpUrl} />
          )}
          <p className="text-xs leading-relaxed text-muted">
            Pakai alamat MCP ini di klien AI dengan token agent masing-masing (buat di halaman
            Agents) — bukan admin token.
          </p>
        </div>
      )}

      <div className="border-t border-white/10 pt-4">
        <Btn variant="soft" disabled={testing || busy !== null} onClick={() => void testDeviceBackend()}>
          {testing ? 'Menguji backend perangkat…' : 'Tes backend perangkat'}
        </Btn>
        {steps && (
          <ul className="mt-3 space-y-2">
            {steps.map((step) => (
              <li key={step.label} className="glass-soft flex items-start gap-3 px-3 py-2 text-sm">
                <Badge
                  tone={
                    step.state === 'ok'
                      ? 'ok'
                      : step.state === 'fail'
                        ? 'err'
                        : step.state === 'running'
                          ? 'info'
                          : 'muted'
                  }
                >
                  {step.state === 'ok'
                    ? 'OK'
                    : step.state === 'fail'
                      ? 'Gagal'
                      : step.state === 'running'
                        ? 'Berjalan'
                        : 'Dilewati'}
                </Badge>
                <span>
                  <span className="font-medium text-fg">{step.label}</span>
                  <span className="block break-all text-muted">{step.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}


/** Hasil tes koneksi nyata per rumah server. */
interface HomeTest {
  state: 'idle' | 'testing' | 'ok' | 'warn' | 'fail';
  msg: string;
  health?: Health;
  authOk?: boolean | null;
  latencyMs?: number;
}

const IDLE_TEST: HomeTest = { state: 'idle', msg: '' };

function TestResultView({ home, test }: { home: ServerHome; test: HomeTest }) {
  if (test.state === 'idle') return null;
  if (test.state === 'testing') {
    return <p className="text-sm text-muted">Menguji koneksi… {test.msg}</p>;
  }
  const rows = capabilityRows(test.health);
  const tone =
    test.state === 'ok'
      ? 'border-ok/35 bg-ok/10 text-ok'
      : test.state === 'warn'
        ? 'border-warn/40 bg-warn/10 text-warn'
        : 'border-err/40 bg-err/10 text-err';
  return (
    <div className={`min-w-0 rounded-xl border p-3 text-sm leading-relaxed ${tone}`}>
      <p className="break-all">{test.msg}</p>
      {test.health && (
        <p className="mt-1 text-fg">
          Backend terdeteksi:{' '}
          <b>{backendKindLabel(detectBackendKind(test.health, home))}</b>
          {test.health.version ? ` · versi ${test.health.version}` : ' · versi tidak dilaporkan'}
          {typeof test.latencyMs === 'number' ? ` · ${test.latencyMs} ms` : ''}
          {test.authOk === true
            ? ' · admin token diterima'
            : test.authOk === false
              ? ' · admin token DITOLAK'
              : ' · admin token belum diisi'}
        </p>
      )}
      {rows.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {rows.map((r) => (
            <Badge key={r.key} tone={r.ok ? 'ok' : 'warn'}>
              {r.label}: {r.valueText}
            </Badge>
          ))}
        </div>
      )}
      {test.health && rows.length === 0 && (
        <p className="mt-1 text-xs text-muted">
          Backend ini tidak melaporkan capabilities di /api/health; fitur lampiran/deploy/
          realtime diasumsikan seperti backend Rust biasa.
        </p>
      )}
    </div>
  );
}

function HomeConnectionCard({
  home,
  title,
  url,
  token,
  urlHint,
  urlPlaceholder,
  active,
  test,
  onUrlChange,
  onTokenChange,
  onSaveAndTest,
}: {
  home: 'vps' | 'worker';
  title: string;
  url: string;
  token: string;
  urlHint: string;
  urlPlaceholder: string;
  active: boolean;
  test: HomeTest;
  onUrlChange: (v: string) => void;
  onTokenChange: (v: string) => void;
  onSaveAndTest: () => void;
}) {
  const [showToken, setShowToken] = useState(false);
  return (
    <section className="glass min-w-0 mt-5 space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-bold text-fg">Koneksi {title}</h2>
        {active && <Badge tone="neon">Rumah aktif</Badge>}
      </div>
      <Field label="URL backend" hint={urlHint}>
        <input
          className="input"
          value={url}
          onChange={(e) => onUrlChange(e.target.value)}
          placeholder={urlPlaceholder}
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
        />
      </Field>
      <Field label={`Admin token ${title}`}>
        <div className="flex gap-2">
          <input
            className="input"
            type={showToken ? 'text' : 'password'}
            value={token}
            onChange={(e) => onTokenChange(e.target.value)}
            placeholder={`Token admin rumah ${title}`}
            autoCapitalize="none"
            autoCorrect="off"
          />
          <Btn variant="ghost" type="button" onClick={() => setShowToken((v) => !v)}>
            {showToken ? 'Sembunyi' : 'Lihat'}
          </Btn>
        </div>
      </Field>
      <p className="text-xs leading-relaxed text-muted">
        Token rumah ini disimpan terpisah dari rumah lain, hanya di penyimpanan lokal
        perangkat ini (localStorage), dan dikirim sebagai header Bearer ke URL di atas.
        Token server lokal (Perangkat ini) tidak pernah ditulis ke localStorage. Jangan
        bagikan token ini, dan pakai HTTPS bila backend diakses lewat internet.
        {home === 'worker' &&
          ' Fitur lampiran/deploy/realtime rumah Worker mengikuti capabilities yang dilaporkan /api/health Worker kamu.'}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Btn onClick={onSaveAndTest} disabled={test.state === 'testing'}>
          {test.state === 'testing'
            ? 'Menguji koneksi…'
            : active
              ? 'Simpan & tes koneksi'
              : `Simpan, jadikan aktif & tes koneksi`}
        </Btn>
      </div>
      <TestResultView home={home} test={test} />
    </section>
  );
}

export default function Settings() {
  const native = isNative();
  const backendMode = useStore((s) => s.backendMode);
  const setBackendMode = useStore((s) => s.setBackendMode);
  const setHomeConnection = useStore((s) => s.setHomeConnection);
  const vpsBackendUrl = useStore((s) => s.vpsBackendUrl);
  const vpsAdminToken = useStore((s) => s.vpsAdminToken);
  const workerBackendUrl = useStore((s) => s.workerBackendUrl);
  const workerAdminToken = useStore((s) => s.workerAdminToken);
  const adminToken = useStore((s) => s.adminToken);
  const backendUrl = useStore((s) => s.backendUrl);
  const localState = useStore((s) => s.localState);
  const setHealth = useStore((s) => s.setHealth);

  const [vpsUrl, setVpsUrl] = useState(vpsBackendUrl);
  const [vpsToken, setVpsToken] = useState(vpsAdminToken);
  const [workerUrl, setWorkerUrl] = useState(workerBackendUrl);
  const [workerToken, setWorkerToken] = useState(workerAdminToken);
  const [tests, setTests] = useState<Record<ServerHome, HomeTest>>({
    ondevice: IDLE_TEST,
    vps: IDLE_TEST,
    worker: IDLE_TEST,
  });
  const pendingOnDeviceTest = useRef(false);
  const initialTestDone = useRef(false);

  const [server, setServer] = useState<ServerSettings | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverSaved, setServerSaved] = useState(false);

  const loadServer = useCallback(async () => {
    if (!useStore.getState().adminToken) return;
    setServerLoading(true);
    setServerError(null);
    try {
      setServer(await api.serverSettings());
    } catch (e) {
      setServerError(errMsg(e) || 'Gagal memuat pengaturan server');
    } finally {
      setServerLoading(false);
    }
  }, []);

  // Muat ulang pengaturan server setiap koneksi aktif berubah
  // (ganti rumah, bootstrap lokal selesai, token diganti).
  useEffect(() => {
    setServer(null);
    void loadServer();
  }, [loadServer, backendMode, localState, adminToken, backendUrl]);

  const setTest = useCallback((home: ServerHome, test: HomeTest) => {
    setTests((prev) => ({ ...prev, [home]: test }));
  }, []);

  /** Tes nyata /api/health (+ auth) ke alamat rumah tujuan. */
  const runTest = useCallback(
    async (home: ServerHome, url: string, token: string) => {
      setTest(home, { state: 'testing', msg: `GET ${url}/api/health` });
      try {
        const result: ConnectionTestResult = await testConnection(url, token);
        const isActive = useStore.getState().backendMode === home;
        if (isActive) setHealth(result.health, null);
        const kind = backendKindLabel(detectBackendKind(result.health, home));
        const mismatch = backendMatchesHome(result.health, home) === false;
        if (result.authOk === false) {
          setTest(home, {
            state: 'fail',
            msg: `Server ${kind} di ${url} menjawab, tetapi admin token rumah ${homeTitle(home)} ditolak. Periksa token-nya — data belum bisa dimuat dengan token ini.`,
            health: result.health,
            authOk: result.authOk,
            latencyMs: result.latencyMs,
          });
          return;
        }
        setTest(home, {
          state: mismatch ? 'warn' : 'ok',
          msg: mismatch
            ? `Terhubung ke ${url}, tetapi yang menjawab adalah backend ${kind} — tidak cocok dengan rumah ${homeTitle(home)} yang dipilih. Periksa lagi URL-nya; aplikasi tetap memakai alamat ini apa adanya.`
            : `Terhubung ke rumah ${homeTitle(home)} di ${url}.`,
          health: result.health,
          authOk: result.authOk,
          latencyMs: result.latencyMs,
        });
        if (isActive && result.authOk) {
          startWs();
          void loadServer();
        }
      } catch (e) {
        const msg = errMsg(e) || 'Koneksi gagal';
        if (useStore.getState().backendMode === home) setHealth(null, msg);
        setTest(home, { state: 'fail', msg });
      }
    },
    [loadServer, setHealth, setTest],
  );

  /** Tes rumah ondevice menunggu server lokal benar-benar siap. */
  const testOnDevice = useCallback(() => {
    const s = useStore.getState();
    if (s.localState === 'ready' && s.onDeviceAdminToken) {
      pendingOnDeviceTest.current = false;
      void runTest('ondevice', s.onDeviceBackendUrl, s.onDeviceAdminToken);
    } else if (s.localState === 'error' || s.localState === 'stopped') {
      pendingOnDeviceTest.current = false;
      setTest('ondevice', {
        state: 'fail',
        msg:
          s.localError ||
          'Server lokal tidak berjalan. Nyalakan dari kartu Server Lokal di bawah.',
      });
    } else {
      pendingOnDeviceTest.current = true;
      setTest('ondevice', {
        state: 'testing',
        msg: 'menyalakan server lokal di perangkat ini…',
      });
    }
  }, [runTest, setTest]);

  useEffect(() => {
    if (pendingOnDeviceTest.current && backendMode === 'ondevice') {
      testOnDevice();
    }
  }, [backendMode, localState, testOnDevice]);

  // Saat halaman dibuka, tes rumah aktif sekali agar statusnya nyata,
  // bukan sisa tampilan lama.
  useEffect(() => {
    if (initialTestDone.current) return;
    initialTestDone.current = true;
    const s = useStore.getState();
    if (s.backendMode === 'ondevice') {
      if (isNative()) testOnDevice();
    } else if (s.backendUrl) {
      void runTest(s.backendMode, s.backendUrl, s.adminToken);
    }
  }, [runTest, testOnDevice]);

  function chooseHome(home: ServerHome) {
    if (home === 'ondevice' && !native) return;
    setBackendMode(home);
    // Tes koneksi nyata setiap memilih rumah (termasuk memilih ulang
    // rumah aktif = tes ulang).
    if (home === 'ondevice') {
      testOnDevice();
      return;
    }
    const s = useStore.getState();
    const url = home === 'vps' ? s.vpsBackendUrl : s.workerBackendUrl;
    const token = home === 'vps' ? s.vpsAdminToken : s.workerAdminToken;
    if (!url) {
      setTest(home, {
        state: 'fail',
        msg: `URL rumah ${homeTitle(home)} belum diisi. Isi form Koneksi ${homeTitle(home)} di bawah lalu Simpan & tes koneksi.`,
      });
      setHealth(null, `URL rumah ${homeTitle(home)} belum diisi.`);
      return;
    }
    void runTest(home, url, token);
  }

  function saveAndTest(home: 'vps' | 'worker') {
    const rawUrl = home === 'vps' ? vpsUrl : workerUrl;
    const token = (home === 'vps' ? vpsToken : workerToken).trim();
    const cleaned = cleanServerUrl(rawUrl);
    if (!cleaned.ok) {
      setTest(home, { state: 'fail', msg: cleaned.error ?? 'URL tidak valid.' });
      return;
    }
    if (home === 'vps') {
      setVpsUrl(cleaned.url);
      setVpsToken(token);
    } else {
      setWorkerUrl(cleaned.url);
      setWorkerToken(token);
    }
    setHomeConnection(home, cleaned.url, token);
    setBackendMode(home);
    void runTest(home, cleaned.url, token);
  }

  async function saveServer() {
    if (!server) return;
    setServerSaved(false);
    setServerError(null);
    try {
      await api.updateServerSettings({
        max_depth: Number(server.max_depth ?? 0),
        rate_limit_per_min: Number(server.rate_limit_per_min ?? 0),
        task_expiry_hours: Number(server.task_expiry_hours ?? 0),
      });
      setServerSaved(true);
      void loadServer();
    } catch (e) {
      setServerError(errMsg(e) || 'Gagal menyimpan pengaturan server');
    }
  }

  const homeAddress: Record<ServerHome, string> = {
    ondevice: DEFAULT_BACKEND,
    vps: vpsBackendUrl || '(URL belum diisi)',
    worker: workerBackendUrl || '(URL belum diisi)',
  };

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle
        title="Pengaturan"
        subtitle={`Rumah server & koneksi Muse Agent Hub · aplikasi v${APP_VERSION}`}
      />

      <section id="rumah-server" className="glass min-w-0 scroll-mt-24 space-y-4 p-5">
        <h2 className="font-bold text-fg">Rumah Server</h2>
        <p className="text-sm leading-relaxed text-muted">
          Pilih satu rumah aktif. Memilih rumah langsung menguji koneksinya
          (/api/health) dan menampilkan versi serta jenis backend yang menjawab.
        </p>
        <div
          className="grid w-full min-w-0 gap-3 sm:grid-cols-3"
          role="radiogroup"
          aria-label="Rumah Server"
        >
          {SERVER_HOMES.map((opt) => {
            const active = backendMode === opt.id;
            const disabled = opt.id === 'ondevice' && !native;
            const test = tests[opt.id];
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => chooseHome(opt.id)}
                className={`min-w-0 rounded-2xl border p-4 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? 'border-neon2/60 bg-neon/15 shadow-neon'
                    : 'border-white/10 bg-white/5 hover:bg-neon/10'
                }`}
              >
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-fg">{opt.title}</span>
                  {active && <Badge tone="neon">Aktif</Badge>}
                </span>
                <span className="mt-1 block text-sm leading-relaxed text-muted">
                  {disabled
                    ? 'Hanya tersedia di APK Android — tidak bisa dipilih di web.'
                    : opt.hint}
                </span>
                <span className="mt-2 block break-all text-xs text-neon3">
                  {homeAddress[opt.id]}
                </span>
                <span className="mt-2 block">
                  {test.state === 'testing' ? (
                    <Badge tone="info">Menguji koneksi…</Badge>
                  ) : test.state === 'ok' ? (
                    <Badge tone="ok">
                      Terhubung{test.health?.version ? ` · v${test.health.version}` : ''}
                    </Badge>
                  ) : test.state === 'warn' ? (
                    <Badge tone="warn">Terhubung, jenis backend tidak cocok</Badge>
                  ) : test.state === 'fail' ? (
                    <Badge tone="err">Tidak terjangkau / gagal</Badge>
                  ) : (
                    <Badge tone="muted">Belum dites</Badge>
                  )}
                </span>
              </button>
            );
          })}
        </div>

        <div className="rounded-xl border border-warn/35 bg-warn/10 p-3 text-sm leading-relaxed text-warn">
          <b>Data tiap rumah terpisah.</b> Agent, channel, pesan, dan tugas di Perangkat ini,
          VPS, dan Cloudflare Worker adalah data yang berbeda — pindah rumah berarti pindah
          data. Tidak ada sinkronisasi atau percabangan otomatis antar rumah, dan memilih
          rumah lain tidak menghapus data rumah sebelumnya.
        </div>

        {backendMode === 'ondevice' && (
          <>
            <p className="text-sm text-muted">
              Status server lokal: {localState === 'ready'
                ? 'berjalan dan terhubung.'
                : localState === 'starting'
                  ? 'sedang dinyalakan…'
                  : localState === 'stopped'
                    ? 'berhenti — nyalakan dari kartu Server Lokal di bawah.'
                    : localState === 'error'
                      ? 'gagal dinyalakan — lihat error di kartu Server Lokal di bawah.'
                      : 'menunggu dinyalakan…'}
            </p>
            <TestResultView home="ondevice" test={tests.ondevice} />
          </>
        )}
      </section>

      <LocalServerCard />

      <HomeConnectionCard
        home="vps"
        title="VPS / Server"
        url={vpsUrl}
        token={vpsToken}
        urlHint={`Contoh preset instabox Astr: ${VPS_PRESET_URL} — bisa diganti URL VPS/PC/Termux kamu sendiri, tanpa /api di akhir.`}
        urlPlaceholder={VPS_PRESET_URL}
        active={backendMode === 'vps'}
        test={tests.vps}
        onUrlChange={setVpsUrl}
        onTokenChange={setVpsToken}
        onSaveAndTest={() => saveAndTest('vps')}
      />

      <HomeConnectionCard
        home="worker"
        title="Cloudflare Worker"
        url={workerUrl}
        token={workerToken}
        urlHint={`Preset: ${WORKER_PLACEHOLDER_URL} — custom domain Worker Astr, bisa diganti URL Worker lain, tanpa /api di akhir.`}
        urlPlaceholder={WORKER_PLACEHOLDER_URL}
        active={backendMode === 'worker'}
        test={tests.worker}
        onUrlChange={setWorkerUrl}
        onTokenChange={setWorkerToken}
        onSaveAndTest={() => saveAndTest('worker')}
      />

      <section className="glass min-w-0 mt-5 space-y-4 p-5">
        <h2 className="font-bold text-fg">Pengaturan server</h2>
        <p className="text-sm text-muted">
          Pengaturan ini milik backend rumah aktif ({homeTitle(backendMode)}); rumah lain
          punya pengaturannya sendiri.
        </p>
        {!adminToken ? (
          <p className="text-sm text-muted">
            {backendMode === 'ondevice'
              ? 'Server lokal belum terhubung — nyalakan dari kartu Server Lokal di atas untuk memuat pengaturan server.'
              : `Isi admin token rumah ${homeTitle(backendMode)} dan tes koneksi dulu untuk memuat pengaturan server.`}
          </p>
        ) : serverLoading && !server ? (
          <Loading label="Memuat pengaturan server…" />
        ) : serverError && !server ? (
          <ErrorBox message={serverError} onRetry={() => void loadServer()} />
        ) : server ? (
          <>
            <div className="grid w-full min-w-0 gap-4 sm:grid-cols-3">
              <Field label="Kedalaman balasan maks (max_depth)">
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={server.max_depth ?? ''}
                  onChange={(e) => setServer({ ...server, max_depth: Number(e.target.value) })}
                />
              </Field>
              <Field label="Rate limit / menit">
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={server.rate_limit_per_min ?? ''}
                  onChange={(e) =>
                    setServer({ ...server, rate_limit_per_min: Number(e.target.value) })
                  }
                />
              </Field>
              <Field label="Kedaluwarsa tugas (jam)">
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={server.task_expiry_hours ?? ''}
                  onChange={(e) =>
                    setServer({ ...server, task_expiry_hours: Number(e.target.value) })
                  }
                />
              </Field>
            </div>
            {serverError && <p className="text-sm text-err">{serverError}</p>}
            <div className="flex items-center gap-3">
              <Btn variant="soft" onClick={() => void saveServer()}>
                Simpan pengaturan server
              </Btn>
              {serverSaved && <Badge tone="ok">Tersimpan di server</Badge>}
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
