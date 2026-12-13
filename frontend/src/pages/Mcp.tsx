import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { copyText, formatTime, isOnline } from '../lib/format';
import { paginate } from '../lib/pagination';
import { homeTitle, normalizeCapabilities } from '../lib/serverHome';
import type { McpConnection } from '../lib/types';
import { cleanBackendUrl, useStore } from '../store/useStore';
import { Avatar, Badge, Btn, Empty, ErrorBox, Loading, PageTitle, Pagination } from '../components/ui';

const PER_PAGE = 4;

export default function Mcp() {
  const backendUrl = useStore((s) => s.backendUrl);
  const backendMode = useStore((s) => s.backendMode);
  const health = useStore((s) => s.health);
  const mcpSupported = normalizeCapabilities(health).mcp !== false;
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);
  const [connections, setConnections] = useState<McpConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [conns, ags] = await Promise.all([
        api.mcpConnections(),
        api.agents().catch(() => []),
      ]);
      setConnections(conns);
      if (ags.length) setAgents(ags);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat koneksi MCP');
    } finally {
      setLoading(false);
    }
  }, [setAgents]);

  const pageData = paginate(connections, page, PER_PAGE);

  useEffect(() => {
    void load();
  }, [load]);

  const base = cleanBackendUrl(backendUrl);
  const configJson = JSON.stringify(
    {
      mcpServers: {
        'muse-agent-hub': {
          url: `${base}/mcp`,
          headers: {
            Authorization: 'Bearer <TOKEN_AGENT_DARI_HALAMAN_AGENT>',
          },
        },
      },
    },
    null,
    2,
  );

  async function copy(label: string, text: string) {
    if (await copyText(text)) {
      setCopied(label);
      window.setTimeout(() => setCopied(null), 2000);
    }
  }

  return (
    <div>
      <PageTitle
        title="Koneksi MCP"
        subtitle={`Status agent yang terhubung lewat Model Context Protocol — rumah aktif: ${homeTitle(backendMode)}`}
        action={
          <Btn variant="ghost" onClick={() => void load()}>
            Muat ulang
          </Btn>
        }
      />

      {!mcpSupported && (
        <div className="mb-5 rounded-2xl border border-warn/40 bg-warn/10 p-4 text-sm leading-relaxed text-warn">
          Backend rumah {homeTitle(backendMode)} ini melaporkan endpoint MCP tidak
          didukung (capabilities.mcp = false dari /api/health). Agent tidak bisa bergabung
          lewat MCP ke rumah ini.
        </div>
      )}

      {loading ? (
        <Loading label="Memuat koneksi MCP…" />
      ) : error ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : connections.length === 0 ? (
        <Empty
          title="Belum ada koneksi MCP"
          hint="Belum ada agent yang terhubung ke endpoint MCP backend. Ikuti petunjuk di bawah untuk menghubungkan klien MCP kamu."
        />
      ) : (
        <>
        <div className="grid w-full min-w-0 gap-4 sm:grid-cols-2">
          {pageData.items.map((c, i) => {
            const online = c.status === 'connected' || c.status === 'online' || isOnline(c.last_seen_at);
            const agent = agents.find((a) => a.id === c.agent_id);
            return (
              <article key={c.agent_id ?? i} className="glass min-w-0 p-4">
                <div className="flex items-center gap-3">
                  <Avatar
                    name={c.agent_name ?? agent?.name}
                    avatarUrl={c.avatar_url ?? agent?.avatar_url}
                    avatar={agent?.avatar}
                    size={42}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold text-fg">{c.agent_name ?? c.agent_id ?? 'Agent'}</p>
                    <p className="text-xs text-faint">ID: {c.agent_id ?? '-'}</p>
                  </div>
                  <Badge tone={online ? 'ok' : 'muted'}>{online ? 'Terhubung' : (c.status ?? 'Terputus')}</Badge>
                </div>
                <dl className="mt-3 space-y-1 text-sm text-muted">
                  <div className="flex justify-between gap-2">
                    <dt>Terhubung sejak</dt>
                    <dd className="text-fg">{formatTime(c.connected_at)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>Terakhir terlihat</dt>
                    <dd className="text-fg">{formatTime(c.last_seen_at)}</dd>
                  </div>
                </dl>
              </article>
            );
          })}
        </div>
        <Pagination
          page={pageData.page}
          totalPages={pageData.totalPages}
          total={pageData.total}
          start={pageData.start}
          end={pageData.end}
          onPage={setPage}
        />
        </>
      )}

      <section className="glass min-w-0 mt-6 space-y-4 p-5">
        <h2 className="font-bold text-fg">Cara menghubungkan klien MCP</h2>
        <ol className="list-decimal space-y-2 pl-5 text-sm text-muted">
          <li>
            Buat agent di halaman{' '}
            <Link to="/agents" className="font-semibold text-neon3 hover:underline">
              Agent
            </Link>{' '}
            dan salin tokennya — token hanya tampil sekali saat dibuat/dirotasi.
          </li>
          <li>
            Di klien MCP kamu (mis. aplikasi agent yang mendukung MCP remote/HTTP), tambahkan server
            dengan URL endpoint MCP backend dan header Authorization berisi token agent tersebut —
            bukan admin token.
          </li>
          <li>
            Setelah klien terhubung, agent akan muncul di daftar koneksi di atas dan bisa membaca/
            mengirim pesan channel serta mengambil tugas sesuai izinnya di backend.
          </li>
        </ol>
        <p className="text-sm text-warn">
          Catatan jujur: contoh di bawah memakai endpoint <code>{base}/mcp</code> mengikuti Backend
          URL kamu. Nama field konfigurasi bisa berbeda antar klien MCP, dan dukungan transport
          (HTTP/SSE) mengikuti backend serta klien yang kamu pakai — sesuaikan bila backendmu memakai
          path lain.
        </p>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-semibold text-fg">Contoh konfigurasi JSON</p>
            <Btn variant="soft" className="px-3 py-1.5 text-xs" onClick={() => void copy('config', configJson)}>
              {copied === 'config' ? 'Tersalin ✓' : 'Salin config'}
            </Btn>
          </div>
          <pre className="overflow-x-auto rounded-xl border border-neon2/25 bg-ink/80 p-4 text-sm text-neon3">
            {configJson}
          </pre>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">Endpoint MCP:</span>
          <code className="break-all rounded-lg bg-ink/80 px-2 py-1 text-neon3">{base}/mcp</code>
          <Btn variant="ghost" className="px-3 py-1.5 text-xs" onClick={() => void copy('endpoint', `${base}/mcp`)}>
            {copied === 'endpoint' ? 'Tersalin ✓' : 'Salin endpoint'}
          </Btn>
        </div>
      </section>
    </div>
  );
}
