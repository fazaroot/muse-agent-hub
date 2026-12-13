import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { copyText, formatTime, isOnline } from '../lib/format';
import type { Agent, LogEntry, McpConnection } from '../lib/types';
import { useStore } from '../store/useStore';
import { Avatar, Badge, Btn, Empty, ErrorBox, Field, Loading, Modal, PageTitle } from '../components/ui';

interface FormState {
  name: string;
  provider: string;
  description: string;
  avatar: string;
}

const EMPTY_FORM: FormState = { name: '', provider: '', description: '', avatar: '' };

export default function Agents() {
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);
  const tick = useStore((s) => s.tickAgents);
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
    setFormError(null);
    setFormOpen(true);
  }

  function openEdit(a: Agent) {
    setEditing(a);
    setForm({
      name: a.name ?? '',
      provider: a.provider ?? '',
      description: a.description ?? '',
      avatar: a.avatar ?? '',
    });
    setFormError(null);
    setFormOpen(true);
  }

  async function submitForm() {
    if (!form.name.trim()) {
      setFormError('Nama agent wajib diisi.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        await api.updateAgent(editing.id, { ...form, name: form.name.trim() });
        setFormOpen(false);
      } else {
        const res = await api.createAgent({ ...form, name: form.name.trim() });
        setFormOpen(false);
        if (res?.token) {
          setCopied(false);
          setTokenOnce({ agentName: form.name.trim(), token: res.token });
        }
      }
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
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {agents.map((a) => {
            const st = connStatus(a);
            const enabled = a.enabled !== false;
            return (
              <article key={a.id} className="glass flex flex-col gap-3 p-4">
                <div className="flex items-start gap-3">
                  <Avatar name={a.name} avatar={a.avatar} size={46} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold text-fg">{a.name ?? '(tanpa nama)'}</p>
                    <p className="truncate text-sm text-muted">{a.provider || 'Provider tidak diisi'}</p>
                  </div>
                  <Badge tone={st.tone}>{st.label}</Badge>
                </div>
                {a.description && <p className="line-clamp-2 text-sm text-muted">{a.description}</p>}
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <Badge tone={enabled ? 'ok' : 'err'}>{enabled ? 'Aktif' : 'Nonaktif'}</Badge>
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
            <Field label="Avatar" hint="URL gambar, atau 1–2 karakter inisial/emoji.">
              <input className="input" value={form.avatar} onChange={(e) => setForm({ ...form, avatar: e.target.value })} placeholder="https://… atau MR" />
            </Field>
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
