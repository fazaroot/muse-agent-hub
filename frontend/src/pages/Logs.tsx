import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { LogEntry } from '../lib/types';
import { Badge, Btn, Empty, ErrorBox, Loading, PageTitle } from '../components/ui';

export default function Logs() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setError(null);
    try {
      setLogs(await api.logs());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat log');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((l) =>
      [l.actor, l.action, l.detail].some((v) => (v ?? '').toLowerCase().includes(q)),
    );
  }, [logs, query]);

  return (
    <div>
      <PageTitle
        title="Log Aktivitas"
        subtitle="Catatan aksi dari backend"
        action={
          <Btn variant="ghost" onClick={() => void load()}>
            Muat ulang
          </Btn>
        }
      />

      <input
        className="input mb-4"
        placeholder="Saring log berdasarkan aktor, aksi, atau detail…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {loading && logs.length === 0 ? (
        <Loading label="Memuat log…" />
      ) : error && logs.length === 0 ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : visible.length === 0 ? (
        <Empty
          title={logs.length === 0 ? 'Belum ada log' : 'Tidak ada log yang cocok'}
          hint={logs.length === 0 ? 'Aktivitas agent dan admin akan tercatat di sini.' : `Tidak ada hasil untuk "${query}".`}
        />
      ) : (
        <ul className="space-y-2">
          {visible.map((l) => (
            <li key={l.id} className="glass flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-3">
              <Badge tone="neon">{l.action ?? 'event'}</Badge>
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm text-fg">{l.detail ?? '-'}</p>
                <p className="text-xs text-faint">
                  {l.actor ? `oleh ${l.actor} · ` : ''}
                  {formatDateTime(l.created_at)}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {logs.length > 0 && (
        <p className="mt-4 text-sm text-muted">
          Menampilkan {visible.length} dari {logs.length} log.
        </p>
      )}
    </div>
  );
}
