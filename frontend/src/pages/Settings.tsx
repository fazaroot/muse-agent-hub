import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { startWs } from '../lib/ws';
import type { ServerSettings } from '../lib/types';
import { DEFAULT_BACKEND, useStore } from '../store/useStore';
import { Badge, Btn, ErrorBox, Field, Loading, PageTitle } from '../components/ui';

export default function Settings() {
  const backendUrl = useStore((s) => s.backendUrl);
  const adminToken = useStore((s) => s.adminToken);
  const setSettings = useStore((s) => s.setSettings);
  const setHealth = useStore((s) => s.setHealth);

  const [url, setUrl] = useState(backendUrl);
  const [token, setToken] = useState(adminToken);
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
      setServerError(e instanceof Error ? e.message : 'Gagal memuat pengaturan server');
    } finally {
      setServerLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadServer();
  }, [loadServer]);

  async function saveAndTest() {
    const cleanUrl = url.trim().replace(/\/+$/, '') || DEFAULT_BACKEND;
    setUrl(cleanUrl);
    setSettings(cleanUrl, token.trim());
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
      const msg = e instanceof Error ? e.message : 'Koneksi gagal';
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
      setServerError(e instanceof Error ? e.message : 'Gagal menyimpan pengaturan server');
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title="Pengaturan" subtitle="Koneksi ke backend eksternal Muse Agent Hub" />

      <section className="glass space-y-4 p-5">
        <h2 className="font-bold text-fg">Koneksi backend</h2>
        <p className="text-sm text-muted">
          Aplikasi ini adalah klien: server berjalan terpisah (VPS/PC/Termux). Masukkan alamat
          backend dan admin token dari konfigurasi server kamu.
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
          Admin token disimpan hanya di penyimpanan lokal perangkat ini (localStorage) dan dikirim
          sebagai header Bearer ke Backend URL di atas. Jangan bagikan token ini, dan pakai HTTPS
          bila backend diakses lewat internet.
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

      <section className="glass mt-5 space-y-4 p-5">
        <h2 className="font-bold text-fg">Pengaturan server</h2>
        {!adminToken ? (
          <p className="text-sm text-muted">
            Isi admin token dan tes koneksi dulu untuk memuat pengaturan server.
          </p>
        ) : serverLoading && !server ? (
          <Loading label="Memuat pengaturan server…" />
        ) : serverError && !server ? (
          <ErrorBox message={serverError} onRetry={() => void loadServer()} />
        ) : server ? (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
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
