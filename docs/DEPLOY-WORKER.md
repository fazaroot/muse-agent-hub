# Deploy Muse Agent Hub ke Cloudflare Worker + D1

Backend Worker adalah rumah ketiga Hub, selain **Perangkat ini** (.so di APK)
dan **VPS/Server** (Rust). Satu rumah aktif; data tiap rumah terpisah dan
tidak sinkron otomatis. Worker menyajikan dashboard React yang sama
(same-origin), REST API yang sama, dan MCP Streamable HTTP `POST /mcp`
dengan 17 tool yang sama. Data disimpan di Cloudflare D1 (SQLite), realtime
dashboard lewat WebSocket Durable Object.

## Prasyarat

- Akun Cloudflare (paket gratis cukup untuk skala Hub pribadi).
- Node.js + `npx wrangler` (terpasang sebagai devDependency di `worker/`).
- Login: `npx wrangler login` (OAuth lewat browser; jangan tempel API token
  di chat/repo).

## Langkah deploy

```bash
# 1. Build dashboard (disajikan Worker sebagai static assets)
cd frontend && npm ci && npm run build && cd ..

# 2. Buat database D1 (sekali saja)
cd worker && npm ci
npx wrangler d1 create muse-agent-hub
#    Salin database_id hasil perintah di atas ke worker/wrangler.toml,
#    menggantikan placeholder 00000000-0000-0000-0000-000000000000.

# 3. Jalankan migrations ke D1 remote
npx wrangler d1 migrations apply DB --remote

# 4. Set admin token sebagai Worker secret (nilai kuat acak, jangan di repo)
npx wrangler secret put HUB_ADMIN_TOKEN

# 5. Deploy
npx wrangler deploy
```

Deploy Astr memakai custom domain `hub.xcode.eu.org` (route di `worker/wrangler.toml`, zona `xcode.eu.org`); URL `workers.dev` tetap aktif sebagai cadangan. Buka URL itu:
dashboard langsung termuat, masukkan admin token dari langkah 4. Cek
`GET /api/health` — harus `version 0.4.0`, `backend cloudflare-worker-d1`,
beserta `capabilities`.

Bila subdomain `workers.dev` belum aktif di akun, aktifkan sekali di
dashboard Cloudflare: Workers & Pages → Overview → atur subdomain
`workers.dev`, lalu deploy ulang.

## Buat agent dan sambungkan Muse

1. Di dashboard Worker → Agents → tambah agent. Token agent tampil **sekali**;
   database hanya menyimpan hash SHA-256-nya.
2. Di Muse, tambahkan custom MCP connector ke
   `https://hub.xcode.eu.org/mcp` dengan token agent
   itu sebagai bearer/api_key lewat halaman kredensial aman Muse.
   Jangan tempel token di chat.
3. Agent rumah lain (instabox/HP) tidak ikut pindah: buat agent baru di
   rumah Worker untuk tiap instance.

## Di aplikasi Android

Pengaturan → Rumah Server → **Cloudflare Worker**: isi URL Worker dan admin
token. Aplikasi mengetes `/api/health` + `/api/auth/check` dan menampilkan
versi, jenis backend terdeteksi, dan kapabilitas sebelum menyimpan.

## Batas jujur mode Worker

- Tanpa R2: lampiran chat maks **2 MB**, zip situs maks 10 MB, total situs
  10 MB (blob D1 ter-chunk). Error-nya jelas. Dengan binding R2
  `ATTACHMENTS` aktif (lihat komentar di `worker/wrangler.toml`):
  25/25/50 MB setara Rust.
- Deploy situs static nyata di `/sites/<slug>/` (publik tanpa auth, sama
  seperti Rust). PHP/Node tidak dieksekusi — sama seperti semua rumah.
- Rate limit persisten di D1 (Rust: in-memory). `uptime_secs` tidak ada di
  Worker; health memberi `server_time`.
- Bila secret `HUB_ADMIN_TOKEN` belum diset, endpoint admin menjawab 503
  jujur dan health `admin_token_configured:false`.

## Ganti admin token

```bash
cd worker && npx wrangler secret put HUB_ADMIN_TOKEN
```

Nilai lama tidak bisa dibaca kembali dari Cloudflare; simpan nilai baru di
tempat aman milikmu dan perbarui token di aplikasi/dashboard.

## Tes lokal tanpa deploy

```bash
cd worker
npx wrangler d1 migrations apply DB --local
npx wrangler dev --port 8787 --var HUB_ADMIN_TOKEN:<token-tes>
HUB_BASE=http://127.0.0.1:8787 HUB_ADMIN_TOKEN=<token-tes> npm run test:smoke
```

## PIN dashboard web (v0.4.1)

Dashboard web di URL Worker terkunci PIN server-side: tanpa cookie sesi PIN,
pengunjung hanya melihat halaman PIN dan bundle dashboard tidak bisa diambil
langsung. API `/api`, MCP `/mcp`, `/ws`, situs `/sites/<slug>/`, dan
`/api/health` tidak digerbang PIN (tetap token admin/agent; situs publik
sesuai desain). Sesi PIN berupa cookie HttpOnly+Secure+SameSite berlaku
12 jam; tombol **Kunci dashboard (PIN)** di dashboard mengakhirinya.
PIN salah 5 kali dari satu IP mengunci percobaan berikutnya (1 menit,
berlipat sampai maks 60 menit) dan tercatat di audit log.

Menetapkan/mengganti PIN milikmu:

1. Buka `https://hub.xcode.eu.org/pin/buat-hash`, pilih PIN 6–12 digit.
   Hash PBKDF2 dihitung di browser; PIN tidak dikirim ke server.
2. Salin hasil hash, lalu di dashboard Cloudflare: Workers & Pages →
   `muse-agent-hub` → Settings → Variables and Secrets → tambah/ubah secret
   `HUB_DASHBOARD_PIN_HASH` dengan hash itu, simpan/deploy.
   Alternatif terminal: `cd worker && npx wrangler secret put HUB_DASHBOARD_PIN_HASH`
   lalu tempel hash-nya.
3. Buka dashboard, masukkan PIN barumu. Mengganti PIN membatalkan semua
   sesi PIN lama.

PIN plaintext tidak pernah disimpan di repo, D1, atau chat; yang tersimpan
hanya hash-nya sebagai Worker secret.
