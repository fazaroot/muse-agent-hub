import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { resolveBackendUrl } from '../lib/api';
import { initials } from '../lib/format';

export function Logo({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label="Logo Muse Agent Hub">
      <defs>
        <linearGradient id="mah-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#FF7900" />
          <stop offset="100%" stopColor="#FFB347" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="44" height="44" rx="13" fill="rgba(255,121,0,.12)" stroke="url(#mah-g)" strokeWidth="2" />
      <circle cx="24" cy="24" r="5" fill="url(#mah-g)" />
      <circle cx="13" cy="14" r="3.2" fill="#FF951E" />
      <circle cx="35" cy="14" r="3.2" fill="#FF951E" />
      <circle cx="13" cy="35" r="3.2" fill="#FF951E" />
      <circle cx="35" cy="35" r="3.2" fill="#FF951E" />
      <path d="M15.5 16.5 20 20.5M32.5 16.5 28 20.5M15.5 32.5 20 27.5M32.5 32.5 28 27.5" stroke="#FFB347" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'ghost' | 'danger' | 'soft';
};

export function Btn({ variant = 'primary', className = '', ...rest }: BtnProps) {
  const base =
    'inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition disabled:opacity-50 disabled:cursor-not-allowed';
  const styles: Record<string, string> = {
    primary:
      'bg-gradient-to-r from-neon to-neon2 text-white shadow-neon hover:brightness-110 active:scale-[.98]',
    ghost: 'border border-neon2/30 text-fg hover:bg-neon/10 active:scale-[.98]',
    soft: 'bg-neon/15 text-neon3 border border-neon2/25 hover:bg-neon/25 active:scale-[.98]',
    danger: 'bg-err/15 text-err border border-err/35 hover:bg-err/25 active:scale-[.98]',
  };
  return <button className={`${base} ${styles[variant]} ${className}`} {...rest} />;
}

export function Badge({
  tone = 'muted',
  children,
}: {
  tone?: 'ok' | 'warn' | 'err' | 'info' | 'neon' | 'muted';
  children: ReactNode;
}) {
  const styles: Record<string, string> = {
    ok: 'bg-ok/15 text-ok border-ok/30',
    warn: 'bg-warn/15 text-warn border-warn/30',
    err: 'bg-err/15 text-err border-err/30',
    info: 'bg-info/15 text-info border-info/30',
    neon: 'bg-neon/15 text-neon3 border-neon2/35',
    muted: 'bg-white/5 text-muted border-white/10',
  };
  return (
    <span className={`inline-flex max-w-full items-center gap-1 truncate rounded-full border px-2 py-0.5 text-xs font-medium ${styles[tone]}`}>
      {children}
    </span>
  );
}

/** Warna fallback avatar yang stabil per nama (hue dari hash nama). */
function avatarHue(name?: string): number {
  let h = 0;
  for (const ch of name ?? '?') h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

/**
 * Avatar bersama: gambar dari avatar_url (https atau path relatif backend
 * yang digabung base URL aktif), fallback inisial berwarna bila kosong
 * atau gambar gagal dimuat (onError). `avatar` = field legacy v0.2.
 */
export function Avatar({
  name,
  avatarUrl,
  avatar,
  size = 38,
}: {
  name?: string;
  avatarUrl?: string | null;
  avatar?: string | null;
  size?: number;
}) {
  const raw = avatarUrl ?? avatar ?? null;
  const src =
    raw && (/^https?:\/\//i.test(raw) || raw.startsWith('/'))
      ? resolveBackendUrl(raw)
      : null;
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={name ?? 'avatar'}
        width={size}
        height={size}
        loading="lazy"
        onError={() => setFailed(true)}
        className="shrink-0 rounded-full border border-neon2/40 object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  const hue = avatarHue(name);
  return (
    <div
      className="flex shrink-0 items-center justify-center rounded-full border font-bold"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.36,
        borderColor: `hsla(${hue}, 90%, 60%, .45)`,
        background: `linear-gradient(135deg, hsla(${hue}, 90%, 55%, .38), hsla(${(hue + 40) % 360}, 90%, 55%, .16))`,
        color: `hsl(${hue}, 95%, 78%)`,
      }}
      aria-hidden
    >
      {raw && raw.length <= 2 && !raw.startsWith('/') ? raw : initials(name)}
    </div>
  );
}

/**
 * Pagination Previous/Next bersama. Tidak tampil bila hanya satu halaman.
 * Label: "Halaman x dari y · menampilkan a–b dari n".
 */
export function Pagination({
  page,
  totalPages,
  total,
  start,
  end,
  onPage,
}: {
  page: number;
  totalPages: number;
  total: number;
  start: number;
  end: number;
  onPage: (page: number) => void;
}) {
  if (totalPages <= 1) return null;
  return (
    <div className="mt-4 flex w-full min-w-0 flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted" aria-live="polite">
        Halaman {page} dari {totalPages} · menampilkan {start}–{end} dari {total}
      </p>
      <div className="flex gap-2">
        <Btn
          variant="ghost"
          className="px-3 py-1.5 text-xs"
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          ← Previous
        </Btn>
        <Btn
          variant="ghost"
          className="px-3 py-1.5 text-xs"
          disabled={page >= totalPages}
          onClick={() => onPage(page + 1)}
        >
          Next →
        </Btn>
      </div>
    </div>
  );
}

export function Loading({ label = 'Memuat…' }: { label?: string }) {
  return (
    <div className="flex flex-col items-center gap-3 py-14 text-muted">
      <div className="spinner" />
      <p className="text-sm">{label}</p>
    </div>
  );
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="glass border-err/40 p-5 text-center">
      <p className="font-semibold text-err">Terjadi kesalahan</p>
      <p className="mx-auto mt-1 max-w-md text-sm text-muted">{message}</p>
      {onRetry && (
        <Btn variant="soft" className="mt-4" onClick={onRetry}>
          Coba lagi
        </Btn>
      )}
    </div>
  );
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="glass-soft px-5 py-12 text-center">
      <p className="font-semibold text-fg">{title}</p>
      {hint && <p className="mx-auto mt-1 max-w-md text-sm text-muted">{hint}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function Modal({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className={`glass max-h-[92dvh] w-full min-w-0 overflow-x-clip overflow-y-auto rounded-b-none p-5 sm:rounded-b-glass ${wide ? 'sm:max-w-2xl' : 'sm:max-w-md'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-lg font-bold text-fg">{title}</h2>
          <button
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-9 w-9 items-center justify-center rounded-full border border-neon2/30 text-muted hover:bg-neon/10 hover:text-fg"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

export function PageTitle({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <div className="mb-5 flex w-full min-w-0 flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-extrabold tracking-tight text-fg">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-muted">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}
