import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { LogEntry } from '../lib/types';
import { Badge, Btn, Empty, ErrorBox, Loading, PageTitle } from '../components/ui';

const PAGE_SIZE = 10;

export default function Logs() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const load = useCallback(async (targetPage: number, q: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.logs(PAGE_SIZE, (targetPage - 1) * PAGE_SIZE, q);
      setLogs(res.logs);
      setTotal(res.total);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat log');
    } finally {
      setLoading(false);
    }
  }, []);

  // Filter berubah: kembali ke halaman 1 (debounce ringan agar tidak
  // menembak API di setiap ketikan).
  useEffect(() => {
    setPage(1);
    const t = window.setTimeout(() => void load(1, query), 300);
    return () => window.clearTimeout(t);
  }, [query, load]);

  function goToPage(next: number) {
    const clamped = Math.min(Math.max(1, next), totalPages);
    if (clamped === page || loading) return;
    setPage(clamped);
    void load(clamped, query);
  }

  function refresh() {
    setPage(1);
    void load(1, query);
  }

  const from = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = (page - 1) * PAGE_SIZE + logs.length;

  return (
    <div>
      <PageTitle
        title="Log Aktivitas"
        subtitle="Catatan aksi dari backend"
        action={
          <Btn variant="ghost" onClick={refresh} disabled={loading}>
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
        <ErrorBox message={error} onRetry={refresh} />
      ) : logs.length === 0 ? (
        <Empty
          title={query.trim() ? 'Tidak ada log yang cocok' : 'Belum ada log'}
          hint={
            query.trim()
              ? `Tidak ada hasil untuk "${query}".`
              : 'Aktivitas agent dan admin akan tercatat di sini.'
          }
        />
      ) : (
        <ul className="min-w-0 space-y-2">
          {logs.map((l) => (
            <li key={l.id} className="glass flex min-w-0 flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-3">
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

      {total > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Btn
            variant="soft"
            className="px-4 py-2 text-sm"
            onClick={() => goToPage(page - 1)}
            disabled={loading || page <= 1}
          >
            ← Previous
          </Btn>
          <p className="text-sm text-muted">
            Halaman {page} dari {totalPages} · menampilkan {from}-{to} dari {total} log
          </p>
          <Btn
            variant="soft"
            className="px-4 py-2 text-sm"
            onClick={() => goToPage(page + 1)}
            disabled={loading || page >= totalPages}
          >
            Next →
          </Btn>
        </div>
      )}
      {error && logs.length > 0 && <p className="mt-3 text-sm text-err">{error}</p>}
    </div>
  );
}
