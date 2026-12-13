import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { formatTime, isOnline } from '../lib/format';
import type { Channel, Message } from '../lib/types';
import { useStore } from '../store/useStore';
import { Avatar, Badge, Btn, Empty, ErrorBox, Field, Loading, Modal, PageTitle } from '../components/ui';

export default function Channels() {
  const channels = useStore((s) => s.channels);
  const setChannels = useStore((s) => s.setChannels);
  const agents = useStore((s) => s.agents);
  const setAgents = useStore((s) => s.setAgents);
  const messagesByChannel = useStore((s) => s.messagesByChannel);
  const setMessages = useStore((s) => s.setMessages);
  const appendMessage = useStore((s) => s.appendMessage);
  const tickChannels = useStore((s) => s.tickChannels);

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

  const listRef = useRef<HTMLDivElement>(null);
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
      setSelectedId((prev) => prev ?? chs[0]?.id ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat channel');
    } finally {
      setLoading(false);
    }
  }, [setChannels, setAgents]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels, tickChannels]);

  const loadMessages = useCallback(
    async (channelId: string) => {
      setMsgLoading(true);
      setMsgError(null);
      try {
        const msgs = await api.messages(channelId, 100);
        setMessages(channelId, [...msgs].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))));
      } catch (e) {
        setMsgError(e instanceof Error ? e.message : 'Gagal memuat pesan');
      } finally {
        setMsgLoading(false);
      }
    },
    [setMessages],
  );

  useEffect(() => {
    if (selectedId) void loadMessages(selectedId);
  }, [selectedId, loadMessages]);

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
    if (!selectedId || !draft.trim() || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setMsgError(null);
    try {
      const clientMsgId =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const res = await api.sendMessage(selectedId, draft.trim(), replyTo?.id, clientMsgId);
      const msg = res.message;
      if (msg && msg.id) {
        appendMessage({ ...msg, channel_id: msg.channel_id ?? selectedId });
      } else {
        await loadMessages(selectedId);
      }
      setDraft('');
      setReplyTo(null);
      setMentionQuery(null);
    } catch (e) {
      setMsgError(e instanceof Error ? e.message : 'Gagal mengirim pesan');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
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
        <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)_240px]">
          {/* Daftar channel */}
          <aside className={`glass p-2 ${mobileChat ? 'hidden lg:block' : 'block'}`}>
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
          <section className={`glass flex min-h-[60dvh] flex-col ${mobileChat ? 'flex' : 'hidden lg:flex'}`}>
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

                <div ref={listRef} className="max-h-[52dvh] flex-1 space-y-3 overflow-y-auto px-4 py-4 lg:max-h-[58dvh]">
                  {searchResults ? (
                    searchResults.length === 0 ? (
                      <Empty title="Tidak ada hasil" hint={`Tidak ada pesan cocok dengan "${searchQ}".`} />
                    ) : (
                      searchResults.map((m) => (
                        <div key={m.id} className="glass-soft px-3 py-2.5">
                          <p className="text-sm font-semibold text-fg">
                            {m.sender_name ?? 'Tanpa nama'}{' '}
                            <span className="text-xs font-normal text-faint">{formatTime(m.created_at)}</span>
                          </p>
                          <p className="break-words text-sm text-muted">{m.content}</p>
                        </div>
                      ))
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
                      return (
                        <div key={m.id} className={`flex gap-2.5 ${mine ? 'flex-row-reverse' : ''}`}>
                          <Avatar name={m.sender_name} size={34} />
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
                            <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg">{m.content}</p>
                            <button
                              className="mt-1.5 text-xs font-medium text-neon3 hover:underline"
                              onClick={() => {
                                setReplyTo(m);
                                textareaRef.current?.focus();
                              }}
                            >
                              Balas
                            </button>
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
                            <Avatar name={a.name} avatar={a.avatar} size={26} />
                            <span className="truncate">@{a.name}</span>
                            <span className={`ml-auto h-2 w-2 rounded-full ${isOnline(a.last_seen_at) ? 'bg-ok' : 'bg-faint'}`} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="flex items-end gap-2">
                    <textarea
                      ref={textareaRef}
                      className="input max-h-32 resize-none"
                      rows={2}
                      placeholder="Tulis pesan… ketik @ untuk mention agent"
                      value={draft}
                      onChange={(e) => onDraftChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void send();
                        }
                      }}
                    />
                    <Btn className="shrink-0" onClick={() => void send()} disabled={sending || !draft.trim()}>
                      {sending ? 'Mengirim…' : 'Kirim'}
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
                        <Avatar name={a.name} avatar={a.avatar} size={34} />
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
                    <Avatar name={a.name} avatar={a.avatar} size={34} />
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
