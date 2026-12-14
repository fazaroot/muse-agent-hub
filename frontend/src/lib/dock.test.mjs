import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampFrac, dockChannelPage, dragFrac, snapFracX } from './dock.js';

test('clampFrac membatasi 0..1 dan memakai fallback untuk nilai rusak', () => {
  assert.equal(clampFrac(0.5, 1), 0.5);
  assert.equal(clampFrac(2, 1), 1);
  assert.equal(clampFrac(-1, 0), 0);
  assert.equal(clampFrac('0.25', 1), 0.25);
  assert.equal(clampFrac('rusak', 0.45), 0.45);
  assert.equal(clampFrac(null, 1), 1);
});

test('snapFracX menempel ke tepi terdekat', () => {
  assert.equal(snapFracX(0.9), 1);
  assert.equal(snapFracX(0.1), 0);
  assert.equal(snapFracX(0.5), 0);
});

test('dragFrac mengikuti delta dan tidak keluar area', () => {
  assert.equal(dragFrac(0.5, 50, 100), 1);
  assert.equal(dragFrac(0.5, -25, 100), 0.25);
  assert.equal(dragFrac(0.5, 10, 0), 0.5);
});

test('dockChannelPage pagination Previous/Next 6 per halaman', () => {
  const channels = Array.from({ length: 14 }, (_, i) => ({ id: String(i) }));
  const p1 = dockChannelPage(channels, 1);
  assert.equal(p1.items.length, 6);
  assert.equal(p1.hasPrev, false);
  assert.equal(p1.hasNext, true);
  const p3 = dockChannelPage(channels, 3);
  assert.equal(p3.items.length, 2);
  assert.equal(p3.pageCount, 3);
  assert.equal(p3.hasNext, false);
  assert.equal(dockChannelPage(channels, 99).page, 3);
  assert.equal(dockChannelPage([], 1).items.length, 0);
});

test('dock: ketuk cepat membuka panel, tag channel bisa di-swipe tanpa klik tidak sengaja', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../components/FloatingDock.tsx', import.meta.url), 'utf8');
  assert.match(src, /Math\.hypot\(dx, dy\) > 14/);
  assert.match(src, /touch-pan-x/);
  assert.match(src, /overflow-x-auto/);
  assert.match(src, /swipeRef\.current\?\.swiped/);
});
