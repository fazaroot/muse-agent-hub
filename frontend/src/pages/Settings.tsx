import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { HubBackend, isNative, type HubBackendStatus } from '../lib/hubBackend';
import { restartLocalBackend, startLocalBackend, stopLocalBackend } from '../lib/localBackend';
import type { ServerSettings } from '../lib/types';
import { startWs } from '../lib/ws';
import { DEFAULT_BACKEND, useStore, type BackendMode } from '../store/useStore';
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
        const data = (await res.json().catch(() => null)) as
          | { status?: string; version?: string }
          | null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        update(1, {
          state: 'ok',
          detail: `Server menjawab ${data?.status ?? 'online'}${data?.version ? ` versi ${data.version}` : ''} (HTTP ${res.status})`,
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
          Mode <b className="text-fg">Di perangkat ini</b> hanya tersedia di APK Android Muse
          Agent Hub, karena backend dijalankan oleh plugin native di dalam aplikasi. Di web,
          gunakan mode <b className="text-fg">Remote server</b> di bawah — kontrol server lokal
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
          Mode aktif saat ini Remote server — menyalakan/mematikan server lokal di sini tidak
          mengubah koneksi aplikasi sampai kamu memilih mode “Di perangkat ini” di atas.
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

export default function Settings() {
  const native = isNative();
  const backendMode = useStore((s) => s.backendMode);
  const setBackendMode = useStore((s) => s.setBackendMode);
  const remoteBackendUrl = useStore((s) => s.remoteBackendUrl);
  const remoteAdminToken = useStore((s) => s.remoteAdminToken);
  const adminToken = useStore((s) => s.adminToken);
  const localState = useStore((s) => s.localState);
  const setSettings = useStore((s) => s.setSettings);
  const setHealth = useStore((s) => s.setHealth);

  const [url, setUrl] = useState(remoteBackendUrl);
  const [token, setToken] = useState(remoteAdminToken);
  const [showToken, setShowToken] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testMsg, setTestMsg] = useState('');
  const [saved, setSaved] = useState(false);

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
  // (ganti mode, bootstrap lokal selesai, token remote diganti).
  useEffect(() => {
    setServer(null);
    void loadServer();
  }, [loadServer, backendMode, localState, adminToken]);

  async function saveAndTest() {
    const cleanUrl = url.trim().replace(/\/+$/, '') || DEFAULT_BACKEND;
    setUrl(cleanUrl);
    setSettings(cleanUrl, token.trim());
    // Tes form remote berarti memakai koneksi remote: beralih mode dulu
    // agar api.ts menguji alamat yang baru disimpan, bukan server lokal.
    if (useStore.getState().backendMode !== 'remote') setBackendMode('remote');
    setSaved(true);
    setTestState('testing');
    setTestMsg('');
    try {
      const health = await api.health();
      setHealth(health, null);
      await api.authCheck();
      setTestState('ok');
      setTestMsg(
        `Terhubung. Server ${health.status ?? 'online'}${health.version ? ` versi ${health.version}` : ''}, admin token diterima.`,
      );
      startWs();
      void loadServer();
    } catch (e) {
      const msg = errMsg(e) || 'Koneksi gagal';
      setHealth(null, msg);
      setTestState('fail');
      setTestMsg(msg);
    }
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

  const modeOptions: { value: BackendMode; title: string; hint: string; disabled: boolean }[] = [
    {
      value: 'ondevice',
      title: 'Di perangkat ini',
      hint: native
        ? 'Backend berjalan di dalam aplikasi (http://127.0.0.1:8787), menyala otomatis tanpa setup manual.'
        : 'Hanya tersedia di APK Android — tidak bisa dipilih di web.',
      disabled: !native,
    },
    {
      value: 'remote',
      title: 'Remote server',
      hint: 'Backend berjalan terpisah di VPS/PC/Termux; isi Backend URL dan admin token di bawah.',
      disabled: false,
    },
  ];

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title="Pengaturan" subtitle="Mode backend dan koneksi Muse Agent Hub" />

      <section className="glass min-w-0 space-y-4 p-5">
        <h2 className="font-bold text-fg">Mode Backend</h2>
        <div className="grid w-full min-w-0 gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Mode Backend">
          {modeOptions.map((opt) => {
            const active = backendMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={opt.disabled}
                onClick={() => setBackendMode(opt.value)}
                className={`rounded-2xl border p-4 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? 'border-neon2/60 bg-neon/15 shadow-neon'
                    : 'border-white/10 bg-white/5 hover:bg-neon/10'
                }`}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-fg">{opt.title}</span>
                  {active && <Badge tone="neon">Aktif</Badge>}
                </span>
                <span className="mt-1 block text-sm leading-relaxed text-muted">{opt.hint}</span>
              </button>
            );
          })}
        </div>
        {backendMode === 'ondevice' && (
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
        )}
      </section>

      <LocalServerCard />

      <section className="glass min-w-0 mt-5 space-y-4 p-5">
        <h2 className="font-bold text-fg">Koneksi remote</h2>
        <p className="text-sm text-muted">
          Untuk mode Remote server: masukkan alamat backend dan admin token dari konfigurasi
          server kamu (VPS/PC/Termux).
          {backendMode === 'ondevice' &&
            ' Menyimpan & mengetes form ini akan beralih ke mode Remote server.'}
        </p>
        <Field label="Backend URL" hint={`Contoh: ${DEFAULT_BACKEND} atau https://hub.domainkamu.com — tanpa /api di akhir.`}>
          <input
            className="input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={DEFAULT_BACKEND}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
          />
        </Field>
        <Field label="Admin token">
          <div className="flex gap-2">
            <input
              className="input"
              type={showToken ? 'text' : 'password'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Token admin dari server"
              autoCapitalize="none"
              autoCorrect="off"
            />
            <Btn variant="ghost" type="button" onClick={() => setShowToken((v) => !v)}>
              {showToken ? 'Sembunyi' : 'Lihat'}
            </Btn>
          </div>
        </Field>

        <div className="rounded-xl border border-warn/35 bg-warn/10 p-3 text-sm text-warn">
          Admin token remote disimpan hanya di penyimpanan lokal perangkat ini (localStorage) dan
          dikirim sebagai header Bearer ke Backend URL di atas. Admin token server lokal tidak
          pernah ditulis ke localStorage. Jangan bagikan token ini, dan pakai HTTPS bila backend
          diakses lewat internet.
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Btn onClick={() => void saveAndTest()} disabled={testState === 'testing'}>
            {testState === 'testing' ? 'Menguji…' : 'Simpan & tes koneksi'}
          </Btn>
          {saved && testState !== 'testing' && <Badge tone="info">Tersimpan lokal</Badge>}
        </div>
        {testState === 'ok' && <p className="text-sm text-ok">{testMsg}</p>}
        {testState === 'fail' && <p className="text-sm text-err">{testMsg}</p>}
      </section>

      <section className="glass min-w-0 mt-5 space-y-4 p-5">
        <h2 className="font-bold text-fg">Pengaturan server</h2>
        {!adminToken ? (
          <p className="text-sm text-muted">
            {backendMode === 'ondevice'
              ? 'Server lokal belum terhubung — nyalakan dari kartu Server Lokal di atas untuk memuat pengaturan server.'
              : 'Isi admin token dan tes koneksi dulu untuk memuat pengaturan server.'}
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
