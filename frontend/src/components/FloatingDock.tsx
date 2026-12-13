import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { clampFrac, dockChannelPage, dragFrac, snapFracX } from '../lib/dock';
import { useStore } from '../store/useStore';

const LS_FRAC_X = 'mah.dockFracX';
const LS_FRAC_Y = 'mah.dockFracY';
const LS_HIDDEN = 'mah.dockHidden';
const DOCK_SIZE = 56;
const MARGIN = 12;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function persist(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* abaikan */
  }
}

const ACTIONS = [
  { id: 'lempar', label: 'Lempar ide', icon: '💡' },
  { id: 'lampiran', label: 'Lampiran', icon: '📎' },
  { id: 'dashboard', label: 'Dasbor', icon: '▦' },
  { id: 'agents', label: 'Agent', icon: '👤' },
  { id: 'tasks', label: 'Tugas', icon: '✓' },
  { id: 'deploy', label: 'Deploy', icon: '⬆' },
  { id: 'rumah', label: 'Rumah Server', icon: '🏠' },
] as const;

/**
 * Floating Dock gabungan: ganti channel cepat + aksi cepat.
 * Tombol melayang bisa digeser, menempel tepi, posisi tersimpan,
 * bisa disembunyikan jadi tab tepi kecil.
 */
