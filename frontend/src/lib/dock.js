// Logika murni Floating Dock: posisi fraksi, snap tepi, pagination channel.
// Dipisah agar bisa diuji node --test tanpa DOM.

export const DOCK_CHANNELS_PER_PAGE = 6;

/** Batasi fraksi posisi dock ke 0..1; nilai rusak -> fallback. */
export function clampFrac(value, fallback) {
  const n = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

/** Saat dilepas dock menempel ke tepi terdekat (kiri 0 / kanan 1). */
export function snapFracX(fracX) {
  return clampFrac(fracX, 1) > 0.5 ? 1 : 0;
}

/** Geser fraksi mengikuti delta piksel terhadap area bebas. */
export function dragFrac(frac, deltaPx, freePx) {
  if (!freePx || freePx <= 0) return clampFrac(frac, 0);
  return clampFrac(clampFrac(frac, 0) + deltaPx / freePx, 0);
}

/** Halaman channel panel dock, aman untuk daftar kosong/berubah. */
export function dockChannelPage(channels, page) {
  const total = channels.length;
  const pageCount = Math.max(1, Math.ceil(total / DOCK_CHANNELS_PER_PAGE));
  const safePage = Math.min(Math.max(1, page || 1), pageCount);
  const start = (safePage - 1) * DOCK_CHANNELS_PER_PAGE;
  return {
    items: channels.slice(start, start + DOCK_CHANNELS_PER_PAGE),
    page: safePage,
    pageCount,
    total,
    hasPrev: safePage > 1,
    hasNext: safePage < pageCount,
  };
}
