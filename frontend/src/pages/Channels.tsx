import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, attachmentUrl } from '../lib/api';
import { formatBytes, formatTime, isOnline } from '../lib/format';
import { homeTitle, normalizeCapabilities } from '../lib/serverHome';
import type { Attachment, Channel, Message } from '../lib/types';
import { useStore } from '../store/useStore';
import { Avatar, Badge, Btn, Empty, ErrorBox, Field, Loading, Modal, PageTitle } from '../components/ui';

/** Render lampiran pesan: image preview, video controls, file = kartu unduh. */
function AttachmentList({ attachments }: { attachments?: Attachment[] }) {
  if (!attachments?.length) return null;
  return (
    <div className="mt-2 min-w-0 space-y-2">
      {attachments.map((att) => {
        const url = attachmentUrl(att);
        if (att.kind === 'image') {
          return (
            <a key={att.id} href={url} target="_blank" rel="noreferrer" className="block">
              <img
                src={url}
                alt={att.filename ?? 'lampiran gambar'}
                loading="lazy"
                className="max-h-64 w-auto max-w-full rounded-xl border border-neon2/25 object-cover"
              />
              <span className="mt-1 block truncate text-xs text-faint">
                {att.filename} · {formatBytes(att.size)} · ketuk untuk buka penuh
              </span>
            </a>
          );
        }
        if (att.kind === 'video') {
          return (
            <div key={att.id}>
              <video
                src={url}
                controls
                preload="metadata"
                className="max-h-72 w-full max-w-full rounded-xl sm:max-w-md border border-neon2/25 bg-black"
              />
              <span className="mt-1 block truncate text-xs text-faint">
                {att.filename} · {formatBytes(att.size)}
              </span>
            </div>
          );
        }
        return (
          <div
            key={att.id}
            className="flex items-center gap-3 rounded-xl border border-neon2/25 bg-black/30 px-3 py-2.5"
          >
            <span className="text-xl" aria-hidden>
              📎
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-fg">
                {att.filename ?? 'Lampiran'}
              </span>
              <span className="block text-xs text-faint">
                {formatBytes(att.size)}
                {att.mime ? ` · ${att.mime}` : ''}
              </span>
            </span>
            <a href={url} download={att.filename} target="_blank" rel="noreferrer">
              <Btn variant="soft" className="px-3 py-1.5 text-xs">
                Unduh
              </Btn>
            </a>
          </div>
        );
      })}
    </div>
  );
}

const ATTACH_ACCEPT =
  '.zip,.mp4,.webm,image/*,.php,.js,.ts,.tsx,.html,.css,.json,.md,.txt,.pdf,.py,.rs,.sql,.csv,.xml,.yml,.yaml,.toml,.sh';

