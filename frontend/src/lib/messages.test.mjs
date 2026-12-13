import assert from 'node:assert/strict';
import test from 'node:test';
import { dedupeMessages, normalizeMessage, normalizeMessages } from './messages.js';

// Regresi bug v0.2.0: pesan tampil dobel di UI karena id REST berupa
// angka dan id event WebSocket berupa string, sehingga dedup gagal.
test('normalizeMessage mengubah id angka jadi string', () => {
  const m = normalizeMessage({ id: 3, reply_to_id: 1, content: 'Hallo bro' });
  assert.equal(m.id, '3');
  assert.equal(m.reply_to_id, '1');
});

test('pesan REST (id angka) dan event WS (id string) terdedup jadi satu', () => {
  const fromRest = normalizeMessage({ id: 3, channel_id: 'general', content: 'Hallo bro' });
  const fromWs = { id: '3', channel_id: 'general', content: 'Hallo bro' };
  const list = dedupeMessages([fromRest, fromWs]);
  assert.equal(list.length, 1);
  assert.equal(list[0].content, 'Hallo bro');
});

test('normalizeMessages membuang duplikat dan mempertahankan urutan', () => {
  const list = normalizeMessages([
    { id: 1, content: 'satu' },
    { id: '2', content: 'dua' },
    { id: 2, content: 'dua duplikat' },
    { id: 3, content: 'tiga' },
  ]);
  assert.deepEqual(list.map((m) => m.id), ['1', '2', '3']);
});
