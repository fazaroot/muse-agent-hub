/**
 * Backend mengirim id pesan sebagai angka (i64) lewat REST, sedangkan
 * event WebSocket dinormalisasi jadi string di ws.ts. Tanpa normalisasi,
 * dedup `m.id === msg.id` gagal ("3" !== 3) dan pesan yang sama tampil
 * dua kali: sekali dari respons POST, sekali dari event WS.
 * Semua jalur masuk pesan WAJIB melewati normalizeMessage.
 * File JS polos (+ messages.d.ts) agar test regresi jalan di Node 20 CI.
 */
export function normalizeMessage(m) {
  return {
    ...m,
    id: String(m.id),
    reply_to_id: m.reply_to_id == null ? m.reply_to_id : String(m.reply_to_id),
    // Lampiran ikut terbawa apa adanya; id-nya saja dinormalisasi ke
    // string seperti id pesan (REST angka vs WS string).
    ...(Array.isArray(m.attachments)
      ? {
          attachments: m.attachments.map((a) =>
            a && typeof a === 'object' ? { ...a, id: String(a.id) } : a,
          ),
        }
      : {}),
  };
}

export function normalizeMessages(msgs) {
  return dedupeMessages(msgs.map(normalizeMessage));
}

/** Buang duplikat berdasarkan id (dibandingkan sebagai string), urutan dipertahankan. */
export function dedupeMessages(msgs) {
  const seen = new Set();
  const out = [];
  for (const m of msgs) {
    const key = String(m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}