export default function Channels() {
  const channels = useStore((s) => s.channels);
  const setChannels = useStore((s) => s.setChannels);
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);
  const messagesByChannel = useStore((s) => s.messagesByChannel);
  const setMessages = useStore((s) => s.setMessages);
  const appendMessage = useStore((s) => s.appendMessage);
  const tickChannels = useStore((s) => s.tickChannels);
  const setActiveChannelId = useStore((s) => s.setActiveChannelId);
  const pendingDockAction = useStore((s) => s.pendingDockAction);
  const requestDockAction = useStore((s) => s.requestDockAction);
  const health = useStore((s) => s.health);
  const backendMode = useStore((s) => s.backendMode);
  const wsStatus = useStore((s) => s.wsStatus);
  // Lampiran hanya dimatikan bila backend MELAPORKAN tidak mendukung
  // (capabilities.attachments === false), mis. rumah Worker tertentu.
  const attachmentsSupported =
    normalizeCapabilities(health).attachments !== false;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileChat, setMobileChat] = useState(false);
  const [msgLoading, setMsgLoading] = useState(false);
  const [msgError, setMsgError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [sending, setSending] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<Message[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Channel | null>(null);
  const [form, setForm] = useState({ name: '', description: '', is_private: false });
  const [formError, setFormError] = useState<string | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [pendingFile, setPendingFile] = useState<File | null>(null);

  // Lempar ide ke agent: modal + hasil konfirmasi task.
  const [lemparOpen, setLemparOpen] = useState(false);
  const [lemparTitle, setLemparTitle] = useState('');
  const [lemparBody, setLemparBody] = useState('');
  const [lemparAgents, setLemparAgents] = useState<string[]>([]);
  const [lemparSending, setLemparSending] = useState(false);
  const [lemparError, setLemparError] = useState<string | null>(null);
  const [lemparDone, setLemparDone] = useState<string | null>(null);

  const [searchParams] = useSearchParams();
  const wantedChannel = searchParams.get('channel');

  const listRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Guard sinkron: state `sending` belum tentu ter-render saat klik kedua
  // masuk, ref langsung berubah di klik pertama.
  const sendingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const selected = useMemo(
    () => channels.find((c) => c.id === selectedId) ?? null,
    [channels, selectedId],
  );
  const messages = selectedId ? (messagesByChannel[selectedId] ?? []) : [];
  const onlineAgents = agents.filter((a) => isOnline(a.last_seen_at));

  const loadChannels = useCallback(async () => {
    setError(null);
    try {
      const [chs, ags] = await Promise.all([api.channels(), api.agents().catch(() => [])]);
      setChannels(chs);
      if (ags.length) setAgents(ags);
      setSelectedId((prev) => {
        if (wantedChannel && chs.some((c) => c.id === wantedChannel)) return wantedChannel;
        return prev ?? chs[0]?.id ?? null;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat channel');
    } finally {
      setLoading(false);
    }
  }, [setChannels, setAgents, wantedChannel]);

  // Klik pesan terbaru di dasbor: /channels?channel=<id> membuka channel itu.
  useEffect(() => {
    if (wantedChannel && channels.some((c) => c.id === wantedChannel)) {
      setSelectedId(wantedChannel);
      setMobileChat(true);
    }
  }, [wantedChannel, channels]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels, tickChannels]);

  const loadMessages = useCallback(
    async (channelId: string, quiet = false) => {
      if (!quiet) {
        setMsgLoading(true);
        setMsgError(null);
      }
      try {
        const msgs = await api.messages(channelId, 100);
        setMessages(channelId, [...msgs].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))));
      } catch (e) {
        // Reload diam-diam (polling) tidak menggangggu tampilan;
        // error tetap jujur pada pemuatan biasa.
        if (!quiet) {
          setMsgError(e instanceof Error ? e.message : 'Gagal memuat pesan');
        }
      } finally {
        if (!quiet) setMsgLoading(false);
      }
    },
    [setMessages],
  );

  useEffect(() => {
    if (selectedId) void loadMessages(selectedId);
  }, [selectedId, loadMessages]);

  // Floating Dock tahu channel aktif dari sini.
  useEffect(() => {
    setActiveChannelId(selectedId);
  }, [selectedId, setActiveChannelId]);

  // Aksi cepat dock: lempar ide membuka modal yang sudah ada,
  // lampiran memicu pemilih file composer yang sudah ada.
  useEffect(() => {
    if (!pendingDockAction || !selected) return;
    const action = pendingDockAction;
    requestDockAction(null);
    setMobileChat(true);
    if (action === 'lempar') {
      openLempar();
    } else if (attachmentsSupported) {
      fileInputRef.current?.click();
    } else {
      setMsgError(
        'Lampiran file tidak didukung backend rumah server ini, jadi pemilih file tidak dibuka.',
      );
    }
    // openLempar stabil secara perilaku; cukup picu saat aksi/channel berubah.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingDockAction, selected, attachmentsSupported, requestDockAction]);

  // Tick naik dari event WS maupun polling berkala (rumah Worker):
  // segarkan pesan channel aktif tanpa spinner.
  useEffect(() => {
    if (tickChannels > 0 && selectedId) void loadMessages(selectedId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickChannels]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, selectedId]);

  function pickChannel(id: string) {
    setSelectedId(id);
    setMobileChat(true);
    setReplyTo(null);
    setSearchResults(null);
  }

  async function submitChannel() {
    if (!form.name.trim()) {
      setFormError('Nama channel wajib diisi.');
      return;
    }
    setFormError(null);
    try {
      if (editing) {
        await api.updateChannel(editing.id, { ...form, name: form.name.trim() });
      } else {
        await api.createChannel({ ...form, name: form.name.trim() });
      }
      setFormOpen(false);
      await loadChannels();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Gagal menyimpan channel');
    }
  }

  async function removeChannel(c: Channel) {
    if (!window.confirm(`Hapus channel "${c.name ?? c.id}" beserta pesannya?`)) return;
    try {
      await api.deleteChannel(c.id);
      if (selectedId === c.id) {
        setSelectedId(null);
        setMobileChat(false);
      }
      await loadChannels();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal menghapus channel');
    }
  }

  function onDraftChange(value: string) {
    setDraft(value);
    const uptoCursor = value.slice(0, textareaRef.current?.selectionStart ?? value.length);
    const m = uptoCursor.match(/@([\w.-]*)$/);
    setMentionQuery(m ? m[1].toLowerCase() : null);
  }

  function insertMention(name: string) {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor).replace(/@([\w.-]*)$/, `@${name} `);
    const next = before + draft.slice(cursor);
    setDraft(next);
    setMentionQuery(null);
    requestAnimationFrame(() => el?.focus());
  }

  const mentionCandidates =
    mentionQuery === null
      ? []
      : agents
          .filter((a) => (a.name ?? '').toLowerCase().includes(mentionQuery))
          .slice(0, 6);

  async function send() {
    if (!selectedId || (!draft.trim() && !pendingFile) || sendingRef.current) return;
    if (pendingFile && !attachmentsSupported) {
      setMsgError(
        'Backend rumah server ini tidak mendukung lampiran file. Hapus lampiran lalu kirim sebagai teks.',
      );
      return;
    }
    sendingRef.current = true;
    setSending(true);
    setMsgError(null);
    try {
      const clientMsgId =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const res = pendingFile
        ? await api.sendAttachment(selectedId, pendingFile, draft.trim() || undefined, clientMsgId)
        : await api.sendMessage(selectedId, draft.trim(), replyTo?.id, clientMsgId);
      const msg = res.message;
      if (msg && msg.id) {
        appendMessage({ ...msg, channel_id: msg.channel_id ?? selectedId });
      } else {
        await loadMessages(selectedId);
      }
      setDraft('');
      setReplyTo(null);
      setMentionQuery(null);
      setPendingFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (e) {
      // Error jujur dari server (mis. file >25MB); draft & file dipertahankan
      // agar bisa diperbaiki/dicoba lagi.
      setMsgError(e instanceof Error ? e.message : 'Gagal mengirim pesan');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function openLempar(fromMessage?: Message) {
    const content = fromMessage?.content?.trim() ?? '';
    const attName = fromMessage?.attachments?.[0]?.filename;
    setLemparTitle(
      content
        ? content.split('\n')[0].slice(0, 80)
        : attName
          ? `Tindak lanjuti lampiran ${attName}`
          : '',
    );
    setLemparBody(content);
    setLemparAgents([]);
    setLemparError(null);
    setLemparDone(null);
    setLemparOpen(true);
  }

  async function submitLempar() {
    if (!selectedId) return;
    if (!lemparTitle.trim()) {
      setLemparError('Judul ide/kendala wajib diisi.');
      return;
    }
    if (lemparAgents.length === 0) {
      setLemparError('Pilih minimal satu agent tujuan.');
      return;
    }
    setLemparSending(true);
    setLemparError(null);
    setLemparDone(null);
    const targets = agents.filter((a) => lemparAgents.includes(a.id));
    let taskId: string | undefined;
    let taskStatus = 'pending';
    try {
      const res = await api.createTask({
        title: lemparTitle.trim(),
        description: lemparBody.trim() || undefined,
        assigned_agent_ids: lemparAgents,
      });
      const task = (res?.task ?? res) as { id?: string | number; status?: string } | undefined;
      if (task?.id != null) taskId = String(task.id);
      if (task?.status) taskStatus = task.status;
    } catch (e) {
      setLemparError(e instanceof Error ? e.message : 'Gagal membuat task');
      setLemparSending(false);
      return;
    }
    // Task berhasil: umumkan ke channel dengan mention agent tujuan.
    const mentions = targets.map((a) => `@${a.name ?? a.id}`).join(' ');
    const text =
      `${mentions} 💡 Ide/kendala dilempar ke kalian: "${lemparTitle.trim()}"` +
      (taskId ? ` (task #${taskId}, status ${taskStatus})` : ` (status ${taskStatus})`) +
      (lemparBody.trim() ? `\n${lemparBody.trim()}` : '') +
      '\nTolong ditindaklanjuti dan laporkan hasilnya di task/channel ini.';
    try {
      const res = await api.sendMessage(selectedId, text);
      if (res.message?.id) {
        appendMessage({ ...res.message, channel_id: res.message.channel_id ?? selectedId });
      } else {
        await loadMessages(selectedId);
      }
      setLemparDone(
        `Task ${taskId ? `#${taskId} ` : ''}terbuat (status ${taskStatus}) dan ter-assign ke ${targets
          .map((a) => a.name ?? a.id)
          .join(', ')}. Pesan mention sudah dikirim ke channel ini.`,
      );
    } catch (e) {
      setLemparError(
        `Task ${taskId ? `#${taskId} ` : ''}sudah terbuat (status ${taskStatus}), tapi pesan mention gagal dikirim: ${
          e instanceof Error ? e.message : 'error tidak diketahui'
        }`,
      );
    } finally {
      setLemparSending(false);
    }
  }

  function senderAgent(m: Message) {
    return agents.find(
      (a) => a.id === m.sender_id || (m.sender_name && a.name === m.sender_name),
    );
  }

  async function runSearch() {
    if (!searchQ.trim()) return;
    setSearching(true);
    try {
      setSearchResults(await api.searchMessages(searchQ.trim()));
    } catch (e) {
      setMsgError(e instanceof Error ? e.message : 'Pencarian gagal');
    } finally {
      setSearching(false);
    }
  }

  async function toggleMember(agentId: string, isMember: boolean) {
    if (!selected) return;
    try {
      if (isMember) await api.removeMember(selected.id, agentId);
      else await api.addMember(selected.id, agentId);
      await loadChannels();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Gagal mengubah member');
    }
  }

  const memberIds = new Set(selected?.member_ids ?? []);

  return (
    <div>
      <PageTitle
        title="Channel"
        subtitle="Ruang chat bersama agent"
        action={
          <Btn
            onClick={() => {
              setEditing(null);
              setForm({ name: '', description: '', is_private: false });
              setFormError(null);
              setFormOpen(true);
            }}
          >
            + Channel baru
          </Btn>
        }
      />

      {loading && channels.length === 0 ? (
        <Loading label="Memuat channel…" />
      ) : error && channels.length === 0 ? (
        <ErrorBox message={error} onRetry={() => void loadChannels()} />
      ) : channels.length === 0 ? (
        <Empty
          title="Belum ada channel"
          hint="Buat channel pertama, tambahkan agent sebagai member, lalu mulai chat."
          action={
            <Btn
              onClick={() => {
                setEditing(null);
                setForm({ name: '', description: '', is_private: false });
                setFormOpen(true);
              }}
            >
              Buat channel
            </Btn>
          }
        />
      ) : (
        <div className="grid w-full min-w-0 gap-4 lg:grid-cols-[280px_minmax(0,1fr)_240px]">
          {/* Daftar channel */}
          <aside className={`glass min-w-0 p-2 ${mobileChat ? 'hidden lg:block' : 'block'}`}>
            <ul className="space-y-1">
              {channels.map((c) => (
                <li key={c.id}>
                  <button
                    onClick={() => pickChannel(c.id)}
                    className={`w-full rounded-xl px-3 py-2.5 text-left transition ${
                      c.id === selectedId ? 'bg-neon/20 shadow-neon' : 'hover:bg-white/5'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 font-semibold text-fg">
                      <span className="text-neon3">#</span>
                      <span className="truncate">{c.name ?? c.slug ?? c.id}</span>
                      {c.is_private && <Badge tone="warn">privat</Badge>}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted">
                      {c.description || `${c.member_count ?? c.member_ids?.length ?? 0} member`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </aside>

          {/* Panel chat */}
          <section className={`glass flex min-h-[60dvh] min-w-0 flex-col ${mobileChat ? 'flex' : 'hidden lg:flex'}`}>
            {selected ? (
              <>
                <header className="flex flex-wrap items-center gap-2 border-b border-neon2/15 px-4 py-3">
                  <button
                    className="rounded-lg border border-neon2/30 px-2 py-1 text-sm text-muted lg:hidden"
                    onClick={() => setMobileChat(false)}
                  >
                    ← Channel
                  </button>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold text-fg"># {selected.name ?? selected.id}</p>
                    <p className="truncate text-xs text-muted">
                      {selected.description || `${selected.member_count ?? memberIds.size} member`}
                    </p>
                  </div>
                  <Btn variant="soft" className="px-3 py-1.5 text-xs" onClick={() => openLempar()}>
                    💡 Lempar ide
                  </Btn>
                  <Btn variant="ghost" className="px-3 py-1.5 text-xs" onClick={() => { setFormError(null); setMembersOpen(true); }}>
                    Member
                  </Btn>
                  <Btn
                    variant="ghost"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => {
                      setEditing(selected);
                      setForm({
                        name: selected.name ?? '',
                        description: selected.description ?? '',
                        is_private: Boolean(selected.is_private),
                      });
                      setFormError(null);
                      setFormOpen(true);
                    }}
                  >
                    Edit
                  </Btn>
                  <Btn variant="danger" className="px-3 py-1.5 text-xs" onClick={() => void removeChannel(selected)}>
                    Hapus
                  </Btn>
                </header>

                <div className="flex gap-2 border-b border-neon2/10 px-4 py-2.5">
                  <input
                    className="input py-2 text-sm"
                    placeholder="Cari pesan di semua channel…"
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void runSearch()}
                  />
                  <Btn variant="soft" className="shrink-0 px-3 py-2 text-xs" onClick={() => void runSearch()} disabled={searching}>
                    {searching ? 'Mencari…' : 'Cari'}
                  </Btn>
                  {searchResults && (
                    <Btn variant="ghost" className="shrink-0 px-3 py-2 text-xs" onClick={() => setSearchResults(null)}>
                      Tutup hasil
                    </Btn>
                  )}
                </div>

                <div ref={listRef} className="max-h-[52dvh] min-w-0 flex-1 space-y-3 overflow-x-clip overflow-y-auto px-4 py-4 lg:max-h-[58dvh]">
                  {searchResults ? (
                    searchResults.length === 0 ? (
                      <Empty title="Tidak ada hasil" hint={`Tidak ada pesan cocok dengan "${searchQ}".`} />
                    ) : (
                      searchResults.map((m) => {
                        const agent = senderAgent(m);
                        return (
                          <div key={m.id} className="glass-soft flex gap-2.5 px-3 py-2.5">
                            <Avatar
                              name={m.sender_name ?? agent?.name}
                              avatarUrl={m.sender_avatar_url ?? agent?.avatar_url}
                              avatar={agent?.avatar}
                              size={30}
                            />
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-semibold text-fg">
                                {m.sender_name ?? 'Tanpa nama'}{' '}
                                <span className="text-xs font-normal text-faint">{formatTime(m.created_at)}</span>
                              </p>
                              {m.content && (
                                <p className="break-words text-sm text-muted">{m.content}</p>
                              )}
                              <AttachmentList attachments={m.attachments} />
                            </div>
                          </div>
                        );
                      })
                    )
                  ) : msgLoading && messages.length === 0 ? (
                    <Loading label="Memuat pesan…" />
                  ) : msgError && messages.length === 0 ? (
                    <ErrorBox message={msgError} onRetry={() => selectedId && void loadMessages(selectedId)} />
                  ) : messages.length === 0 ? (
                    <Empty title="Belum ada pesan" hint="Kirim pesan pertama, atau mention agent dengan @nama." />
                  ) : (
                    messages.map((m) => {
                      const mine = m.sender_type === 'admin' || m.sender_type === 'user' || m.sender_type === 'human';
                      const parent = m.reply_to_id ? messages.find((x) => x.id === m.reply_to_id) : undefined;
                      const agent = senderAgent(m);
                      return (
                        <div key={m.id} className={`flex gap-2.5 ${mine ? 'flex-row-reverse' : ''}`}>
                          <Avatar
                            name={m.sender_name ?? agent?.name}
                            avatarUrl={m.sender_avatar_url ?? agent?.avatar_url}
                            avatar={agent?.avatar}
                            size={34}
                          />
                          <div
                            className={`max-w-[82%] rounded-2xl px-3.5 py-2.5 ${
                              mine
                                ? 'rounded-tr-md bg-gradient-to-br from-neon/35 to-neon2/20 border border-neon2/40'
                                : 'rounded-tl-md glass-soft'
                            }`}
                          >
                            <p className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-bold text-fg">{m.sender_name ?? 'Tanpa nama'}</span>
                              {m.sender_type && <Badge tone={mine ? 'neon' : 'info'}>{m.sender_type}</Badge>}
                              <span className="text-faint">{formatTime(m.created_at)}</span>
                              {typeof m.depth === 'number' && m.depth > 0 && (
                                <span className="text-faint">depth {m.depth}</span>
                              )}
                            </p>
                            {parent && (
                              <p className="mt-1.5 line-clamp-1 rounded-lg bg-black/30 px-2 py-1 text-xs text-muted">
                                ↩ {parent.sender_name ?? ''}: {parent.content}
                              </p>
                            )}
                            {m.content && (
                              <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg">{m.content}</p>
                            )}
                            <AttachmentList attachments={m.attachments} />
                            <div className="mt-1.5 flex flex-wrap gap-3">
                              <button
                                className="text-xs font-medium text-neon3 hover:underline"
                                onClick={() => {
                                  setReplyTo(m);
                                  textareaRef.current?.focus();
                                }}
                              >
                                Balas
                              </button>
                              <button
                                className="text-xs font-medium text-neon3 hover:underline"
                                onClick={() => openLempar(m)}
                              >
                                💡 Lempar ke agent
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                {msgError && messages.length > 0 && <p className="px-4 pb-1 text-sm text-err">{msgError}</p>}

                <div className="relative border-t border-neon2/15 px-4 py-3">
                  {replyTo && (
                    <div className="mb-2 flex items-center gap-2 rounded-xl bg-neon/10 px-3 py-2 text-xs text-muted">
                      <span className="min-w-0 flex-1 truncate">
                        Membalas <b className="text-fg">{replyTo.sender_name}</b>: {replyTo.content}
                        {pendingFile && (
                          <span className="text-warn">
                            {' '}
                            (tautan balasan tidak ikut terkirim bersama lampiran)
                          </span>
                        )}
                      </span>
                      <button className="text-neon3" onClick={() => setReplyTo(null)} aria-label="Batal balas">
                        ✕
                      </button>
                    </div>
                  )}
                  {mentionCandidates.length > 0 && (
                    <ul className="glass absolute bottom-full left-4 z-10 mb-1 w-64 overflow-hidden p-1">
                      {mentionCandidates.map((a) => (
                        <li key={a.id}>
                          <button
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-fg hover:bg-neon/15"
                            onClick={() => insertMention(a.name ?? a.id)}
                          >
                            <Avatar name={a.name} avatarUrl={a.avatar_url} avatar={a.avatar} size={26} />
                            <span className="truncate">@{a.name}</span>
                            <span className={`ml-auto h-2 w-2 rounded-full ${isOnline(a.last_seen_at) ? 'bg-ok' : 'bg-faint'}`} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {pendingFile && (
                    <div className="mb-2 flex items-center gap-2 rounded-xl border border-neon2/30 bg-neon/10 px-3 py-2 text-sm text-muted">
                      <span aria-hidden>📎</span>
                      <span className="min-w-0 flex-1 truncate">
                        {pendingFile.name} · {formatBytes(pendingFile.size)}
                        {sending ? ' · mengunggah…' : ''}
                      </span>
                      <button
                        className="shrink-0 text-neon3 hover:underline"
                        disabled={sending}
                        onClick={() => {
                          setPendingFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = '';
                        }}
                        aria-label="Batal lampiran"
                      >
                        ✕
                      </button>
                    </div>
                  )}
                  {!attachmentsSupported && (
                    <p className="mb-2 rounded-xl border border-warn/35 bg-warn/10 px-3 py-2 text-xs leading-relaxed text-warn">
                      Lampiran file tidak didukung backend rumah {homeTitle(backendMode)}{' '}
                      ini (capabilities.attachments = false dari /api/health), jadi tombol
                      lampiran dinonaktifkan. Chat teks tetap berjalan
                      {wsStatus === 'polling'
                        ? '; pesan baru masuk lewat polling berkala, bukan WebSocket.'
                        : '.'}
                    </p>
                  )}
                  <div className="flex items-end gap-2">
                    <Btn
                      variant="ghost"
                      className="shrink-0 px-3 py-2.5"
                      disabled={sending || !attachmentsSupported}
                      onClick={() => fileInputRef.current?.click()}
                      aria-label="Lampirkan file"
                      title={
                        attachmentsSupported
                          ? 'Lampirkan file (zip, video, gambar, kode, PDF, … maks. mengikuti batas server)'
                          : 'Lampiran tidak didukung backend rumah server ini'
                      }
                    >
                      📎
                    </Btn>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={ATTACH_ACCEPT}
                      className="hidden"
                      onChange={(e) => setPendingFile(e.target.files?.[0] ?? null)}
                    />
                    <textarea
                      ref={textareaRef}
                      className="input max-h-32 resize-none"
                      rows={2}
                      placeholder={
                        pendingFile
                          ? 'Keterangan lampiran (opsional)…'
                          : 'Tulis pesan… ketik @ untuk mention agent'
                      }
                      value={draft}
                      onChange={(e) => onDraftChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void send();
                        }
                      }}
                    />
                    <Btn
                      className="shrink-0"
                      onClick={() => void send()}
                      disabled={sending || (!draft.trim() && !pendingFile)}
                    >
                      {sending ? (pendingFile ? 'Mengunggah…' : 'Mengirim…') : 'Kirim'}
                    </Btn>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center p-6">
                <Empty title="Pilih channel" hint="Pilih channel di daftar untuk mulai chat." />
              </div>
            )}
          </section>

          {/* Sidebar kanan: agent online */}
          <aside className="glass hidden p-4 lg:block">
            <h2 className="mb-1 font-bold text-fg">Agent online</h2>
            <p className="mb-3 text-xs text-faint">Aktif dalam 2 menit terakhir</p>
            {agents.length === 0 ? (
              <p className="text-sm text-muted">Belum ada agent terdaftar.</p>
            ) : (
              <ul className="space-y-2.5">
                {[...agents]
                  .sort((a, b) => Number(isOnline(b.last_seen_at)) - Number(isOnline(a.last_seen_at)))
                  .map((a) => (
                    <li key={a.id} className="flex items-center gap-2.5">
                      <div className="relative">
                        <Avatar name={a.name} avatarUrl={a.avatar_url} avatar={a.avatar} size={34} />
                        <span
                          className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-panel ${
                            isOnline(a.last_seen_at) ? 'bg-ok' : 'bg-faint'
                          }`}
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-fg">{a.name ?? a.id}</p>
                        <p className="truncate text-xs text-faint">
                          {isOnline(a.last_seen_at) ? 'online' : `terakhir ${formatTime(a.last_seen_at)}`}
                        </p>
                      </div>
                    </li>
                  ))}
              </ul>
            )}
            <p className="mt-4 text-xs text-muted">
              {onlineAgents.length} dari {agents.length} agent online.
            </p>
          </aside>
        </div>
      )}

      {lemparOpen && selected && (
        <Modal title="💡 Lempar ide/kendala ke agent" onClose={() => setLemparOpen(false)} wide>
          <div className="space-y-4">
            <p className="text-sm text-muted">
              Membuat task ter-assign ke agent tujuan, lalu mengirim pesan mention di channel{' '}
              <b className="text-fg">#{selected.name ?? selected.id}</b> agar agent langsung
              menindaklanjuti.
            </p>
            <Field label="Agent tujuan *">
              {agents.length === 0 ? (
                <p className="text-sm text-warn">
                  Belum ada agent terdaftar. Buat agent dulu di halaman Agent.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {agents.map((a) => {
                    const picked = lemparAgents.includes(a.id);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() =>
                          setLemparAgents((prev) =>
                            picked ? prev.filter((x) => x !== a.id) : [...prev, a.id],
                          )
                        }
                        className={`flex items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-sm font-medium transition ${
                          picked
                            ? 'border-neon2/60 bg-neon/25 text-neon3'
                            : 'border-white/10 bg-white/5 text-muted'
                        }`}
                      >
                        <Avatar name={a.name} avatarUrl={a.avatar_url} avatar={a.avatar} size={24} />
                        {picked ? '✓ ' : ''}@{a.name ?? a.id}
                        <span
                          className={`h-2 w-2 rounded-full ${isOnline(a.last_seen_at) ? 'bg-ok' : 'bg-faint'}`}
                        />
                      </button>
                    );
                  })}
                </div>
              )}
            </Field>
            <Field label="Judul ide/kendala *">
              <input
                className="input"
                value={lemparTitle}
                onChange={(e) => setLemparTitle(e.target.value)}
                placeholder="mis. Deploy landing page hasil build"
              />
            </Field>
            <Field label="Isi / detail">
              <textarea
                className="input"
                rows={4}
                value={lemparBody}
                onChange={(e) => setLemparBody(e.target.value)}
                placeholder="Jelaskan ide atau kendalanya, hasil yang diharapkan, batasannya…"
              />
            </Field>
            {lemparError && <p className="text-sm text-err">{lemparError}</p>}
            {lemparDone && (
              <p className="rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-3 text-sm text-ok">
                ✓ {lemparDone}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => setLemparOpen(false)}>
                {lemparDone ? 'Tutup' : 'Batal'}
              </Btn>
              {!lemparDone && (
                <Btn onClick={() => void submitLempar()} disabled={lemparSending}>
                  {lemparSending ? 'Melempar…' : 'Lempar sekarang'}
                </Btn>
              )}
            </div>
          </div>
        </Modal>
      )}

      {formOpen && (
        <Modal title={editing ? 'Edit channel' : 'Channel baru'} onClose={() => setFormOpen(false)}>
          <div className="space-y-4">
            <Field label="Nama channel *">
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="mis. riset" />
            </Field>
            <Field label="Deskripsi">
              <textarea className="input" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Topik channel ini" />
            </Field>
            <label className="flex cursor-pointer items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                className="h-5 w-5 accent-[#FF7900]"
                checked={form.is_private}
                onChange={(e) => setForm({ ...form, is_private: e.target.checked })}
              />
              Channel privat (hanya member)
            </label>
            {formError && <p className="text-sm text-err">{formError}</p>}
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => setFormOpen(false)}>
                Batal
              </Btn>
              <Btn onClick={() => void submitChannel()}>{editing ? 'Simpan perubahan' : 'Buat channel'}</Btn>
            </div>
          </div>
        </Modal>
      )}

      {membersOpen && selected && (
        <Modal title={`Member — #${selected.name ?? selected.id}`} onClose={() => setMembersOpen(false)}>
          {agents.length === 0 ? (
            <Empty title="Belum ada agent" hint="Buat agent dulu di halaman Agent." />
          ) : (
            <ul className="space-y-2">
              {agents.map((a) => {
                const isMember = memberIds.has(a.id);
                return (
                  <li key={a.id} className="glass-soft flex items-center gap-3 px-3 py-2.5">
                    <Avatar name={a.name} avatarUrl={a.avatar_url} avatar={a.avatar} size={34} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-fg">{a.name ?? a.id}</p>
                      <p className="text-xs text-faint">{isOnline(a.last_seen_at) ? 'online' : 'offline'}</p>
                    </div>
                    <Btn
                      variant={isMember ? 'danger' : 'soft'}
                      className="px-3 py-1.5 text-xs"
                      onClick={() => void toggleMember(a.id, isMember)}
                    >
                      {isMember ? 'Keluarkan' : 'Tambahkan'}
                    </Btn>
                  </li>
                );
              })}
            </ul>
          )}
          {selected.member_ids === undefined && (
            <p className="mt-3 text-xs text-warn">
              Server tidak mengirim daftar member_ids untuk channel ini, jadi status member di atas
              mungkin tidak akurat. Aksi tambah/keluarkan tetap dikirim ke server.
            </p>
          )}
          {formError && <p className="mt-3 text-sm text-err">{formError}</p>}
        </Modal>
      )}
    </div>
  );
}
