import assert from 'node:assert/strict';
import test from 'node:test';
import { paginate } from './pagination.js';

const items = Array.from({ length: 13 }, (_, i) => i + 1);

test('paginate memotong halaman dan menghitung rentang', () => {
  const p1 = paginate(items, 1, 6);
  assert.deepEqual(p1.items, [1, 2, 3, 4, 5, 6]);
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.start, 1);
  assert.equal(p1.end, 6);

  const p3 = paginate(items, 3, 6);
  assert.deepEqual(p3.items, [13]);
  assert.equal(p3.start, 13);
  assert.equal(p3.end, 13);
  assert.equal(p3.total, 13);
});

test('paginate meng-clamp halaman di luar rentang', () => {
  assert.equal(paginate(items, 99, 6).page, 3);
  assert.equal(paginate(items, 0, 6).page, 1);
  assert.equal(paginate(items, -2, 6).page, 1);
});

test('paginate daftar kosong dan pas satu halaman', () => {
  const empty = paginate([], 1, 6);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.totalPages, 1);
  assert.equal(empty.start, 0);
  assert.equal(empty.end, 0);

  const exact = paginate([1, 2, 3, 4], 1, 4);
  assert.equal(exact.totalPages, 1);
  assert.equal(exact.end, 4);
});
