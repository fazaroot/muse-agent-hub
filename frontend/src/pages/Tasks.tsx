import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { copyText, formatDateTime, formatTime } from '../lib/format';
import type { TaskItem } from '../lib/types';
import { useStore } from '../store/useStore';
import { Badge, Btn, Empty, ErrorBox, Field, Loading, Modal, PageTitle } from '../components/ui';

const STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'expired', 'cancelled'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

function statusTone(s?: string): 'ok' | 'warn' | 'err' | 'neon' | 'muted' {
  if (s === 'completed') return 'ok';
  if (s === 'cancelled' || s === 'failed' || s === 'expired') return 'err';
  if (s === 'in_progress') return 'warn';
  return 'muted';
}

export default function Tasks() {
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);
  const tick = useStore((s) => s.tickTasks);

  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('all');

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState({ title: '', description: '', priority: 'normal', expires_at: '' });
  const [formAgents, setFormAgents] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [detail, setDetail] = useState<TaskItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [resultDraft, setResultDraft] = useState('');
  const [assignAgentId, setAssignAgentId] = useState('');
  const [report, setReport] = useState<{ task: TaskItem; markdown: string } | null>(null);
  const [reportCopied, setReportCopied] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [ts, ags] = await Promise.all([api.tasks(), api.agents().catch(() => [])]);
      setTasks(ts);
      if (ags.length) setAgents(ags);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat tugas');
    } finally {
      setLoading(false);
    }
  }, [setAgents]);

  useEffect(() => {
    void load();
  }, [load, tick]);

  const visible = filter === 'all' ? tasks : tasks.filter((t) => (t.status ?? 'pending') === filter);

  async function submitForm() {
    if (!form.title.trim()) {
      setFormError('Judul tugas wajib diisi.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      await api.createTask({
        title: form.title.trim(),
        description: form.description || undefined,
        priority: form.priority,
        expires_at: form.expires_at ? new Date(form.expires_at).toISOString() : undefined,
        agent_ids: formAgents.length ? formAgents : undefined,
      });
      setFormOpen(false);
      setForm({ title: '', description: '', priority: 'normal', expires_at: '' });
      setFormAgents([]);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Gagal membuat tugas');
    } finally {
      setSaving(false);
    }
  }

  async function openDetail(t: TaskItem) {
    setDetail(t);
    setDetailLoading(true);
    setResultDraft('');
    try {
      setDetail(await api.task(t.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat detail tugas');
    } finally {
      setDetailLoading(false);
    }
  }

  async function changeStatus(t: TaskItem, status: string) {
    try {
      await api.updateTaskStatus(t.id, status);
      setTasks((prev) => prev.map((x) => (x.id === t.id ? { ...x, status } : x)));
      if (detail?.id === t.id) setDetail({ ...detail, status });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal mengubah status');
    }
  }

  async function remove(t: TaskItem) {
    if (!window.confirm(`Hapus tugas "${t.title ?? t.id}"?`)) return;
    try {
      await api.deleteTask(t.id);
      if (detail?.id === t.id) setDetail(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal menghapus tugas');
    }
  }

  async function assign() {
    if (!detail || !assignAgentId) return;
    try {
      await api.assignTask(detail.id, assignAgentId);
      setAssignAgentId('');
      await openDetail(detail);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal menugaskan agent');
    }
  }

  async function addResult() {
    if (!detail || !resultDraft.trim()) return;
    try {
      await api.addTaskResult(detail.id, resultDraft.trim());
      setResultDraft('');
      await openDetail(detail);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal menambah hasil');
    }
  }

  async function showReport(t: TaskItem) {
    try {
      const markdown = await api.taskReport(t.id);
      setReportCopied(false);
      setReport({ task: t, markdown: markdown || '(laporan kosong dari server)' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat laporan');
    }
  }

  function downloadReport() {
    if (!report) return;
    const blob = new Blob([report.markdown], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `laporan-tugas-${report.task.id}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function agentName(id?: string): string {
    return agents.find((a) => a.id === id)?.name ?? id ?? '-';
  }

  return (
    <div>
      <PageTitle
        title="Tugas"
        subtitle="Tugaskan pekerjaan ke agent dan kumpulkan hasilnya"
        action={<Btn onClick={() => setFormOpen(true)}>+ Tugas baru</Btn>}
      />

      <div className="mb-4 flex flex-wrap gap-2">
        {['all', ...STATUSES].map((s) => (
          <button
            key={s}
            onClick={() => setFilter(s)}
            className={`rounded-full border px-3 py-1.5 text-sm font-medium transition ${
              filter === s
                ? 'border-neon2/60 bg-neon/20 text-neon3'
                : 'border-white/10 bg-white/5 text-muted hover:text-fg'
            }`}
          >
            {s === 'all' ? 'Semua' : s}
          </button>
        ))}
      </div>

      {error && tasks.length > 0 && <p className="mb-4 text-sm text-err">{error}</p>}

      {loading && tasks.length === 0 ? (
        <Loading label="Memuat tugas…" />
      ) : error && tasks.length === 0 ? (
        <ErrorBox message={error} onRetry={() => void load()} />
      ) : visible.length === 0 ? (
        <Empty
          title={tasks.length === 0 ? 'Belum ada tugas' : 'Tidak ada tugas dengan status ini'}
          hint="Buat tugas, pilih agent yang mengerjakan, lalu pantau hasilnya di sini."
          action={<Btn onClick={() => setFormOpen(true)}>Buat tugas</Btn>}
        />
      ) : (
        <div className="grid w-full min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {visible.map((t) => (
            <article key={t.id} className="glass min-w-0 flex flex-col gap-3 p-4">
              <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 font-bold text-fg">{t.title ?? '(tanpa judul)'}</p>
                <Badge tone={statusTone(t.status)}>{t.status ?? 'pending'}</Badge>
              </div>
              {t.description && <p className="line-clamp-3 text-sm text-muted">{t.description}</p>}
              <div className="flex flex-wrap gap-1.5 text-xs">
                {t.priority && (
                  <Badge tone={t.priority === 'urgent' || t.priority === 'high' ? 'warn' : 'muted'}>
                    prioritas {t.priority}
                  </Badge>
                )}
                <span className="self-center text-faint">dibuat {formatTime(t.created_at)}</span>
                {t.expires_at && <span className="self-center text-faint">· kedaluwarsa {formatDateTime(t.expires_at)}</span>}
              </div>
              <div className="mt-auto space-y-2.5">
                <label className="flex items-center gap-2 text-sm text-muted">
                  Status
                  <select
                    className="input py-1.5 text-sm"
                    value={STATUSES.includes(t.status ?? '') ? t.status : 'pending'}
                    onChange={(e) => void changeStatus(t, e.target.value)}
                  >
                    {STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex flex-wrap gap-2">
                  <Btn variant="soft" className="px-3 py-1.5 text-xs" onClick={() => void openDetail(t)}>
                    Detail &amp; hasil
                  </Btn>
                  <Btn variant="ghost" className="px-3 py-1.5 text-xs" onClick={() => void showReport(t)}>
                    Laporan
                  </Btn>
                  <Btn variant="danger" className="px-3 py-1.5 text-xs" onClick={() => void remove(t)}>
                    Hapus
                  </Btn>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {formOpen && (
        <Modal title="Tugas baru" onClose={() => setFormOpen(false)} wide>
          <div className="space-y-4">
            <Field label="Judul tugas *">
              <input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="mis. Riset harga VPS" />
            </Field>
            <Field label="Deskripsi">
              <textarea className="input" rows={4} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Detail pekerjaan dan hasil yang diharapkan" />
            </Field>
            <div className="grid w-full min-w-0 gap-4 sm:grid-cols-2">
              <Field label="Prioritas">
                <select className="input" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>
                  {PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Kedaluwarsa (opsional)">
                <input className="input" type="datetime-local" value={form.expires_at} onChange={(e) => setForm({ ...form, expires_at: e.target.value })} />
              </Field>
            </div>
            <Field label="Tugaskan ke agent" hint="Boleh lebih dari satu; bisa juga ditambah nanti dari detail tugas.">
              {agents.length === 0 ? (
                <p className="text-sm text-muted">Belum ada agent. Tugas tetap bisa dibuat tanpa penugasan.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {agents.map((a) => {
                    const picked = formAgents.includes(a.id);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() =>
                          setFormAgents((prev) => (picked ? prev.filter((x) => x !== a.id) : [...prev, a.id]))
                        }
                        className={`rounded-full border px-3 py-1.5 text-sm font-medium transition ${
                          picked ? 'border-neon2/60 bg-neon/25 text-neon3' : 'border-white/10 bg-white/5 text-muted'
                        }`}
                      >
                        {picked ? '✓ ' : ''}
                        {a.name ?? a.id}
                      </button>
                    );
                  })}
                </div>
              )}
            </Field>
            {formError && <p className="text-sm text-err">{formError}</p>}
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => setFormOpen(false)}>
                Batal
              </Btn>
              <Btn onClick={() => void submitForm()} disabled={saving}>
                {saving ? 'Membuat…' : 'Buat tugas'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {detail && (
        <Modal title={detail.title ?? 'Detail tugas'} onClose={() => setDetail(null)} wide>
          {detailLoading && !detail.assignments ? (
            <Loading label="Memuat detail…" />
          ) : (
            <div className="space-y-5">
              {detail.description && <p className="whitespace-pre-wrap text-sm text-muted">{detail.description}</p>}
              <div className="flex flex-wrap gap-2">
                <Badge tone={statusTone(detail.status)}>{detail.status ?? 'pending'}</Badge>
                {detail.priority && <Badge>prioritas {detail.priority}</Badge>}
                <span className="self-center text-xs text-faint">dibuat {formatDateTime(detail.created_at)}</span>
              </div>

              <section>
                <h3 className="mb-2 font-bold text-fg">Penugasan</h3>
                {(detail.assignments ?? []).length === 0 ? (
                  <p className="text-sm text-muted">Belum ada agent ditugaskan.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {(detail.assignments ?? []).map((asg, i) => (
                      <li key={asg.id ?? i} className="glass-soft flex items-center justify-between px-3 py-2 text-sm">
                        <span className="text-fg">{asg.agent_name ?? agentName(asg.agent_id)}</span>
                        {asg.status && <Badge tone="info">{asg.status}</Badge>}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-3 flex gap-2">
                  <select className="input" value={assignAgentId} onChange={(e) => setAssignAgentId(e.target.value)}>
                    <option value="">Pilih agent untuk ditugaskan…</option>
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name ?? a.id}
                      </option>
                    ))}
                  </select>
                  <Btn variant="soft" className="shrink-0" onClick={() => void assign()} disabled={!assignAgentId}>
                    Tugaskan
                  </Btn>
                </div>
              </section>

              <section>
                <h3 className="mb-2 font-bold text-fg">Hasil</h3>
                {(detail.results ?? []).length === 0 ? (
                  <p className="text-sm text-muted">Belum ada hasil masuk.</p>
                ) : (
                  <ul className="max-h-64 space-y-2 overflow-y-auto pr-1">
                    {(detail.results ?? []).map((r, i) => (
                      <li key={r.id ?? i} className="glass-soft px-3 py-2.5 text-sm">
                        <p className="text-xs text-faint">
                          {r.agent_name ?? r.author_name ?? agentName(r.agent_id)} · {formatTime(r.created_at)}
                        </p>
                        <p className="mt-1 whitespace-pre-wrap break-words text-fg">{r.content}</p>
                      </li>
                    ))}
                  </ul>
                )}
                <textarea
                  className="input mt-3"
                  rows={3}
                  placeholder="Tambah hasil / catatan manual…"
                  value={resultDraft}
                  onChange={(e) => setResultDraft(e.target.value)}
                />
                <div className="mt-2 flex flex-wrap justify-end gap-2">
                  <Btn variant="ghost" onClick={() => void showReport(detail)}>
                    Lihat laporan
                  </Btn>
                  <Btn onClick={() => void addResult()} disabled={!resultDraft.trim()}>
                    Tambah hasil
                  </Btn>
                </div>
              </section>
            </div>
          )}
        </Modal>
      )}

      {report && (
        <Modal title={`Laporan — ${report.task.title ?? report.task.id}`} onClose={() => setReport(null)} wide>
          <pre className="max-h-[55dvh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-neon2/25 bg-ink/80 p-4 text-sm text-fg">
            {report.markdown}
          </pre>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Btn variant="soft" onClick={async () => setReportCopied(await copyText(report.markdown))}>
              {reportCopied ? 'Tersalin ✓' : 'Salin markdown'}
            </Btn>
            <Btn onClick={downloadReport}>Unduh .md</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}
