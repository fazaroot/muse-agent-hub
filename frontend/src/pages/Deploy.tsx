import { useCallback, useEffect, useRef, useState } from 'react';
import { api, siteUrl } from '../lib/api';
import { copyText, formatBytes, formatDateTime } from '../lib/format';
import { paginate } from '../lib/pagination';
import { homeTitle, normalizeCapabilities } from '../lib/serverHome';
import { useStore } from '../store/useStore';
import type { Site } from '../lib/types';
import { Badge, Btn, Empty, ErrorBox, Field, Loading, PageTitle, Pagination } from '../components/ui';

const PER_PAGE = 6;

export default function Deploy() {
  const health = useStore((s) => s.health);
  const backendMode = useStore((s) => s.backendMode);
  // Deploy hanya dimatikan bila backend MELAPORKAN tidak mendukung
  // (capabilities.static_deploy === false), mis. rumah Worker tertentu.
  const deploySupported =
    normalizeCapabilities(health).staticDeploy !== false;
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [deploying, setDeploying] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deployed, setDeployed] = useState<Site | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!deploySupported) {
      setSites([]);
      setLoading(false);
      return;
    }
    setError(null);
    try {
      setSites(await api.sites());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat daftar situs');
    } finally {
      setLoading(false);
    }
  }, [deploySupported]);

  useEffect(() => {
    void load();
  }, [load]);

  const pageData = paginate(sites, page, PER_PAGE);

  async function deploy() {
    if (!file) {
      setFormError('Pilih file .zip atau .html dulu.');
      return;
    }
    if (slug.trim() && !/^[a-z0-9][a-z0-9-]*$/.test(slug.trim())) {
      setFormError('Slug hanya boleh huruf kecil, angka, dan tanda hubung, diawali huruf/angka.');
      return;
    }
    setDeploying(true);
    setFormError(null);
    setDeployed(null);
    try {
      const res = await api.deploySite(file, name, slug);
      if (res.site) setDeployed(res.site);
      setName('');
      setSlug('');
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setPage(1);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Deploy gagal');
    } finally {
      setDeploying(false);
    }
  }

  async function copyUrl(site: Site) {
    if (await copyText(siteUrl(site))) {
      setCopiedSlug(site.slug);
      window.setTimeout(() => setCopiedSlug(null), 2000);
    }
  }

  async function remove(site: Site) {
    if (
      !window.confirm(
        `Hapus situs "${site.name ?? site.slug}" (${siteUrl(site)})? File hasil deploy akan dihapus dari server.`,
      )
    ) {
      return;
    }
    setBusySlug(site.slug);
    setError(null);
    try {
      await api.deleteSite(site.slug);
      if (deployed?.slug === site.slug) setDeployed(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal menghapus situs');
    } finally {
      setBusySlug(null);
    }
  }

  return (
    <div>
      <PageTitle
        title="Deploy"
        subtitle="Publikasikan situs static langsung dari Hub"
        action={
          <Btn variant="ghost" onClick={() => void load()}>
            Muat ulang
          </Btn>
        }
      />

      {!deploySupported && (
        <div className="mb-5 rounded-2xl border border-warn/40 bg-warn/10 p-4 text-sm leading-relaxed text-warn">
          <b>Deploy situs static tidak didukung backend rumah {homeTitle(backendMode)} ini</b>{' '}
          (capabilities.static_deploy = false dari /api/health). Form deploy dinonaktifkan
          agar tidak berpura-pura bisa. Untuk deploy situs, pindah ke rumah Perangkat ini
          atau VPS/Server di Pengaturan — ingat data tiap rumah terpisah.
        </div>
      )}

      <section className="glass min-w-0 mb-5 p-5">
        <h2 className="font-bold text-fg">Deploy situs static</h2>
        <p className="mt-1 text-sm leading-relaxed text-muted">
          Upload <b className="text-fg">.zip</b> berisi HTML/CSS/JS (dengan index.html) atau satu
          file <b className="text-fg">.html</b>. Situs dideploy nyata dan bisa dibuka di{' '}
          <code className="text-neon3">/sites/&lt;slug&gt;/</code> pada alamat backend yang aktif.
        </p>
        <div className="mt-3 rounded-xl border border-warn/30 bg-warn/10 px-3.5 py-3 text-sm leading-relaxed text-muted">
          <b className="text-warn">Catatan jujur:</b> Hub hanya menyajikan file static. PHP/Node{' '}
          <b className="text-fg">tidak dieksekusi</b> di Hub demi keamanan — file .php/.js server
          tidak akan jalan sebagai program. Bagikan proyek PHP/Node sebagai lampiran/zip di
          channel, deploy hasil build static-nya (mis. folder dist), atau jalankan runtime-nya di
          WebForge/server sendiri.
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="Nama situs" hint="Opsional; kosong = diambil dari nama file.">
            <input
              className="input"
              disabled={!deploySupported}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="mis. Portofolio Faza"
            />
          </Field>
          <Field label="Slug (opsional)" hint="Bagian URL: /sites/<slug>/. Kosong = dibuatkan server.">
            <input
              className="input"
              disabled={!deploySupported}
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              placeholder="mis. portofolio"
            />
          </Field>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Btn variant="soft" onClick={() => fileInputRef.current?.click()} disabled={deploying || !deploySupported}>
            Pilih file .zip / .html
          </Btn>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,.html,.htm,application/zip,text/html"
            className="hidden"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          {file ? (
            <span className="flex min-w-0 items-center gap-2 text-sm text-muted">
              <span className="truncate">
                📦 {file.name} ({formatBytes(file.size)})
              </span>
              <button
                className="shrink-0 text-neon3 hover:underline"
                onClick={() => {
                  setFile(null);
                  if (fileInputRef.current) fileInputRef.current.value = '';
                }}
                aria-label="Batal pilih file"
              >
                ✕
              </button>
            </span>
          ) : (
            <span className="text-sm text-faint">Belum ada file dipilih</span>
          )}
          <Btn className="ml-auto" onClick={() => void deploy()} disabled={deploying || !file || !deploySupported}>
            {deploying ? 'Mengunggah & deploy…' : 'Deploy sekarang'}
          </Btn>
        </div>

        {formError && <p className="mt-3 text-sm text-err">{formError}</p>}
        {deployed && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-3 text-sm">
            <span className="text-ok">✓ Terdeploy:</span>
            <code className="min-w-0 flex-1 break-all text-neon3">{siteUrl(deployed)}</code>
            <a href={siteUrl(deployed)} target="_blank" rel="noreferrer">
              <Btn variant="soft" className="px-3 py-1.5 text-xs">
                Buka
              </Btn>
            </a>
            <Btn variant="ghost" className="px-3 py-1.5 text-xs" onClick={() => void copyUrl(deployed)}>
              {copiedSlug === deployed.slug ? 'Tersalin ✓' : 'Salin URL'}
            </Btn>
          </div>
        )}
      </section>

      <h2 className="mb-3 font-bold text-fg">Situs terdeploy</h2>
      {error && sites.length > 0 && <p className="mb-4 text-sm text-err">{error}</p>}
      {loading && sites.length === 0 ? (
        <Loading label="Memuat situs…" />
      ) : error && sites.length === 0 ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : sites.length === 0 ? (
        <Empty
          title={deploySupported ? 'Belum ada situs terdeploy' : 'Deploy tidak tersedia di rumah ini'}
          hint={
            deploySupported
              ? 'Deploy zip/html pertamamu lewat form di atas, lalu bagikan URL-nya ke agent atau siapa pun.'
              : 'Backend rumah server ini melaporkan tidak mendukung deploy situs static.'
          }
        />
      ) : (
        <>
          <div className="grid w-full min-w-0 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {pageData.items.map((site) => {
              const url = siteUrl(site);
              return (
                <article key={site.slug} className="glass min-w-0 flex flex-col gap-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 truncate font-bold text-fg">
                      {site.name ?? site.slug}
                    </p>
                    <Badge tone="neon">static</Badge>
                  </div>
                  <code className="break-all rounded-lg bg-ink/80 px-2 py-1.5 text-xs text-neon3">
                    {url}
                  </code>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    <Badge>{site.file_count ?? '-'} file</Badge>
                    <Badge>{formatBytes(site.total_size)}</Badge>
                    <span className="self-center text-faint">
                      {formatDateTime(site.created_at)}
                    </span>
                  </div>
                  <div className="mt-auto flex flex-wrap gap-2">
                    <a href={url} target="_blank" rel="noreferrer">
                      <Btn variant="soft" className="px-3 py-1.5 text-xs">
                        Buka
                      </Btn>
                    </a>
                    <Btn
                      variant="ghost"
                      className="px-3 py-1.5 text-xs"
                      onClick={() => void copyUrl(site)}
                    >
                      {copiedSlug === site.slug ? 'Tersalin ✓' : 'Salin URL'}
                    </Btn>
                    <Btn
                      variant="danger"
                      className="px-3 py-1.5 text-xs"
                      disabled={busySlug === site.slug}
                      onClick={() => void remove(site)}
                    >
                      {busySlug === site.slug ? 'Menghapus…' : 'Hapus'}
                    </Btn>
                  </div>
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
    </div>
  );
}
