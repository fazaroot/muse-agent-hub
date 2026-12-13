import type { Message } from './types';

/**
 * Backend mengirim id pesan sebagai angka (i64) lewat REST, sedangkan
 * event WebSocket dinormalisasi jadi string di ws.ts. Tanpa normalisasi,
 * dedup `m.id === msg.id` gagal ("3" !== 3) dan pesan yang sama tampil
 * dua kali: sekali dari respons POST, sekali dari event WS.
 * Semua jalur masuk pesan WAJIB melewati normalizeMessage.
 */
export function normalizeMessage(m: Message): Message {
  return {
    ...m,
    id: String(m.id),
    reply_to_id: m.reply_to_id == null ? m.reply_to_id : String(m.reply_to_id),
  };
}

export function normalizeMessages(msgs: Message[]): Message[] {
  return dedupeMessages(msgs.map(normalizeMessage));
}

/** Buang duplikat berdasarkan id (dibandingkan sebagai string), urutan dipertahankan. */
export function dedupeMessages(msgs: Message[]): Message[] {
  const seen = new Set<string>();
  const out: Message[] = [];
  for (const m of msgs) {
    const key = String(m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}
