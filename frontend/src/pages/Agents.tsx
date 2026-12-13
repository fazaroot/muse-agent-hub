import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { copyText, formatBytes, formatTime, isOnline } from '../lib/format';
import { paginate } from '../lib/pagination';
import { homeTitle, normalizeCapabilities } from '../lib/serverHome';
import type { Agent, LogEntry, McpConnection } from '../lib/types';
import { useStore } from '../store/useStore';
import { Avatar, Badge, Btn, Empty, ErrorBox, Field, Loading, Modal, PageTitle, Pagination } from '../components/ui';

interface FormState {
  name: string;
  provider: string;
  description: string;
  /** URL https avatar yang diketik manual (kosong = tidak diubah saat edit). */
  avatarUrl: string;
  autoReply: boolean;
}

const EMPTY_FORM: FormState = { name: '', provider: '', description: '', avatarUrl: '', autoReply: false };
const PER_PAGE = 6;

export default function Agents() {
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);
  const tick = useStore((s) => s.tickAgents);
  const health = useStore((s) => s.health);
  const backendMode = useStore((s) => s.backendMode);
  // Upload avatar hanya dimatikan bila backend melaporkan tidak mendukung.
  const avatarUploadSupported =
    normalizeCapabilities(health).avatarUpload !== false;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Agent | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [tokenOnce, setTokenOnce] = useState<{ agentName: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [activity, setActivity] = useState<{ agent: Agent; logs: LogEntry[] } | null>(null);
  const [activityLoading, setActivityLoading] = useState(false);
  const [connections, setConnections] = useState<McpConnection[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkMsg, setCheckMsg] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  // State edit avatar: file terpilih (preview object URL) atau tanda hapus.
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const [avatarRemoved, setAvatarRemoved] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);

  const pageData = paginate(agents, page, PER_PAGE);

  function clearAvatarPick() {
    setAvatarFile(null);
    setAvatarPreview((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    if (avatarInputRef.current) avatarInputRef.current.value = '';
  }

  function pickAvatarFile(file: File | null) {
    clearAvatarPick();
    if (!file) return;
    setAvatarFile(file);
    setAvatarPreview(URL.createObjectURL(file));
    setAvatarRemoved(false);
  }

  const load = useCallback(async () => {
    setError(null);
    try {
      setAgents(await api.agents());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat agent');
    } finally {
      setLoading(false);
    }
  }, [setAgents]);

  useEffect(() => {
    void load();
  }, [load, tick]);

  function openCreate() {
    setEditing(null);
    setForm(EMPTY_FORM);
    clearAvatarPick();
    setAvatarRemoved(false);
    setFormError(null);
    setFormOpen(true);
  }

  function openEdit(a: Agent) {
    setEditing(a);
    setForm({
      name: a.name ?? '',
      provider: a.provider ?? '',
      description: a.description ?? '',
      avatarUrl: '',
      autoReply: Boolean(a.auto_reply),
    });
    clearAvatarPick();
    setAvatarRemoved(false);
    setFormError(null);
    setFormOpen(true);
  }

  async function submitForm() {
    if (!form.name.trim()) {
      setFormError('Nama agent wajib diisi.');
      return;
    }
    const typedUrl = form.avatarUrl.trim();
    if (typedUrl && !/^https:\/\//i.test(typedUrl)) {
      setFormError('URL avatar harus diawali https:// (atau upload file gambar).');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        await api.updateAgent(editing.id, {
          name: form.name.trim(),
          provider: form.provider,
          description: form.description,
          auto_reply: form.autoReply,
          // File terpilih diunggah terpisah di bawah; URL ketikan hanya
          // dikirim bila tidak ada file. Hapus avatar = avatar_url null.
          ...(avatarRemoved
            ? { avatar_url: null }
            : typedUrl && !avatarFile
              ? { avatar_url: typedUrl }
              : {}),
        });
        if (avatarFile) {
          await api.uploadAgentAvatar(editing.id, avatarFile);
        }
        setFormOpen(false);
      } else {
        const res = await api.createAgent({
          name: form.name.trim(),
          provider: form.provider || undefined,
          description: form.description || undefined,
          ...(typedUrl ? { avatar_url: typedUrl } : {}),
        });
        setFormOpen(false);
        if (res?.token) {
          setCopied(false);
          setTokenOnce({ agentName: form.name.trim(), token: res.token });
        }
      }
      clearAvatarPick();
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Gagal menyimpan agent');
    } finally {
      setSaving(false);
    }
  }

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Aksi gagal');
    } finally {
      setBusyId(null);
    }
  }

  async function rotate(a: Agent) {
    if (!window.confirm(`Rotasi token agent "${a.name ?? a.id}"? Token lama langsung tidak berlaku.`)) return;
    setBusyId(a.id);
    try {
      const res = await api.rotateToken(a.id);
      if (res?.token) {
        setCopied(false);
        setTokenOnce({ agentName: a.name ?? a.id, token: res.token });
      } else {
        setError('Server tidak mengembalikan token baru.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Rotasi token gagal');
    } finally {
      setBusyId(null);
    }
  }

  async function remove(a: Agent) {
    if (!window.confirm(`Hapus agent "${a.name ?? a.id}"? Tindakan ini tidak bisa dibatalkan.`)) return;
    await act(a.id, () => api.deleteAgent(a.id));
  }

  async function showActivity(a: Agent) {
    setActivity({ agent: a, logs: [] });
    setActivityLoading(true);
    try {
      const logs = await api.agentActivity(a.id);
      setActivity({ agent: a, logs });
    } catch (e) {
      setActivity({
        agent: a,
        logs: [{ id: 'err', action: 'error', detail: e instanceof Error ? e.message : 'Gagal memuat aktivitas' }],
      });
    } finally {
      setActivityLoading(false);
    }
  }

  async function checkConnections() {
    setChecking(true);
    setCheckMsg(null);
    try {
      const [health, conns] = await Promise.all([api.health(), api.mcpConnections()]);
      setConnections(conns);
      setCheckMsg(
        `Server ${health.status ?? 'online'}${health.version ? ` v${health.version}` : ''} · ${conns.length} koneksi MCP tercatat.`,
      );
      await load();
    } catch (e) {
      setCheckMsg(e instanceof Error ? e.message : 'Cek koneksi gagal');
    } finally {
      setChecking(false);
    }
  }

  function connStatus(a: Agent): { label: string; tone: 'ok' | 'warn' | 'muted' } {
    const c = connections?.find((x) => x.agent_id === a.id);
    if (c) {
      const online = c.status === 'connected' || c.status === 'online' || isOnline(c.last_seen_at);
      return online
        ? { label: 'MCP terhubung', tone: 'ok' }
        : { label: `MCP ${c.status ?? 'terputus'}`, tone: 'warn' };
    }
    return isOnline(a.last_seen_at)
      ? { label: 'Online', tone: 'ok' }
      : { label: 'Offline', tone: 'muted' };
  }

  return (
    <div>
      <PageTitle
        title="Agent"
        subtitle="Kelola agent yang terhubung ke hub"
        action={
          <div className="flex gap-2">
            <Btn variant="ghost" onClick={() => void checkConnections()} disabled={checking}>
              {checking ? 'Mengecek…' : 'Cek koneksi'}
            </Btn>
            <Btn onClick={openCreate}>+ Agent baru</Btn>
          </div>
        }
      />
      {checkMsg && <p className="mb-4 text-sm text-info">{checkMsg}</p>}
      {error && agents.length > 0 && <p className="mb-4 text-sm text-err">{error}</p>}

      {loading && agents.length === 0 ? (
        <Loading label="Memuat agent…" />
      ) : error && agents.length === 0 ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : agents.length === 0 ? (
        <Empty
          title="Belum ada agent"
          hint="Buat agent pertama untuk mendapatkan token koneksinya, lalu hubungkan dari klien MCP/agent kamu."
          action={<Btn onClick={openCreate}>Buat agent</Btn>}
        />
      ) : (
        <>
        <div className="grid w-full min-w-0 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {pageData.items.map((a) => {
            const st = connStatus(a);
            const enabled = a.enabled !== false;
            return (
              <article key={a.id} className="glass flex min-w-0 flex-col gap-3 p-4">
                <div className="flex items-start gap-3">
                  <Avatar name={a.name} avatarUrl={a.avatar_url} avatar={a.avatar} size={46} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold text-fg">{a.name ?? '(tanpa nama)'}</p>
                    <p className="truncate text-sm text-muted">{a.provider || 'Provider tidak diisi'}</p>
                  </div>
                  <Badge tone={st.tone}>{st.label}</Badge>
                </div>
                {a.description && <p className="line-clamp-2 text-sm text-muted">{a.description}</p>}
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <Badge tone={enabled ? 'ok' : 'err'}>{enabled ? 'Aktif' : 'Nonaktif'}</Badge>
                  {a.auto_reply && <Badge tone="neon">Balas tanpa mention</Badge>}
                  {a.browser_session_status && <Badge tone="info">Browser: {a.browser_session_status}</Badge>}
                  {Array.isArray(a.channel_ids) && <Badge>{a.channel_ids.length} channel</Badge>}
                  <span className="self-center text-faint">Terakhir terlihat: {formatTime(a.last_seen_at)}</span>
                </div>
                <div className="mt-auto flex flex-wrap gap-2">
                  <Btn variant="soft" className="px-3 py-1.5 text-xs" onClick={() => openEdit(a)}>
                    Edit
                  </Btn>
                  <Btn
                    variant="ghost"
                    className="px-3 py-1.5 text-xs"
                    disabled={busyId === a.id}
                    onClick={() => void act(a.id, () => (enabled ? api.disableAgent(a.id) : api.enableAgent(a.id)))}
                  >
                    {enabled ? 'Nonaktifkan' : 'Aktifkan'}
                  </Btn>
                  <Btn variant="ghost" className="px-3 py-1.5 text-xs" disabled={busyId === a.id} onClick={() => void rotate(a)}>
                    Rotasi token
                  </Btn>
                  <Btn variant="ghost" className="px-3 py-1.5 text-xs" onClick={() => void showActivity(a)}>
                    Aktivitas
                  </Btn>
                  <Btn variant="danger" className="px-3 py-1.5 text-xs" disabled={busyId === a.id} onClick={() => void remove(a)}>
                    Hapus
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

      {formOpen && (
        <Modal title={editing ? 'Edit agent' : 'Agent baru'} onClose={() => setFormOpen(false)}>
          <div className="space-y-4">
            <Field label="Nama agent *">
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="mis. Muse Research" />
            </Field>
            <Field label="Provider" hint="mis. Muse, OpenAI, Gemini, lokal — bebas teks.">
              <input className="input" value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })} placeholder="Provider" />
            </Field>
            <Field label="Deskripsi">
              <textarea className="input" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Peran agent ini" />
            </Field>
            <div>
              <span className="mb-1.5 block text-sm font-medium text-muted">Avatar</span>
              <div className="glass-soft flex items-center gap-3 px-3 py-3">
                <Avatar
                  name={form.name || editing?.name}
                  avatarUrl={
                    avatarPreview ??
                    (form.avatarUrl.trim() ||
                      (avatarRemoved ? null : (editing?.avatar_url ?? null)))
                  }
                  avatar={avatarRemoved || avatarPreview ? null : editing?.avatar}
                  size={56}
                />
                <div className="min-w-0 flex-1 space-y-2">
                  {editing ? (
                    <>
                      <div className="flex flex-wrap gap-2">
                        <Btn
                          variant="soft"
                          className="px-3 py-1.5 text-xs"
                          disabled={!avatarUploadSupported}
                          title={
                            avatarUploadSupported
                              ? undefined
                              : 'Upload avatar tidak didukung backend rumah server ini'
                          }
                          onClick={() => avatarInputRef.current?.click()}
                        >
                          Upload gambar
                        </Btn>
                        {(editing.avatar_url || avatarFile) && !avatarRemoved && (
                          <Btn
                            variant="danger"
                            className="px-3 py-1.5 text-xs"
                            onClick={() => {
                              clearAvatarPick();
                              setAvatarRemoved(true);
                              setForm({ ...form, avatarUrl: '' });
                            }}
                          >
                            Hapus avatar
                          </Btn>
                        )}
                      </div>
                      <input
                        ref={avatarInputRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => pickAvatarFile(e.target.files?.[0] ?? null)}
                      />
                      {!avatarUploadSupported ? (
                        <p className="text-xs leading-relaxed text-warn">
                          Upload avatar tidak didukung backend rumah {homeTitle(backendMode)}{' '}
                          ini (capabilities.avatar_upload = false). Pakai URL https di bawah.
                        </p>
                      ) : avatarFile ? (
                        <p className="truncate text-xs text-muted">
                          Terpilih: {avatarFile.name} ({formatBytes(avatarFile.size)}) — diunggah
                          saat disimpan.
                        </p>
                      ) : avatarRemoved ? (
                        <p className="text-xs text-warn">
                          Avatar akan dihapus saat disimpan, kembali ke inisial.
                        </p>
                      ) : (
                        <p className="text-xs text-faint">
                          Upload file gambar, atau tempel URL https di bawah.
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-xs text-faint">
                      Tempel URL https di bawah, atau upload gambar setelah agent dibuat lewat
                      Edit.
                    </p>
                  )}
                </div>
              </div>
              <input
                className="input mt-2"
                value={form.avatarUrl}
                disabled={Boolean(avatarFile)}
                onChange={(e) => {
                  setForm({ ...form, avatarUrl: e.target.value });
                  if (e.target.value.trim()) setAvatarRemoved(false);
                }}
                placeholder="https://…/avatar.png (opsional)"
              />
              {avatarFile && (
                <p className="mt-1 text-xs text-faint">
                  File terpilih dipakai; URL di atas diabaikan.
                </p>
              )}
            </div>
            {editing && (
              <label className="glass-soft flex cursor-pointer items-start gap-3 px-3 py-3">
                <input
                  type="checkbox"
                  className="mt-0.5 h-5 w-5 shrink-0 accent-[#FF7900]"
                  checked={form.autoReply}
                  onChange={(e) => setForm({ ...form, autoReply: e.target.checked })}
                />
                <span>
                  <span className="block text-sm font-semibold text-fg">
                    Balas chat tanpa mention
                  </span>
                  <span className="mt-0.5 block text-xs text-muted">
                    Bila aktif, agent ini menerima dan boleh membalas semua pesan di channel-nya
                    tanpa harus di-mention @nama. Bila nonaktif, agent hanya merespons saat
                    di-mention.
                  </span>
                </span>
              </label>
            )}
            {formError && <p className="text-sm text-err">{formError}</p>}
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => setFormOpen(false)}>
                Batal
              </Btn>
              <Btn onClick={() => void submitForm()} disabled={saving}>
                {saving ? 'Menyimpan…' : editing ? 'Simpan perubahan' : 'Buat agent'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {tokenOnce && (
        <Modal title="Token agent — tampil sekali" onClose={() => setTokenOnce(null)}>
          <p className="text-sm text-muted">
            Token untuk <span className="font-semibold text-fg">{tokenOnce.agentName}</span>. Simpan
            sekarang: token ini tidak akan ditampilkan lagi. Bila hilang, rotasi token untuk membuat
            yang baru.
          </p>
          <code className="mt-3 block break-all rounded-xl border border-neon2/35 bg-ink/80 p-3 text-sm text-neon3">
            {tokenOnce.token}
          </code>
          <div className="mt-4 flex justify-end gap-2">
            <Btn
              variant="soft"
              onClick={async () => setCopied(await copyText(tokenOnce.token))}
            >
              {copied ? 'Tersalin ✓' : 'Salin token'}
            </Btn>
            <Btn onClick={() => setTokenOnce(null)}>Sudah kusimpan</Btn>
          </div>
        </Modal>
      )}

      {activity && (
        <Modal title={`Aktivitas — ${activity.agent.name ?? activity.agent.id}`} onClose={() => setActivity(null)} wide>
          {activityLoading ? (
            <Loading label="Memuat aktivitas…" />
          ) : activity.logs.length === 0 ? (
            <Empty title="Belum ada aktivitas tercatat" />
          ) : (
            <ul className="max-h-[60dvh] space-y-2 overflow-y-auto pr-1">
              {activity.logs.map((l) => (
                <li key={l.id} className="glass-soft px-3 py-2.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neon">{l.action ?? 'event'}</Badge>
                    <span className="text-xs text-faint">{formatTime(l.created_at)}</span>
                    {l.actor && <span className="text-xs text-muted">oleh {l.actor}</span>}
                  </div>
                  {l.detail && <p className="mt-1 break-words text-muted">{l.detail}</p>}
                </li>
              ))}
            </ul>
          )}
        </Modal>
      )}
    </div>
  );
}
