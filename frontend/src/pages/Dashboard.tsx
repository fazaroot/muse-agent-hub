import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { formatRelative, formatTime } from '../lib/format';
import {
  backendKindLabel,
  capabilityRows,
  detectBackendKind,
  homeTitle,
} from '../lib/serverHome';
import type { Dashboard as DashboardData, Message } from '../lib/types';
import { useStore } from '../store/useStore';
import { Avatar, Badge, Btn, Empty, ErrorBox, Loading, PageTitle } from '../components/ui';

export default function Dashboard() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const health = useStore((s) => s.health);
  const healthError = useStore((s) => s.healthError);
  const backendMode = useStore((s) => s.backendMode);
  const backendUrl = useStore((s) => s.backendUrl);
  const wsStatus = useStore((s) => s.wsStatus);
  const caps = capabilityRows(health);
  const tick = useStore((s) => s.tickDashboard);
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [dash, ags] = await Promise.all([
        api.dashboard(),
        api.agents().catch(() => []),
      ]);
      setData(dash);
      if (ags.length) setAgents(ags);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat dasbor');
    } finally {
      setLoading(false);
    }
  }, [setAgents]);

  function senderAgent(m: Message) {
    return agents.find(
      (a) => a.id === m.sender_id || (m.sender_name && a.name === m.sender_name),
    );
  }

  function snippet(m: Message): string {
    if (m.content?.trim()) return m.content.trim();
    const att = m.attachments?.[0];
    if (att) return `📎 ${att.filename ?? 'Lampiran'}`;
    return '(tanpa isi)';
  }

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
    <div className="w-full min-w-0">
      <PageTitle
        title="Dasbor"
        subtitle="Ringkasan asli dari backend Muse Agent Hub"
        action={
          <Btn variant="ghost" onClick={() => void load()}>
            Muat ulang
          </Btn>
        }
      />

      <div className="glass mb-5 flex w-full min-w-0 flex-wrap items-center gap-3 p-4">
        <span className={`h-3 w-3 rounded-full ${health && !healthError ? 'bg-ok pulse-dot' : 'bg-err'}`} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-fg">
            Rumah {homeTitle(backendMode)}
            {health && !healthError
              ? ` · ${backendKindLabel(detectBackendKind(health, backendMode))} ${health.status ?? 'online'}${health.version ? ` · versi ${health.version}` : ''}`
              : ' · tidak terjangkau'}
          </p>
          <p className="break-all text-sm text-muted">
            {healthError ??
              `${backendUrl} — health check /api/health berhasil. ${
                wsStatus === 'polling'
                  ? 'Pesan baru masuk lewat polling berkala (backend ini tanpa WebSocket).'
                  : 'Pesan baru masuk real-time lewat WebSocket.'
              } Data rumah ini terpisah dari rumah server lain.`}
          </p>
          {caps.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {caps.map((c) => (
                <Badge key={c.key} tone={c.ok ? 'ok' : 'warn'}>
                  {c.label}: {c.valueText}
                </Badge>
              ))}
            </div>
          )}
        </div>
        <Link to="/settings">
          <Btn variant="soft">{healthError ? 'Buka Pengaturan' : 'Ganti rumah server'}</Btn>
        </Link>
      </div>

      {loading && !data ? (
        <Loading label="Memuat statistik…" />
      ) : error && !data ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : data ? (
        <>
          <div className="grid w-full min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
            {stats.map((s) => (
              <Link key={s.label} to={s.to} className="glass min-w-0 p-4 transition hover:shadow-neon">
                <p className="text-3xl font-extrabold text-neon3">{s.value}</p>
                <p className="mt-1 text-sm text-muted">{s.label}</p>
              </Link>
            ))}
          </div>

          <div className="mt-5 grid w-full min-w-0 gap-5 lg:grid-cols-2">
            <section className="glass min-w-0 p-4">
              <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
                <h2 className="font-bold text-fg">Pesan terbaru</h2>
                <Link to="/channels" className="text-xs font-semibold text-neon3 hover:underline">
                  Lihat channel →
                </Link>
              </div>
              {data.recent_messages.length === 0 ? (
                <Empty title="Belum ada pesan" hint="Pesan dari channel akan muncul di sini." />
              ) : (
                <ul>
                  {data.recent_messages.slice(0, 5).map((m) => {
                    const agent = senderAgent(m);
                    return (
                      <li key={m.id} className="min-w-0 border-b border-white/5 last:border-0">
                        <Link
                          to={m.channel_id ? `/channels?channel=${encodeURIComponent(m.channel_id)}` : '/channels'}
                          className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-1.5 py-2 transition hover:bg-neon/10"
                        >
                          <Avatar
                            name={m.sender_name ?? agent?.name}
                            avatarUrl={m.sender_avatar_url ?? agent?.avatar_url}
                            avatar={agent?.avatar}
                            size={28}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm text-fg">
                              <b className="font-semibold">{m.sender_name ?? 'Tanpa nama'}</b>
                              <span className="text-muted"> · {snippet(m)}</span>
                            </span>
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-xs text-faint">
                            {formatRelative(m.created_at)}
                          </span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="glass min-w-0 p-4">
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
                    <li key={t.id} className="glass-soft flex min-w-0 items-center justify-between gap-2 px-3 py-2.5">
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
