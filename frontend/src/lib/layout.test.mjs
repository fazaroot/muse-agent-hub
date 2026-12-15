import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Regresi overflow horizontal di HP (screenshot POCO M6 v0.3.0):
// header mobile + card dasbor melebar keluar viewport. Test ini menjaga
// pola min-w-0/truncate/overflow-x-clip yang memperbaikinya tetap ada.
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('CSS global: overflow-x clip dan media max-width 100%', () => {
  const css = read('../index.css');
  assert.match(css, /overflow-x:\s*clip/);
  assert.match(css, /img,\s*\nvideo\s*\{\s*\n\s*max-width:\s*100%/);
  assert.match(css, /box-sizing:\s*border-box/);
});

test('Layout mobile: header dan pill status bisa menyusut (min-w-0/truncate)', () => {
  const layout = read('../components/Layout.tsx');
  assert.match(layout, /StatusPill compact/);
  assert.match(layout, /glass flex w-full min-w-0 items-center justify-between/);
  assert.match(layout, /truncate font-extrabold text-fg">Muse Agent Hub/);
  assert.match(layout, /main className="w-full min-w-0 flex-1 overflow-x-clip/);
});

test('Dasbor: grid, section, dan baris pesan terbaru min-w-0 + truncate', () => {
  const dash = read('../pages/Dashboard.tsx');
  assert.match(dash, /grid w-full min-w-0 grid-cols-2/);
  assert.match(dash, /section className="glass min-w-0 p-4"/);
  assert.match(dash, /flex w-full min-w-0 items-center gap-2\.5/);
  assert.match(dash, /block truncate text-sm text-fg/);
  assert.match(dash, /shrink-0 whitespace-nowrap text-xs text-faint/);
});

test('Halaman grid lain: container dan card min-w-0', () => {
  for (const page of ['Agents', 'Mcp', 'Tasks', 'Deploy', 'Settings']) {
    const src = read(`../pages/${page}.tsx`);
    assert.match(src, /grid w-full min-w-0/, `${page} grid harus min-w-0`);
    assert.match(src, /glass[^"]*min-w-0/, `${page} card harus min-w-0`);
  }
  const channels = read('../pages/Channels.tsx');
  assert.match(channels, /grid w-full min-w-0 gap-4 lg:grid-cols/);
  assert.match(channels, /overflow-x-clip overflow-y-auto/);
});

test('Pengaturan v0.4.0: kartu 3 rumah server min-w-0, alamat break-all', () => {
  const settings = read('../pages/Settings.tsx');
  assert.match(settings, /grid w-full min-w-0 gap-3 sm:grid-cols-3/);
  assert.match(settings, /min-w-0 rounded-2xl border p-4 text-left/);
  assert.match(settings, /mt-2 block break-all text-xs text-neon3/);
  // Form per rumah + hasil tes tidak boleh melebar di 360/390px.
  assert.match(settings, /glass min-w-0 mt-5 space-y-4 p-5/);
  assert.match(settings, /min-w-0 rounded-xl border p-3/);
});

test('Pengaturan v0.5.0: Health Center dan Backup & Migrasi min-w-0', () => {
  const settings = read('../pages/Settings.tsx');
  assert.match(settings, /Health Center 3 Rumah/);
  assert.match(settings, /Backup & Migrasi Antar Rumah/);
  assert.match(settings, /grid w-full min-w-0 gap-3/);
  assert.match(settings, /grid grid-cols-2 gap-2 sm:grid-cols-4/);
  assert.match(settings, /break-all text-sm leading-relaxed text-muted/);
  assert.match(settings, /1\. Preview import/);
  assert.match(settings, /2\. Unduh rollback rumah ini/);
  assert.match(settings, /3\. Import gabung/);
});
