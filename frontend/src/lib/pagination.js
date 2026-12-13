/**
 * Helper pagination murni untuk daftar card (Agent, MCP, Deploy).
 * File JS polos (+ pagination.d.ts) agar test jalan di Node CI,
 * sama seperti messages.js.
 *
 * paginate(items, page, perPage) -> {
 *   items: potongan halaman aktif,
 *   page: halaman aktif (1-based, di-clamp ke rentang valid),
 *   totalPages, total,
 *   start, end: rentang 1-based yang ditampilkan (0 bila kosong),
 * }
 */
export function paginate(items, page, perPage) {
  const total = items.length;
  const size = Math.max(1, Math.floor(perPage) || 1);
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
  const from = (current - 1) * size;
  const slice = items.slice(from, from + size);
  return {
    items: slice,
    page: current,
    totalPages,
    total,
    start: total === 0 ? 0 : from + 1,
    end: from + slice.length,
  };
}
