import { useEffect } from 'react';
import { HashRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { api } from './lib/api';
import { isNative } from './lib/hubBackend';
import { startLocalBackend } from './lib/localBackend';
import { homeTitle, normalizeCapabilities } from './lib/serverHome';
import { startWs, stopWs } from './lib/ws';
import { useStore } from './store/useStore';
import Layout from './components/Layout';
import { Btn, Logo } from './components/ui';
import Dashboard from './pages/Dashboard';
import Agents from './pages/Agents';
import Channels from './pages/Channels';
import Tasks from './pages/Tasks';
import Deploy from './pages/Deploy';
import Mcp from './pages/Mcp';
import Logs from './pages/Logs';
import Settings from './pages/Settings';

/**
 * Layar setup remote: tampil bila mode remote dan admin token belum diisi,
 * agar pengguna diarahkan ke Pengaturan — bukan layar kosong/error.
 */
function SetupGate() {
  const backendUrl = useStore((s) => s.backendUrl);
  const backendMode = useStore((s) => s.backendMode);
  return (
    <div className="mx-auto flex min-h-[70dvh] max-w-lg flex-col items-center justify-center text-center">
      <Logo size={84} />
      <h1 className="mt-5 text-2xl font-extrabold text-fg">Selamat datang di Muse Agent Hub</h1>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Rumah server aktif adalah <b className="text-fg">{homeTitle(backendMode)}</b>. Hubungkan
        aplikasi ini dengan mengisi <b className="text-fg">URL backend</b> dan{' '}
        <b className="text-fg">admin token</b> rumah tersebut di Pengaturan, atau pilih rumah
        lain (Perangkat ini / VPS / Cloudflare Worker). Data tiap rumah terpisah.
      </p>
      <div className="glass-soft mt-5 w-full px-4 py-3 text-left text-sm">
        <p className="text-muted">Backend URL saat ini</p>
        <code className="break-all text-neon3">{backendUrl}</code>
        <p className="mt-2 text-muted">Admin token: <span className="text-warn">belum diisi</span></p>
      </div>
      <Link to="/settings" className="mt-6">
        <Btn className="px-6 py-3 text-base">Buka Pengaturan &amp; hubungkan</Btn>
      </Link>
    </div>
  );
}

/** Layar bootstrap server lokal: memuat / error asli / berhenti. */
function LocalGate() {
  const localState = useStore((s) => s.localState);
  const localError = useStore((s) => s.localError);
  const setBackendMode = useStore((s) => s.setBackendMode);

  if (localState === 'starting' || localState === 'idle') {
    return (
      <div className="mx-auto flex min-h-[70dvh] max-w-lg flex-col items-center justify-center text-center">
        <Logo size={84} />
        <div className="spinner mt-6" />
        <h1 className="mt-4 text-xl font-extrabold text-fg">Menyalakan server lokal…</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          Backend Muse Agent Hub sedang dijalankan di perangkat ini
          (http://127.0.0.1:8787). Tidak perlu setup manual.
        </p>
      </div>
    );
  }

  const stopped = localState === 'stopped';
  return (
    <div className="mx-auto flex min-h-[70dvh] max-w-lg flex-col items-center justify-center text-center">
      <Logo size={84} />
      <h1 className="mt-5 text-2xl font-extrabold text-fg">
        {stopped ? 'Server lokal berhenti' : 'Server lokal gagal dinyalakan'}
      </h1>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        {stopped
          ? 'Server di perangkat ini sedang tidak berjalan, jadi data belum bisa dimuat.'
          : 'Backend di perangkat ini belum bisa dijalankan. Pesan error asli dari perangkat:'}
      </p>
      {localError && (
        <div className="glass-soft mt-5 w-full border-err/40 px-4 py-3 text-left text-sm">
          <code className="break-all text-err">{localError}</code>
        </div>
      )}
      <div className="mt-6 flex flex-wrap justify-center gap-3">
        <Btn className="px-6 py-3" onClick={() => void startLocalBackend().catch(() => {})}>
          {stopped ? 'Nyalakan server lokal' : 'Coba lagi'}
        </Btn>
        <Btn variant="ghost" className="px-6 py-3" onClick={() => setBackendMode('vps')}>
          Pindah ke VPS / Server
        </Btn>
        <Link to="/settings">
          <Btn variant="soft" className="px-6 py-3">Pengaturan</Btn>
        </Link>
      </div>
    </div>
  );
}

function Guarded({ children }: { children: JSX.Element }) {
  const backendMode = useStore((s) => s.backendMode);
  const adminToken = useStore((s) => s.adminToken);
  const localState = useStore((s) => s.localState);
  const location = useLocation();
  if (location.pathname === '/settings') return children;
  if (backendMode === 'ondevice') {
    if (localState !== 'ready' || !adminToken) return <LocalGate />;
    return children;
  }
  if (!adminToken) return <SetupGate />;
  return children;
}

export default function App() {
  const backendMode = useStore((s) => s.backendMode);
  const localState = useStore((s) => s.localState);
  const adminToken = useStore((s) => s.adminToken);
  const backendUrl = useStore((s) => s.backendUrl);
  const setHealth = useStore((s) => s.setHealth);

  // Bootstrap on-device: native + mode ondevice + belum jalan -> start
  // otomatis tanpa gerbang setup manual. Error/berhenti tidak di-retry
  // otomatis; pengguna menekan "Coba lagi" di LocalGate/Pengaturan.
  useEffect(() => {
    if (backendMode === 'ondevice' && isNative() && localState === 'idle') {
      void startLocalBackend().catch(() => {});
    }
  }, [backendMode, localState]);

  // Health check berkala + WebSocket mengikuti koneksi aktif.
  const connected =
    !!adminToken && (backendMode !== 'ondevice' || localState === 'ready');
  useEffect(() => {
    if (!connected) {
      stopWs();
      return;
    }
    let cancelled = false;
    async function check() {
      try {
        const health = await api.health();
        if (!cancelled) setHealth(health, null);
      } catch (e) {
        if (!cancelled) setHealth(null, e instanceof Error ? e.message : 'Backend tidak terjangkau');
      }
    }
    void check();
    const timer = window.setInterval(() => void check(), 30000);
    startWs();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connected, adminToken, backendUrl, setHealth]);

  // Health pertama bisa mengubah mode realtime (mis. Worker polling):
  // restart realtime agar mengikuti kapabilitas yang baru diketahui.
  const health = useStore((s) => s.health);
  const realtime = normalizeCapabilities(health).realtime;
  useEffect(() => {
    if (connected && realtime) startWs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [realtime]);

  return (
    <HashRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Guarded><Dashboard /></Guarded>} />
          <Route path="agents" element={<Guarded><Agents /></Guarded>} />
          <Route path="channels" element={<Guarded><Channels /></Guarded>} />
          <Route path="tasks" element={<Guarded><Tasks /></Guarded>} />
          <Route path="deploy" element={<Guarded><Deploy /></Guarded>} />
          <Route path="mcp" element={<Guarded><Mcp /></Guarded>} />
          <Route path="logs" element={<Guarded><Logs /></Guarded>} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}
