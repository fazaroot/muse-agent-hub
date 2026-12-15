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
import type {
  BackupImportSummary,
  BackupPreview,
  Health,
  ServerSettings,
} from '../lib/types';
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
  checkedAt?: string;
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

function HealthCenter({
  tests,
  activeHome,
  addresses,
  checking,
  onCheckAll,
  onChoose,
}: {
  tests: Record<ServerHome, HomeTest>;
  activeHome: ServerHome;
  addresses: Record<ServerHome, string>;
  checking: boolean;
  onCheckAll: () => void;
  onChoose: (home: ServerHome) => void;
}) {
  const native = isNative();
  return (
    <section className="glass min-w-0 mt-5 space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-bold text-fg">Health Center 3 Rumah</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Status nyata dari /api/health dan auth check tiap rumah. Rumah yang mati tidak
            otomatis dipindahkan karena data tiap rumah terpisah; gunakan backup terenkripsi
            untuk migrasi, lalu pilih rumah tujuan.
          </p>
        </div>
        <Btn variant="soft" onClick={onCheckAll} disabled={checking}>
          {checking ? 'Mengecek semua…' : 'Cek semua rumah'}
        </Btn>
      </div>
      <div className="grid w-full min-w-0 gap-3">
        {SERVER_HOMES.map((opt) => {
          const test = tests[opt.id];
          const disabled = opt.id === 'ondevice' && !native;
          const online = test.state === 'ok' || test.state === 'warn';
          return (
            <div
              key={opt.id}
              className="min-w-0 rounded-2xl border border-white/10 bg-white/5 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-fg">
                  {opt.title}
                  {activeHome === opt.id && (
                    <span className="ml-2">
                      <Badge tone="neon">Aktif</Badge>
                    </span>
                  )}
                </p>
                {disabled ? (
                  <Badge tone="muted">Hanya APK Android</Badge>
                ) : test.state === 'testing' ? (
                  <Badge tone="info">Mengecek…</Badge>
                ) : online ? (
                  <Badge tone={test.state === 'ok' ? 'ok' : 'warn'}>Online</Badge>
                ) : test.state === 'fail' ? (
                  <Badge tone="err">Offline / gagal</Badge>
                ) : (
                  <Badge tone="muted">Belum dicek</Badge>
                )}
              </div>
              <p className="mt-1 break-all text-xs text-neon3">{addresses[opt.id]}</p>
              <div className="mt-2 space-y-1 text-sm leading-relaxed text-muted">
                <p>
                  Versi:{' '}
                  <b className="text-fg">{test.health?.version ?? 'belum diketahui'}</b>
                  {' · '}Backend:{' '}
                  <b className="text-fg">
                    {test.health
                      ? backendKindLabel(detectBackendKind(test.health, opt.id))
                      : 'belum diketahui'}
                  </b>
                  {typeof test.latencyMs === 'number' && (
                    <>
                      {' · '}Latensi: <b className="text-fg">{test.latencyMs} ms</b>
                    </>
                  )}
                </p>
                <p>
                  Auth:{' '}
                  <b className="text-fg">
                    {test.authOk === true
                      ? 'admin token diterima'
                      : test.authOk === false
                        ? 'admin token ditolak'
                        : 'belum terverifikasi'}
                  </b>
                  {' · '}Terakhir dicek:{' '}
                  <b className="text-fg">{test.checkedAt ?? 'belum pernah'}</b>
                </p>
                {test.msg && <p className="break-all">{test.msg}</p>}
              </div>
              {activeHome !== opt.id && !disabled && (
                <div className="mt-3">
                  <Btn variant="ghost" onClick={() => onChoose(opt.id)}>
                    Pindah ke rumah ini
                  </Btn>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function formatBytes(bytes?: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function BackupPreviewView({ preview }: { preview: BackupPreview }) {
  const counts = preview.counts ?? {};
  const matched = preview.matched ?? {};
  const fresh = preview.new ?? {};
  const rows: Array<[string, number | undefined, number | undefined, number | undefined]> = [
    ['Agent', counts.agents, matched.agents, fresh.agents],
    ['Token agent', counts.agent_tokens, matched.agent_tokens, fresh.agent_tokens],
    ['Channel', counts.channels, matched.channels, fresh.channels],
    ['Pesan', counts.messages, matched.messages, fresh.messages],
    ['Task', counts.tasks, matched.tasks, fresh.tasks],
    ['Lampiran', counts.attachments, matched.attachments, fresh.attachments],
    ['Situs', counts.sites, matched.sites, undefined],
  ];
  return (
    <div className="min-w-0 space-y-3 rounded-2xl border border-neon2/30 bg-neon/10 p-4">
      <div>
        <p className="font-semibold text-fg">Preview backup</p>
        <p className="mt-1 break-all text-sm leading-relaxed text-muted">
          Sumber {preview.source_backend ?? 'tidak diketahui'}
          {preview.source_version ? ` v${preview.source_version}` : ''}
          {preview.created_at ? ` · dibuat ${preview.created_at}` : ''}
          {` · mode ${preview.mode === 'replace' ? 'ganti total' : 'gabung'}`}
          {` · ${counts.files ?? 0} file (${formatBytes(counts.file_bytes)})`}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {rows.map(([label, total, same, added]) => (
          <div key={label} className="min-w-0 rounded-xl bg-black/20 p-3">
            <p className="text-xs text-muted">{label}</p>
            <p className="mt-1 font-bold text-fg">{total ?? 0}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              {preview.mode === 'replace'
                ? 'akan dipasang'
                : `${same ?? 0} sama · ${added ?? 0} baru`}
            </p>
          </div>
        ))}
      </div>
      {preview.settings && preview.settings.length > 0 && (
        <p className="break-all text-xs leading-relaxed text-muted">
          Pengaturan yang ikut:{' '}
          {preview.settings.map((s) => `${s.key ?? ''}=${s.value ?? ''}`).join(', ')}
        </p>
      )}
      {preview.warnings?.map((warning) => (
        <p
          key={warning}
          className="rounded-xl border border-warn/35 bg-warn/10 p-3 text-sm leading-relaxed text-warn"
        >
          {warning}
        </p>
      ))}
      {preview.errors?.map((error) => (
        <p
          key={error}
          className="rounded-xl border border-err/40 bg-err/10 p-3 text-sm leading-relaxed text-err"
        >
          {error}
        </p>
      ))}
      <Badge tone={preview.can_import ? 'ok' : 'err'}>
        {preview.can_import ? 'Siap diimpor' : 'Tidak bisa diimpor ke rumah ini'}
      </Badge>
    </div>
  );
}

function BackupMigrationCard({
  activeHome,
  onImported,
}: {
  activeHome: ServerHome;
  onImported: () => void;
}) {
  const [exportPass, setExportPass] = useState('');
  const [exportConfirm, setExportConfirm] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPass, setImportPass] = useState('');
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [summary, setSummary] = useState<BackupImportSummary | null>(null);
  const [rollbackReady, setRollbackReady] = useState(false);
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function resetImportProof() {
    setPreview(null);
    setSummary(null);
    setRollbackReady(false);
    setReplaceConfirmed(false);
    setNotice(null);
  }

  async function runExport(rollback: boolean) {
    const passphrase = rollback ? importPass : exportPass;
    setError(null);
    setNotice(null);
    if ([...passphrase].length < 8) {
      setError('Passphrase backup minimal 8 karakter; disarankan 12 karakter atau lebih.');
      return;
    }
    if (!rollback && exportPass !== exportConfirm) {
      setError('Konfirmasi passphrase export tidak sama.');
      return;
    }
    setBusy(rollback ? 'rollback' : 'export');
    try {
      const result = await api.exportBackup(passphrase);
      downloadBlob(
        result.blob,
        rollback ? `rollback-${result.filename}` : result.filename,
      );
      if (rollback) {
        setRollbackReady(true);
        setNotice(
          'Backup rollback rumah aktif sudah diminta unduh. Pastikan file rollback-*.hubbackup benar-benar tersimpan sebelum import; passphrase-nya sama dengan passphrase import yang kamu isi.',
        );
      } else {
        setNotice(
          `Backup terenkripsi ${result.filename} diminta unduh. Simpan passphrase-nya terpisah; tanpa passphrase file ini tidak bisa dibuka.`,
        );
        setExportPass('');
        setExportConfirm('');
      }
    } catch (e) {
      setError(errMsg(e));
      if (rollback) setRollbackReady(false);
    } finally {
      setBusy(null);
    }
  }

  async function runPreview() {
    setError(null);
    setNotice(null);
    setSummary(null);
    if (!importFile) {
      setError('Pilih file .hubbackup dulu.');
      return;
    }
    if ([...importPass].length < 8) {
      setError('Passphrase backup minimal 8 karakter.');
      return;
    }
    setBusy('preview');
    try {
      setPreview(await api.previewBackup(importFile, importPass, mode));
    } catch (e) {
      setPreview(null);
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function runImport() {
    setError(null);
    setNotice(null);
    if (!importFile || !preview?.can_import) {
      setError('Jalankan preview dulu dan pastikan backup dinyatakan siap diimpor.');
      return;
    }
    if (!rollbackReady) {
      setError('Unduh backup rollback rumah aktif dulu sebelum import.');
      return;
    }
    if (mode === 'replace' && !replaceConfirmed) {
      setError('Centang konfirmasi ganti total dulu.');
      return;
    }
    setBusy('import');
    try {
      const result = await api.importBackup(importFile, importPass, mode);
      setSummary(result);
      setPreview(null);
      setRollbackReady(false);
      setReplaceConfirmed(false);
      setImportPass('');
      setNotice(
        'Import selesai. Token agent lama dari backup tetap bisa dipakai karena hash token ikut di dalam file terenkripsi; admin token dan PIN rumah tujuan tidak berubah.',
      );
      onImported();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="glass min-w-0 mt-5 space-y-5 p-5">
      <div>
        <h2 className="font-bold text-fg">Backup & Migrasi Antar Rumah</h2>
        <p className="mt-1 text-sm leading-relaxed text-muted">
          Export rumah aktif <b className="text-fg">{homeTitle(activeHome)}</b> menjadi file{' '}
          <code className="text-neon3">.hubbackup</code> terenkripsi AES-256-GCM. Isinya
          agent, hash token agent, channel, pesan, task, hasil task, avatar, lampiran, situs,
          audit log, dan pengaturan anti-loop. Admin token, PIN dashboard, secret server, dan
          agent Demo tidak ikut. Untuk pindah rumah: export di rumah sumber, pindah ke rumah
          tujuan, lalu preview dan import file yang sama di sana.
        </p>
      </div>

      <div className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-white/5 p-4">
        <h3 className="font-semibold text-fg">Export backup terenkripsi</h3>
        <div className="grid w-full min-w-0 gap-4 sm:grid-cols-2">
          <Field
            label="Passphrase backup"
            hint="Minimal 8 karakter, disarankan 12+. Tidak disimpan aplikasi."
          >
            <input
              className="input"
              type="password"
              value={exportPass}
              onChange={(e) => setExportPass(e.target.value)}
              autoComplete="new-password"
              placeholder="Passphrase kuat"
            />
          </Field>
          <Field label="Ulangi passphrase">
            <input
              className="input"
              type="password"
              value={exportConfirm}
              onChange={(e) => setExportConfirm(e.target.value)}
              autoComplete="new-password"
              placeholder="Ulangi passphrase"
            />
          </Field>
        </div>
        <Btn onClick={() => void runExport(false)} disabled={busy !== null}>
          {busy === 'export' ? 'Membuat backup…' : 'Export .hubbackup'}
        </Btn>
      </div>

      <div className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-white/5 p-4">
        <h3 className="font-semibold text-fg">Import ke rumah aktif</h3>
        <Field label="File backup" hint="Pilih file .hubbackup hasil export Muse Agent Hub.">
          <input
            className="input"
            type="file"
            accept=".hubbackup,application/json,application/vnd.muse-agent-hub.backup+json"
            onChange={(e) => {
              setImportFile(e.target.files?.[0] ?? null);
              resetImportProof();
            }}
          />
        </Field>
        {importFile && (
          <p className="break-all text-sm text-muted">
            File dipilih: <b className="text-fg">{importFile.name}</b> ({formatBytes(importFile.size)})
          </p>
        )}
        <Field label="Passphrase file backup">
          <input
            className="input"
            type="password"
            value={importPass}
            onChange={(e) => {
              setImportPass(e.target.value);
              resetImportProof();
            }}
            autoComplete="current-password"
            placeholder="Passphrase saat export"
          />
        </Field>
        <div className="grid w-full min-w-0 gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Mode import backup">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'merge'}
            onClick={() => {
              setMode('merge');
              resetImportProof();
            }}
            className={`min-w-0 rounded-2xl border p-4 text-left transition ${
              mode === 'merge'
                ? 'border-neon2/60 bg-neon/15 shadow-neon'
                : 'border-white/10 bg-white/5 hover:bg-neon/10'
            }`}
          >
            <span className="font-semibold text-fg">Gabung (merge)</span>
            <span className="mt-1 block text-sm leading-relaxed text-muted">
              Data tujuan dipertahankan. Agent dicocokkan nama, channel slug, pesan dan
              lampiran yang sama tidak didobelkan.
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'replace'}
            onClick={() => {
              setMode('replace');
              resetImportProof();
            }}
            className={`min-w-0 rounded-2xl border p-4 text-left transition ${
              mode === 'replace'
                ? 'border-err/60 bg-err/10'
                : 'border-white/10 bg-white/5 hover:bg-neon/10'
            }`}
          >
            <span className="font-semibold text-fg">Ganti total (replace)</span>
            <span className="mt-1 block text-sm leading-relaxed text-muted">
              Agent, channel, pesan, task, lampiran, dan situs rumah tujuan dihapus lalu
              diganti isi backup persis.
            </span>
          </button>
        </div>

        <div className="flex flex-wrap gap-3">
          <Btn variant="soft" onClick={() => void runPreview()} disabled={busy !== null}>
            {busy === 'preview' ? 'Membaca preview…' : '1. Preview import'}
          </Btn>
          <Btn
            variant="ghost"
            onClick={() => void runExport(true)}
            disabled={busy !== null || !preview?.can_import}
          >
            {busy === 'rollback'
              ? 'Membuat rollback…'
              : rollbackReady
                ? '2. Rollback sudah diunduh'
                : '2. Unduh rollback rumah ini'}
          </Btn>
        </div>

        {preview && <BackupPreviewView preview={preview} />}

        {mode === 'replace' && preview?.can_import && (
          <label className="flex items-start gap-3 rounded-xl border border-err/40 bg-err/10 p-3 text-sm leading-relaxed text-err">
            <input
              type="checkbox"
              className="mt-1 shrink-0"
              checked={replaceConfirmed}
              onChange={(e) => setReplaceConfirmed(e.target.checked)}
            />
            <span>
              Saya paham mode ganti total menghapus data rumah aktif saat ini dan sudah
              menyimpan file rollback-nya.
            </span>
          </label>
        )}

        <Btn
          onClick={() => void runImport()}
          disabled={
            busy !== null ||
            !preview?.can_import ||
            !rollbackReady ||
            (mode === 'replace' && !replaceConfirmed)
          }
        >
          {busy === 'import'
            ? 'Mengimpor backup…'
            : mode === 'replace'
              ? '3. Import ganti total'
              : '3. Import gabung'}
        </Btn>
        <p className="text-xs leading-relaxed text-muted">
          Import diblokir sebelum data diubah bila lampiran atau situs backup melebihi batas
          rumah tujuan, misalnya Worker tanpa R2. Preview menunjukkan error-nya.
        </p>
      </div>

      {error && (
        <p className="rounded-xl border border-err/40 bg-err/10 p-3 text-sm leading-relaxed text-err">
          {error}
        </p>
      )}
      {notice && (
        <p className="rounded-xl border border-ok/35 bg-ok/10 p-3 text-sm leading-relaxed text-ok">
          {notice}
        </p>
      )}
      {summary && (
        <div className="min-w-0 rounded-2xl border border-ok/35 bg-ok/10 p-4 text-sm leading-relaxed text-fg">
          <p className="font-semibold">Hasil import</p>
          <p className="mt-1 break-all text-muted">
            Dari {summary.source_backend ?? 'backup'}
            {summary.source_version ? ` v${summary.source_version}` : ''} · mode{' '}
            {summary.mode ?? mode} · {summary.counts?.agents ?? 0} agent ·{' '}
            {summary.counts?.messages ?? 0} pesan baru · {summary.counts?.attachments ?? 0}{' '}
            lampiran baru · {summary.counts?.sites ?? 0} situs · {summary.counts?.files ?? 0}{' '}
            file ditulis.
          </p>
        </div>
      )}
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
  const [checkingAll, setCheckingAll] = useState(false);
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
    setTests((prev) => ({
      ...prev,
      [home]: {
        ...test,
        checkedAt:
          test.checkedAt ??
          (test.state === 'testing' || test.state === 'idle'
            ? prev[home].checkedAt
            : new Date().toLocaleString('id-ID')),
      },
    }));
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

  /** Health Center: cek tiga rumah tanpa memindahkan rumah aktif. */
  const checkAllHomes = useCallback(async () => {
    setCheckingAll(true);
    try {
      const jobs: Promise<void>[] = [];
      if (isNative()) {
        jobs.push(
          (async () => {
            setTest('ondevice', {
              state: 'testing',
              msg: 'Memeriksa status server lokal…',
            });
            try {
              const status = await HubBackend.status();
              if (!status.running) {
                setTest('ondevice', {
                  state: 'fail',
                  msg:
                    status.lastError ||
                    'Server lokal tidak berjalan. Health Center tidak menyalakannya otomatis.',
                });
                return;
              }
              const conn = await HubBackend.getConnection();
              const url = (conn.backendUrl || status.backendUrl || DEFAULT_BACKEND).replace(
                /\/+$/,
                '',
              );
              await runTest('ondevice', url, conn.adminToken);
            } catch (e) {
              setTest('ondevice', { state: 'fail', msg: errMsg(e) });
            }
          })(),
        );
      }
      const remoteHomes: Array<['vps' | 'worker', string, string]> = [
        ['vps', vpsUrl, vpsToken],
        ['worker', workerUrl, workerToken],
      ];
      for (const [home, rawUrl, token] of remoteHomes) {
        const cleaned = cleanServerUrl(rawUrl);
        if (!cleaned.ok) {
          setTest(home, {
            state: 'fail',
            msg: cleaned.error ?? `URL rumah ${homeTitle(home)} belum valid.`,
          });
        } else {
          jobs.push(runTest(home, cleaned.url, token.trim()));
        }
      }
      await Promise.all(jobs);
    } finally {
      setCheckingAll(false);
    }
  }, [runTest, setTest, vpsToken, vpsUrl, workerToken, workerUrl]);

  useEffect(() => {
    if (pendingOnDeviceTest.current && backendMode === 'ondevice') {
      testOnDevice();
    }
  }, [backendMode, localState, testOnDevice]);

  // Saat halaman dibuka, Health Center mengecek tiga rumah sekali agar
  // statusnya nyata, bukan sisa tampilan lama.
  useEffect(() => {
    if (initialTestDone.current) return;
    initialTestDone.current = true;
    void checkAllHomes();
  }, [checkAllHomes]);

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
    vps: vpsUrl || vpsBackendUrl || '(URL belum diisi)',
    worker: workerUrl || workerBackendUrl || '(URL belum diisi)',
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

      <HealthCenter
        tests={tests}
        activeHome={backendMode}
        addresses={homeAddress}
        checking={checkingAll}
        onCheckAll={() => void checkAllHomes()}
        onChoose={chooseHome}
      />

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

      <BackupMigrationCard
        activeHome={backendMode}
        onImported={() => {
          startWs();
          void loadServer();
          void checkAllHomes();
        }}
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
