import { NavLink, Outlet } from 'react-router-dom';
import { APP_VERSION, homeShort } from '../lib/serverHome';
import { useStore } from '../store/useStore';
import FloatingDock from './FloatingDock';
import { Logo } from './ui';

const NAV = [
  { to: '/', label: 'Dasbor', icon: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z' },
  { to: '/agents', label: 'Agent', icon: 'M12 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM4 21c0-4 3.6-6 8-6s8 2 8 6' },
  { to: '/channels', label: 'Channel', icon: 'M4 5h16v11H9l-5 4z' },
  { to: '/tasks', label: 'Tugas', icon: 'M5 4h14v17H5zM9 9l2 2 4-4M9 15h6' },
  { to: '/deploy', label: 'Deploy', icon: 'M12 16V4M7 9l5-5 5 5M4 16v4h16v-4' },
  { to: '/mcp', label: 'MCP', icon: 'M9 3v6M15 3v6M6 9h12v4a6 6 0 0 1-12 0zM12 19v3' },
  { to: '/logs', label: 'Log', icon: 'M6 3h12v18H6zM9 8h6M9 12h6M9 16h4' },
  { to: '/settings', label: 'Pengaturan', icon: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M2 12h3M19 12h3M4.5 4.5l2 2M17.5 17.5l2 2M19.5 4.5l-2 2M6.5 17.5l-2 2' },
];

function NavIcon({ d }: { d: string }) {
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}

function StatusPill({ compact = false }: { compact?: boolean }) {
  const health = useStore((s) => s.health);
  const healthError = useStore((s) => s.healthError);
  const wsStatus = useStore((s) => s.wsStatus);
  const backendMode = useStore((s) => s.backendMode);
  const ok = Boolean(health) && !healthError;
  return (
    <div className="glass-soft flex min-w-0 shrink items-center gap-2 px-3 py-1.5 text-xs">
      <span className={`h-2.5 w-2.5 rounded-full ${ok ? 'bg-ok pulse-dot' : 'bg-err'}`} />
      <span className="truncate text-muted">{homeShort(backendMode)} · {ok ? `online${health?.version ? ` · v${health.version}` : ''}` : 'tidak terjangkau'}</span>
      <span className={`text-faint ${compact ? 'hidden min-[480px]:inline' : ''}`}>|</span>
      <span className={`${compact ? 'hidden min-[480px]:inline' : ''} whitespace-nowrap ${wsStatus === 'open' || wsStatus === 'polling' ? 'text-ok' : 'text-warn'}`}>
        {wsStatus === 'polling'
          ? 'Polling berkala'
          : `WS ${wsStatus === 'open' ? 'terhubung' : wsStatus === 'connecting' ? 'menyambung…' : 'terputus'}`}
      </span>
    </div>
  );
}

function LockButton() {
  const health = useStore((s) => s.health);
  const isWorkerWeb =
    health?.backend === 'cloudflare-worker-d1' &&
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:';
  if (!isWorkerWeb) return null;
  return (
    <button
      type="button"
      className="glass-soft flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold text-muted transition hover:text-fg"
      onClick={async () => {
        await fetch('/pin/logout', { method: 'POST' }).catch(() => undefined);
        window.location.replace('/');
      }}
    >
      Kunci dashboard (PIN)
    </button>
  );
}

export default function Layout() {
  return (
    <div className="mx-auto flex min-h-dvh w-full min-w-0 max-w-[1400px] overflow-x-clip">
      {/* Sidebar desktop */}
      <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 flex-col gap-2 p-4 md:flex">
        <div className="glass flex items-center gap-3 p-4">
          <Logo size={42} />
          <div className="min-w-0">
            <p className="truncate font-extrabold leading-tight text-fg">Muse Agent Hub</p>
            <p className="text-xs text-muted">Kontrol &amp; chat agent · v{APP_VERSION}</p>
          </div>
        </div>
        <nav className="glass flex flex-1 flex-col gap-1 p-2" aria-label="Navigasi utama">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === '/'}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
                  isActive
                    ? 'bg-gradient-to-r from-neon/25 to-neon2/10 text-neon3 shadow-neon'
                    : 'text-muted hover:bg-white/5 hover:text-fg'
                }`
              }
            >
              <NavIcon d={n.icon} />
              {n.label}
            </NavLink>
          ))}
        </nav>
        <StatusPill />
        <LockButton />
      </aside>

      <div className="flex w-full min-w-0 flex-1 flex-col">
        {/* Header mobile */}
        <header className="safe-top sticky top-0 z-40 w-full min-w-0 px-3 pt-3 md:hidden">
          <div className="glass flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Logo size={32} />
              <p className="truncate font-extrabold text-fg">Muse Agent Hub</p>
            </div>
            <StatusPill compact />
          </div>
        </header>

        <main className="w-full min-w-0 flex-1 overflow-x-clip px-3 pb-28 pt-4 sm:px-5 md:pb-8 md:pt-6">
          <Outlet />
        </main>
      </div>

      {/* Bottom nav mobile */}
      <nav
        className="safe-bottom fixed inset-x-0 bottom-0 z-40 px-2 pb-2 md:hidden"
        aria-label="Navigasi utama"
      >
        <div className="glass flex w-full min-w-0 items-stretch justify-between px-1 py-1.5">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === '/'}
              className={({ isActive }) =>
                `flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-xl px-1 py-1.5 text-[10px] font-medium transition ${
                  isActive ? 'bg-neon/20 text-neon3' : 'text-muted'
                }`
              }
            >
              <NavIcon d={n.icon} />
              <span className="max-w-full truncate">{n.label}</span>
            </NavLink>
          ))}
        </div>
      </nav>

      <FloatingDock />
    </div>
  );
}
