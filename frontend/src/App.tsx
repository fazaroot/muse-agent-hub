import { useEffect } from 'react';
import { HashRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { api } from './lib/api';
import { startWs, stopWs } from './lib/ws';
import { useStore } from './store/useStore';
import Layout from './components/Layout';
import { Btn, Logo } from './components/ui';
import Dashboard from './pages/Dashboard';
import Agents from './pages/Agents';
import Channels from './pages/Channels';
import Tasks from './pages/Tasks';
import Mcp from './pages/Mcp';
import Logs from './pages/Logs';
import Settings from './pages/Settings';

/**
 * Layar setup: tampil bila admin token belum diisi, agar pengguna diarahkan
 * ke Pengaturan — bukan layar kosong/error membingungkan.
 */
function SetupGate() {
  const backendUrl = useStore((s) => s.backendUrl);
  return (
    <div className="mx-auto flex min-h-[70dvh] max-w-lg flex-col items-center justify-center text-center">
      <Logo size={84} />
      <h1 className="mt-5 text-2xl font-extrabold text-fg">Selamat datang di Muse Agent Hub</h1>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Aplikasi ini adalah klien kontrol &amp; chat. Server Muse Agent Hub berjalan terpisah
        (VPS/PC/Termux) — hubungkan aplikasi ini dengan mengisi <b className="text-fg">Backend URL</b>{' '}
        dan <b className="text-fg">admin token</b> dari server kamu.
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

function Guarded({ children }: { children: JSX.Element }) {
  const adminToken = useStore((s) => s.adminToken);
  const location = useLocation();
  if (!adminToken && location.pathname !== '/settings') return <SetupGate />;
  return children;
}

export default function App() {
  const adminToken = useStore((s) => s.adminToken);
  const backendUrl = useStore((s) => s.backendUrl);
  const setHealth = useStore((s) => s.setHealth);

  // Health check berkala + WebSocket mengikuti settings.
  useEffect(() => {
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
    if (adminToken) startWs();
    else stopWs();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [adminToken, backendUrl, setHealth]);

  return (
    <HashRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Guarded><Dashboard /></Guarded>} />
          <Route path="agents" element={<Guarded><Agents /></Guarded>} />
          <Route path="channels" element={<Guarded><Channels /></Guarded>} />
          <Route path="tasks" element={<Guarded><Tasks /></Guarded>} />
          <Route path="mcp" element={<Guarded><Mcp /></Guarded>} />
          <Route path="logs" element={<Guarded><Logs /></Guarded>} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}