export default function FloatingDock() {
  const navigate = useNavigate();
  const location = useLocation();
  const adminToken = useStore((s) => s.adminToken);
  const channels = useStore((s) => s.channels);
  const setChannels = useStore((s) => s.setChannels);
  const activeChannelId = useStore((s) => s.activeChannelId);
  const requestDockAction = useStore((s) => s.requestDockAction);

  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(() => load(LS_HIDDEN) === '1');
  const [fracX, setFracX] = useState(() => clampFrac(load(LS_FRAC_X), 1));
  const [fracY, setFracY] = useState(() => clampFrac(load(LS_FRAC_Y), 0.45));
  const [page, setPage] = useState(1);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 390,
    h: typeof window !== 'undefined' ? window.innerHeight : 844,
  }));
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    fracX: number;
    fracY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    const onResize = () =>
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Panel dibuka: segarkan daftar channel dari backend aktif.
  useEffect(() => {
    if (!open || !adminToken) return;
    let cancelled = false;
    api
      .channels()
      .then((chs) => {
        if (!cancelled) {
          setChannels(chs);
          setLoadError(null);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setLoadError(e instanceof Error ? e.message : 'Gagal memuat channel');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, adminToken, setChannels]);

  // Pindah halaman menutup panel.
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  if (!adminToken) return null;

  const freeX = Math.max(0, viewport.w - DOCK_SIZE - MARGIN * 2);
  const freeY = Math.max(0, viewport.h - DOCK_SIZE - MARGIN * 2 - 72);
  const dockLeft = MARGIN + fracX * freeX;
  const dockTop = MARGIN + fracY * freeY;
  const onRight = fracX > 0.5;
  const channelPage = dockChannelPage(channels, page);

  function goChannel(id: string) {
    setOpen(false);
    navigate(`/channels?channel=${encodeURIComponent(id)}`);
  }

  function runAction(id: (typeof ACTIONS)[number]['id']) {
    setOpen(false);
    if (id === 'lempar' || id === 'lampiran') {
      requestDockAction(id);
      if (location.pathname !== '/channels') {
        const target = activeChannelId ?? channels[0]?.id;
        navigate(target ? `/channels?channel=${encodeURIComponent(target)}` : '/channels');
      }
      return;
    }
    if (id === 'dashboard') navigate('/');
    else if (id === 'agents') navigate('/agents');
    else if (id === 'tasks') navigate('/tasks');
    else if (id === 'deploy') navigate('/deploy');
    else if (id === 'rumah') {
      navigate('/settings');
      window.setTimeout(() => {
        document
          .getElementById('rumah-server')
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 120);
    }
  }

  if (hidden) {
    return (
      <button
        type="button"
        aria-label="Tampilkan Floating Dock"
        className="fixed z-50 flex h-14 w-5 items-center justify-center rounded-full border border-neon2/50 bg-[#101827]/95 text-sm font-bold text-neon3 shadow-neon"
        style={{
          left: onRight ? undefined : 4,
          right: onRight ? 4 : undefined,
          top: dockTop,
        }}
        onClick={() => {
          setHidden(false);
          persist(LS_HIDDEN, '0');
        }}
      >
        {onRight ? '‹' : '›'}
      </button>
    );
  }

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label="Tutup panel dock"
          className="fixed inset-0 z-40 cursor-default bg-black/35"
          onClick={() => setOpen(false)}
        />
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Floating Dock: channel dan aksi cepat"
          className="dock-panel glass fixed z-50 flex max-h-[72dvh] w-[min(300px,calc(100vw-24px))] flex-col gap-3 overflow-y-auto p-3"
          style={{
            left: onRight ? undefined : MARGIN,
            right: onRight ? MARGIN : undefined,
            top: Math.min(Math.max(MARGIN, dockTop - 80), Math.max(MARGIN, viewport.h - 480)),
          }}
        >
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 truncate font-extrabold text-fg">
              Dock Cepat
            </p>
            <button
              type="button"
              className="shrink-0 rounded-full px-2.5 py-1 text-xs font-medium text-muted hover:bg-white/5 hover:text-fg"
              onClick={() => {
                setOpen(false);
                setHidden(true);
                persist(LS_HIDDEN, '1');
              }}
            >
              Sembunyikan
            </button>
          </div>

          <div>
            <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-faint">
              Channel cepat
            </p>
            {loadError && channels.length === 0 ? (
              <p className="text-sm text-err">{loadError}</p>
            ) : channels.length === 0 ? (
              <p className="text-sm text-muted">
                Belum ada channel di rumah server ini.
              </p>
            ) : (
              <>
                <ul className="space-y-1">
                  {channelPage.items.map((c) => {
                    const active = c.id === activeChannelId;
                    return (
                      <li key={c.id}>
                        <button
                          type="button"
                          onClick={() => goChannel(c.id)}
                          className={`flex w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm font-semibold transition ${
                            active
                              ? 'bg-neon/25 text-neon3 shadow-neon'
                              : 'text-fg hover:bg-white/5'
                          }`}
                        >
                          <span className="shrink-0 text-neon3">#</span>
                          <span className="min-w-0 flex-1 truncate">
                            {c.name ?? c.slug ?? c.id}
                          </span>
                          {c.is_private && (
                            <span aria-label="channel privat" title="Privat">
                              🔒
                            </span>
                          )}
                          {active && <span aria-label="channel aktif">●</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {channelPage.pageCount > 1 && (
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      disabled={!channelPage.hasPrev}
                      onClick={() => setPage(channelPage.page - 1)}
                      className="rounded-full border border-neon2/30 px-3 py-1.5 text-xs font-semibold text-fg disabled:opacity-35"
                    >
                      ← Previous
                    </button>
                    <span className="text-xs text-muted">
                      {channelPage.page}/{channelPage.pageCount}
                    </span>
                    <button
                      type="button"
                      disabled={!channelPage.hasNext}
                      onClick={() => setPage(channelPage.page + 1)}
                      className="rounded-full border border-neon2/30 px-3 py-1.5 text-xs font-semibold text-fg disabled:opacity-35"
                    >
                      Next →
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          <div>
            <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-faint">
              Aksi cepat
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {ACTIONS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => runAction(a.id)}
                  className="flex min-w-0 items-center gap-2 rounded-xl bg-white/5 px-3 py-2.5 text-left text-sm font-semibold text-fg transition hover:bg-neon/20"
                >
                  <span aria-hidden>{a.icon}</span>
                  <span className="truncate">{a.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <button
        type="button"
        aria-label="Floating Dock: channel dan aksi cepat. Ketuk untuk membuka, geser untuk memindah."
        aria-expanded={open}
        className="fixed z-40 flex touch-none select-none flex-col items-center justify-center rounded-full border-2 border-white/35 bg-gradient-to-br from-neon to-neon2 font-extrabold text-[#1B0E02] shadow-neon"
        style={{ left: dockLeft, top: dockTop, width: DOCK_SIZE, height: DOCK_SIZE }}
        onPointerDown={(e) => {
          dragRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            fracX,
            fracY,
            moved: false,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          const dx = e.clientX - drag.startX;
          const dy = e.clientY - drag.startY;
          if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
          if (drag.moved) {
            setFracX(dragFrac(drag.fracX, dx, freeX));
            setFracY(dragFrac(drag.fracY, dy, freeY));
          }
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          dragRef.current = null;
          if (!drag || drag.pointerId !== e.pointerId) return;
          if (drag.moved) {
            const snapped = snapFracX(fracX);
            setFracX(snapped);
            persist(LS_FRAC_X, String(snapped));
            persist(LS_FRAC_Y, String(fracY));
          } else {
            setPage(1);
            setOpen((v) => !v);
          }
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
      >
        <span className="text-base leading-none" aria-hidden>
          ⚡
        </span>
        <span className="text-[9px] font-bold leading-tight">DOCK</span>
      </button>
    </>
  );
}
