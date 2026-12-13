import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { formatTime } from '../lib/format';
import type { Dashboard as DashboardData } from '../lib/types';
import { useStore } from '../store/useStore';
import { Badge, Btn, Empty, ErrorBox, Loading, PageTitle } from '../components/ui';

export default function Dashboard() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const health = useStore((s) => s.health);
  const healthError = useStore((s) => s.healthError);
  const tick = useStore((s) => s.tickDashboard);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api.dashboard());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat dasbor');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, tick]);

  const stats = data
    ? [
        { label: 'Total agent', value: data.agents_total, to: '/agents' },
        { label: 'Agent online', value: data.agents_online, to: '/agents' },
        { label: 'Channel', value: data.channels_total, to: '/channels' },
        { label: 'Pesan', value: data.messages_total, to: '/channels' },
        { label: 'Total tugas', value: data.tasks_total, to: '/tasks' },
        { label: 'Tugas terbuka', value: data.tasks_open, to: '/tasks' },
      ]
    : [];

  return (
    <div>
      <PageTitle
        title="Dasbor"
        subtitle="Ringkasan asli dari backend Muse Agent Hub"
        action={
          <Btn variant="ghost" onClick={() => void load()}>
            Muat ulang
          </Btn>
        }
      />

      <div className="glass mb-5 flex flex-wrap items-center gap-3 p-4">
        <span className={`h-3 w-3 rounded-full ${health && !healthError ? 'bg-ok pulse-dot' : 'bg-err'}`} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-fg">
            {health && !healthError
              ? `Server ${health.status ?? 'online'}${health.version ? ` · versi ${health.version}` : ''}`
              : 'Server tidak terjangkau'}
          </p>
          <p className="truncate text-sm text-muted">
            {healthError ?? 'Health check /api/health berhasil. Pesan baru masuk real-time lewat WebSocket.'}
          </p>
        </div>
        {healthError && (
          <Link to="/settings">
            <Btn variant="soft">Buka Pengaturan</Btn>
          </Link>
        )}
      </div>

      {loading && !data ? (
        <Loading label="Memuat statistik…" />
      ) : error && !data ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : data ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
            {stats.map((s) => (
              <Link key={s.label} to={s.to} className="glass p-4 transition hover:shadow-neon">
                <p className="text-3xl font-extrabold text-neon3">{s.value}</p>
                <p className="mt-1 text-sm text-muted">{s.label}</p>
              </Link>
            ))}
          </div>

          <div className="mt-5 grid gap-5 lg:grid-cols-2">
            <section className="glass p-4">
              <h2 className="mb-3 font-bold text-fg">Pesan terbaru</h2>
              {data.recent_messages.length === 0 ? (
                <Empty title="Belum ada pesan" hint="Pesan dari channel akan muncul di sini." />
              ) : (
                <ul className="space-y-2">
                  {data.recent_messages.slice(0, 8).map((m) => (
                    <li key={m.id} className="glass-soft px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-sm font-semibold text-fg">{m.sender_name ?? 'Tanpa nama'}</p>
                        <span className="shrink-0 text-xs text-faint">{formatTime(m.created_at)}</span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 break-words text-sm text-muted">{m.content}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="glass p-4">
              <h2 className="mb-3 font-bold text-fg">Tugas terbaru</h2>
              {data.recent_tasks.length === 0 ? (
                <Empty
                  title="Belum ada tugas"
                  hint="Buat tugas dan tugaskan ke agent dari halaman Tugas."
                  action={
                    <Link to="/tasks">
                      <Btn variant="soft">Buat tugas</Btn>
                    </Link>
                  }
                />
              ) : (
                <ul className="space-y-2">
                  {data.recent_tasks.slice(0, 8).map((t) => (
                    <li key={t.id} className="glass-soft flex items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-fg">{t.title ?? '(tanpa judul)'}</p>
                        <p className="text-xs text-faint">{formatTime(t.created_at)}</p>
                      </div>
                      <Badge tone={t.status === 'completed' ? 'ok' : 'neon'}>
                        {t.status ?? 'pending'}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
