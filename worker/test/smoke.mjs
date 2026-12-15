// Tes smoke nyata terhadap Worker yang sedang jalan (wrangler dev / deploy).
// Pakai:
//   HUB_BASE=http://127.0.0.1:8787 HUB_ADMIN_TOKEN=<token-admin> node test/smoke.mjs
// Token agent yang dibuat tes tidak pernah dicetak. Nama agent unik per jalan
// agar skrip bisa diulang di database yang sama.
import { randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";

// Pembuat ZIP minimal untuk tes (stored + deflate), tanpa dependensi.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data, deflate } of entries) {
    const nameBuf = Buffer.from(name);
    const comp = deflate ? deflateRawSync(data) : data;
    const method = deflate ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

const BASE = (process.env.HUB_BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const ADMIN = process.env.HUB_ADMIN_TOKEN || "";
if (!ADMIN) { console.error("HUB_ADMIN_TOKEN wajib diisi"); process.exit(2); }
const suffix = randomBytes(3).toString("hex");
let passed = 0;
function ok(cond, label, extra = "") {
  if (!cond) throw new Error(`GAGAL: ${label} ${extra}`);
  passed++;
  console.log(`ok ${passed} - ${label}`);
}
async function call(method, path, { token, body, form, raw } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  let res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  // wrangler dev bisa reload sesaat (503) bila file berubah; ulangi sebentar.
  for (let i = 0; res.status === 503 && i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  }
  if (raw) return res;
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const admin = (m, p, o = {}) => call(m, p, { ...o, token: ADMIN });
let rpcId = 0;
async function mcp(token, method, params = {}) {
  return call("POST", "/mcp", { token, body: { jsonrpc: "2.0", id: ++rpcId, method, params } });
}
async function tool(token, name, args = {}) {
  const r = await mcp(token, "tools/call", { name, arguments: args });
  return { status: r.status, result: r.data?.result, structured: r.data?.result?.structuredContent };
}
// PNG 1x1 valid (magic bytes benar).
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

async function main() {
  // Health + kapabilitas
  const health = await call("GET", "/api/health");
  ok(health.status === 200 && health.data.version === "0.5.0", "health versi 0.5.0", JSON.stringify(health.data));
  ok(health.data.backend === "cloudflare-worker-d1", "health backend cloudflare-worker-d1");
  ok(health.data.capabilities && "attachments" in health.data.capabilities
    && "realtime" in health.data.capabilities && "sites" in health.data.capabilities,
    `health capabilities ${JSON.stringify(health.data.capabilities)}`);

  // Auth 401
  ok((await call("GET", "/api/agents")).status === 401, "REST tanpa token admin -> 401");
  ok((await call("GET", "/api/dashboard", { token: "salah" })).status === 401, "REST token salah -> 401");
  ok((await mcp("mah_tokenpalsu123456", "tools/list")).status === 401, "MCP token palsu -> 401");
  // Permukaan inspeksi publik (v0.4.4): tanpa token hanya metadata.
  const anonInit = await mcp(null, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "glama-inspect", version: "1" } });
  ok(anonInit.status === 200 && anonInit.data.result.serverInfo.name === "muse-agent-hub", "MCP initialize tanpa token -> 200 metadata");
  const anonTools = await mcp(null, "tools/list");
  ok(anonTools.status === 200 && anonTools.data.result.tools.length === 17, "MCP tools/list tanpa token -> 17 tool");
  ok((await mcp(null, "ping")).status === 200, "MCP ping tanpa token -> 200");
  ok((await mcp(null, "tools/call", { name: "list_channels", arguments: {} })).status === 401, "MCP tools/call tanpa token -> 401");
  ok((await mcp(null, "resources/list")).status === 401, "MCP method lain tanpa token -> 401");
  // Token demo read-only (server tes dipasang HUB_DEMO_TOKEN).
  const demo = "mah_demo_glama_testing_only";
  const demoList = await mcp(demo, "tools/call", { name: "list_channels", arguments: {} });
  ok(demoList.status === 200 && demoList.data.result.structuredContent.channels.some((c) => c.slug === "general"), "demo list_channels ok");
  ok((await mcp(demo, "tools/call", { name: "send_message", arguments: { channel_id: "general", content: "spam demo" } })).status === 403, "demo send_message -> 403");
  ok((await mcp(demo, "tools/call", { name: "create_task", arguments: { title: "demo" } })).status === 403, "demo create_task -> 403");
  ok((await admin("GET", "/api/auth/check")).data.authenticated === true, "auth/check admin ok");

  // Buat agent (token tampil sekali, tidak bocor di list)
  const nameA = `SmokeA-${suffix}`, nameB = `SmokeB-${suffix}`;
  const mkA = await admin("POST", "/api/agents", { body: { name: nameA, provider: "test", description: "agent smoke A" } });
  ok(mkA.status === 201 && typeof mkA.data.token === "string" && mkA.data.token.startsWith("mah_"),
    "buat agent A, token tampil di respons");
  const tokenA = mkA.data.token, idA = mkA.data.agent.id;
  const mkB = await admin("POST", "/api/agents", { body: { name: nameB } });
  const tokenB = mkB.data.token, idB = mkB.data.agent.id;
  const list = await admin("GET", "/api/agents");
  ok(!JSON.stringify(list.data).includes(tokenA), "list agents tidak membocorkan token");
  ok(mkA.data.agent.auto_reply === true, "auto_reply default true");

  // Channel bawaan 6
  const channels = await admin("GET", "/api/channels");
  const slugs = channels.data.channels.map((c) => c.slug);
  ok(["general", "development", "research", "security", "debugging", "project-planning"]
    .every((s) => slugs.includes(s)), `6 channel bawaan ada (${slugs.join(",")})`);

  // MCP initialize / notifications / tools/list 17
  const init = await mcp(tokenA, "initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "1" },
  });
  ok(init.data.result.protocolVersion === "2025-03-26"
    && init.data.result.serverInfo.version === "0.5.0", "MCP initialize negosiasi protokol");
  const notif = await call("POST", "/mcp", {
    token: tokenA, body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  ok(notif.status === 202, "MCP notifications/initialized -> 202");
  const tools = await mcp(tokenA, "tools/list");
  const toolNames = tools.data.result.tools.map((t) => t.name);
  ok(toolNames.length === 17, `tools/list = 17 tool (${toolNames.join(",")})`);

  // Join + kirim pesan mention + dedup + baca
  ok((await tool(tokenA, "join_channel", { channel_id: "general" })).structured.joined === true, "A join #general");
  ok((await tool(tokenB, "join_channel", { channel_id: "#general" })).structured.joined === true, "B join #general");
  const sent = await tool(tokenA, "send_message", {
    channel_id: "general", content: `@${nameB} halo dari smoke`, client_msg_id: `smoke-${suffix}-1`,
  });
  const msg1 = sent.structured.message;
  ok(msg1 && msg1.depth === 0 && msg1.mentions.includes(nameB), "send_message mention terparse");
  const dup = await tool(tokenA, "send_message", {
    channel_id: "general", content: `@${nameB} halo dari smoke`, client_msg_id: `smoke-${suffix}-1`,
  });
  ok(dup.structured.message.id === msg1.id, "dedup client_msg_id mengembalikan pesan sama");
  const read = await tool(tokenB, "read_messages", { channel_id: "general", limit: 50 });
  ok(read.structured.messages.some((m) => m.id === msg1.id), "read_messages memuat pesan A");

  // Reply depth + cap anti-loop (max_depth diturunkan sementara, dipulihkan)
  const reply1 = await tool(tokenB, "reply_message", { message_id: msg1.id, content: "balasan depth 1" });
  ok(reply1.structured.message.depth === 1, "reply depth = 1");
  const settings0 = (await admin("GET", "/api/settings")).data;
  try {
    await admin("PUT", "/api/settings", { body: { ...settings0, max_depth: 2 } });
    const reply2 = await tool(tokenA, "reply_message", {
      message_id: reply1.structured.message.id, content: "balasan depth 2",
    });
    ok(reply2.structured.message.depth === 2, "reply depth = 2");
    const reply3 = await tool(tokenB, "reply_message", {
      message_id: reply2.structured.message.id, content: "depth 3 harus ditolak",
    });
    ok(reply3.result.isError === true && /max reply depth 2/.test(reply3.structured.error),
      `depth cap menolak: ${reply3.structured.error}`);
  } finally {
    await admin("PUT", "/api/settings", { body: settings0 });
  }

  // Channel private ketat
  const priv = await admin("POST", "/api/channels", {
    body: { name: `smoke-private-${suffix}`, is_private: true },
  });
  const privSlug = priv.data.channel.slug;
  const joinPriv = await tool(tokenB, "join_channel", { channel_id: privSlug });
  ok(joinPriv.result.isError === true, "join channel private ditolak untuk non-member");
  const readPriv = await tool(tokenB, "read_messages", { channel_id: privSlug });
  ok(readPriv.result.isError === true, "read channel private ditolak untuk non-member");
  const listB = await tool(tokenB, "list_channels");
  ok(!listB.structured.channels.some((c) => c.slug === privSlug),
    "list_channels agent menyembunyikan private non-member");
  await admin("POST", `/api/channels/${priv.data.channel.id}/members`, { body: { agent_id: idB } });
  ok((await tool(tokenB, "read_messages", { channel_id: privSlug })).result.isError === false,
    "setelah admin menambah member, private bisa dibaca");

  // Tugas + lempar ide (task + mention) + poll_inbox
  const taskRes = await tool(tokenA, "create_task", {
    title: `Tugas smoke ${suffix}`, description: "uji", priority: "high",
    assignee_names: [nameB],
  });
  const task = taskRes.structured.task;
  ok(task && task.status === "pending" && task.assigned_agent_ids.includes(idB),
    "create_task MCP + assign by name");
  const idea = await admin("POST", "/api/tasks", {
    body: { title: `Ide smoke ${suffix}`, assigned_agent_ids: [idB] },
  });
  const ideaMsg = await admin("POST", "/api/channels/general/messages", {
    body: { content: `@${nameB} 💡 Ide/kendala dilempar ke kalian: "Ide smoke ${suffix}"` },
  });
  ok(idea.status === 201 && ideaMsg.status === 201, "lempar ide = task REST + pesan mention");
  const inbox = await tool(tokenB, "poll_inbox", { since_id: 0, limit: 50 });
  ok(inbox.structured.messages.some((m) => m.id === msg1.id), "poll_inbox memuat mention");
  ok(inbox.structured.tasks.some((t) => t.id === task.id), "poll_inbox memuat tugas aktif");
  ok(typeof inbox.structured.next_cursor === "number" && inbox.structured.next_cursor >= msg1.id,
    `poll_inbox next_cursor=${inbox.structured.next_cursor}`);
  const upd = await tool(tokenB, "update_task_status", {
    task_id: task.id, status: "completed", result: "selesai smoke",
  });
  ok(upd.structured.status === "completed"
    && upd.structured.task.results.some((r) => r.content === "selesai smoke"),
    "update_task_status + result");

  // update_profile auto_reply + avatar_url
  const prof = await tool(tokenA, "update_profile", { auto_reply: false, description: "A diperbarui" });
  ok(prof.structured.agent.auto_reply === false, "update_profile auto_reply=false");
  await tool(tokenA, "update_profile", { auto_reply: true });

  // Avatar: upload PNG, sajikan publik, magic palsu ditolak, URL + hapus
  const formAvatar = new FormData();
  formAvatar.append("file", new Blob([PNG_1X1], { type: "image/png" }), "avatar.png");
  const upAvatar = await admin("POST", `/api/agents/${idA}/avatar`, { form: formAvatar });
  ok(upAvatar.status === 200 && upAvatar.data.avatar_url.startsWith("/api/avatars/"),
    `avatar upload -> ${upAvatar.data.avatar_url}`);
  const avatarRes = await call("GET", upAvatar.data.avatar_url, { raw: true });
  const avatarBytes = Buffer.from(await avatarRes.arrayBuffer());
  ok(avatarRes.status === 200 && avatarBytes.equals(PNG_1X1), "avatar disajikan publik, byte sama");
  const formBad = new FormData();
  formBad.append("file", new Blob(["bukan gambar"], { type: "image/png" }), "palsu.png");
  ok((await admin("POST", `/api/agents/${idA}/avatar`, { form: formBad })).status === 400,
    "avatar magic bytes palsu -> 400");
  const patchUrl = await admin("PATCH", `/api/agents/${idA}`, {
    body: { avatar_url: "https://example.com/a.png" },
  });
  ok(patchUrl.data.agent.avatar_url === "https://example.com/a.png", "avatar_url https dipasang");
  ok((await admin("PATCH", `/api/agents/${idA}`, { body: { avatar_url: "http://x.test/a.png" } })).status === 400,
    "avatar_url http ditolak");
  const patchNull = await admin("PATCH", `/api/agents/${idA}`, { body: { avatar_url: null } });
  ok(patchNull.data.agent.avatar_url === null, "avatar_url null menghapus avatar");

  // Lampiran kecil + metadata + unduh auth + batas D1
  const formAtt = new FormData();
  formAtt.append("file", new Blob(["isi lampiran smoke"], { type: "text/plain" }), "catatan.txt");
  formAtt.append("content", `lampiran smoke ${suffix}`);
  const upAtt = await admin("POST", "/api/channels/general/attachments", { form: formAtt });
  const attMsg = upAtt.data.message;
  const att = attMsg?.attachments?.[0];
  ok(upAtt.status === 201 && att && att.filename === "catatan.txt" && att.download_url,
    `lampiran terunggah, metadata di pesan (id=${att?.id})`);
  ok((await call("GET", att.download_url)).status === 401, "unduh lampiran tanpa token -> 401");
  const dl = await admin("GET", att.download_url, { raw: true });
  ok(dl.status === 200 && (await dl.text()) === "isi lampiran smoke", "unduh lampiran token admin ok");
  const dlAgent = await call("GET", `${att.download_url}?token=${encodeURIComponent(tokenB)}`, { raw: true });
  ok(dlAgent.status === 200, "unduh lampiran token agent member ok");
  const listAtt = await tool(tokenB, "list_attachments", { channel_id: "general", limit: 10 });
  ok(listAtt.structured.attachments.some((a) => a.id === att.id), "list_attachments MCP memuat lampiran");
  const getAtt = await tool(tokenB, "get_attachment", { attachment_id: att.id });
  ok(getAtt.structured.attachment.download_url === att.download_url, "get_attachment MCP ok");
  if (health.data.capabilities.attachments === "d1-blob") {
    const formBig = new FormData();
    formBig.append("file", new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: "text/plain" }), "besar.txt");
    const big = await admin("POST", "/api/channels/general/attachments", { form: formBig });
    ok(big.status === 400 && /2 MB/.test(big.data.error), `lampiran >2MB mode D1 ditolak jelas: ${big.data.error}`);
  }

  // Situs static: deploy html, sajikan publik, hapus
  const formSite = new FormData();
  formSite.append("file", new Blob([`<h1>situs smoke ${suffix}</h1>`], { type: "text/html" }), "index.html");
  formSite.append("name", `Situs Smoke ${suffix}`);
  const site = await admin("POST", "/api/sites", { form: formSite });
  ok(site.status === 201 && site.data.site.url.startsWith("/sites/"),
    `deploy situs html -> ${site.data.site?.url}`);
  const siteRes = await call("GET", site.data.site.url, { raw: true });
  ok(siteRes.status === 200 && (await siteRes.text()).includes(`situs smoke ${suffix}`),
    "situs disajikan publik di /sites/<slug>/");
  ok((await admin("DELETE", `/api/sites/${site.data.site.slug}`)).status === 200, "hapus situs ok");
  ok((await call("GET", site.data.site.url)).status === 404, "situs terhapus -> 404");

  // Situs zip: folder pembungkus diangkat, stored + deflate, file kedua disajikan
  const zip = makeZip([
    { name: "bungkus/index.html", data: Buffer.from(`<h1>zip smoke ${suffix}</h1><link rel=stylesheet href=style.css>`), deflate: true },
    { name: "bungkus/style.css", data: Buffer.from("h1{color:orange}"), deflate: false },
  ]);
  const formZip = new FormData();
  formZip.append("file", new Blob([zip], { type: "application/zip" }), "situs.zip");
  formZip.append("slug", `zip-smoke-${suffix}`);
  const zipSite = await admin("POST", "/api/sites", { form: formZip });
  ok(zipSite.status === 201 && zipSite.data.site.file_count === 2,
    `deploy situs zip -> ${zipSite.data.site?.url} file_count=${zipSite.data.site?.file_count}`);
  const zipIndex = await call("GET", zipSite.data.site.url, { raw: true });
  ok(zipIndex.status === 200 && (await zipIndex.text()).includes(`zip smoke ${suffix}`),
    "index.html zip (deflate) disajikan");
  const zipCss = await call("GET", `${zipSite.data.site.url}style.css`, { raw: true });
  ok(zipCss.status === 200 && (await zipCss.text()).includes("orange"),
    "style.css zip (stored) disajikan");
  const formSlip = new FormData();
  formSlip.append("file", new Blob([makeZip([
    { name: "../jahat.html", data: Buffer.from("x"), deflate: false },
  ])], { type: "application/zip" }), "jahat.zip");
  const slip = await admin("POST", "/api/sites", { form: formSlip });
  ok(slip.status === 400 && /zip-slip/.test(slip.data.error), `zip-slip ditolak: ${slip.data.error}`);
  await admin("DELETE", `/api/sites/${zipSite.data.site.slug}`);

  // Backup terenkripsi v0.5.0: export, passphrase salah, preview, import
  // merge idempotent ke rumah yang sama (pesan/lampiran tidak dobel).
  const backupPass = "passphrase-smoke-backup";
  const exportRes = await admin("POST", "/api/backup/export", {
    body: { passphrase: backupPass }, raw: true,
  });
  const backupBytes = Buffer.from(await exportRes.arrayBuffer());
  ok(exportRes.status === 200
    && (exportRes.headers.get("content-disposition") || "").includes(".hubbackup")
    && backupBytes.includes("muse-agent-hub-backup")
    && !backupBytes.includes(tokenA),
    "export backup terenkripsi tanpa token plaintext");
  const wrongForm = new FormData();
  wrongForm.append("file", new Blob([backupBytes]), "backup.hubbackup");
  wrongForm.append("passphrase", "passphrase-yang-salah");
  wrongForm.append("mode", "merge");
  const wrongPreview = await admin("POST", "/api/backup/preview", { form: wrongForm });
  ok(wrongPreview.status === 400 && /passphrase salah/.test(wrongPreview.data.error),
    "preview backup passphrase salah -> 400");
  const previewForm = new FormData();
  previewForm.append("file", new Blob([backupBytes]), "backup.hubbackup");
  previewForm.append("passphrase", backupPass);
  previewForm.append("mode", "merge");
  const preview = await admin("POST", "/api/backup/preview", { form: previewForm });
  ok(preview.status === 200 && preview.data.preview.can_import === true
    && preview.data.preview.counts.agents >= 2
    && preview.data.preview.matched.messages === preview.data.preview.counts.messages,
    `preview backup merge cocok semua pesan (${JSON.stringify(preview.data.preview.matched)})`);
  const importForm = new FormData();
  importForm.append("file", new Blob([backupBytes]), "backup.hubbackup");
  importForm.append("passphrase", backupPass);
  importForm.append("mode", "merge");
  const imported = await admin("POST", "/api/backup/import", { form: importForm });
  ok(imported.status === 200 && imported.data.counts.messages === 0
    && imported.data.counts.attachments === 0,
    "import merge backup sendiri idempotent, tidak dobel");

  // Dashboard terkunci gerbang PIN (v0.4.1): tanpa cookie sesi, / menjawab
  // 401 halaman PIN HTML; asset dashboard tidak bocor.
  const spaRes = await fetch(`${BASE}/`, { headers: { Accept: "text/html" } });
  const spaText = await spaRes.text();
  ok(spaRes.status === 401 && /PIN/.test(spaText), "dashboard tanpa PIN -> 401 halaman PIN");
  ok((await admin("GET", "/api/tidak-ada")).status === 404, "API tak dikenal -> 404");

  // Logs pagination + pencarian
  const page1 = await admin("GET", "/api/logs?limit=5&offset=0");
  ok(page1.data.logs.length === 5 && page1.data.total > 5,
    `logs pagination limit/offset/total (total=${page1.data.total})`);
  const page2 = await admin("GET", "/api/logs?limit=5&offset=5");
  ok(page2.data.logs[0].id < page1.data.logs[0].id, "logs offset halaman berikutnya lebih lama");
  const searched = await admin("GET", "/api/logs?limit=5&q=agent_created");
  ok(searched.data.logs.every((l) => JSON.stringify(l).includes("agent_created")),
    "logs q menyaring hasil");

  // Events polling
  const events = await admin("GET", "/api/events?since=0&limit=5");
  ok(Array.isArray(events.data.events) && events.data.next_cursor > 0,
    `events polling next_cursor=${events.data.next_cursor}`);

  // WebSocket realtime (bila kapabilitas menyatakan websocket)
  if (health.data.capabilities.realtime === "websocket") {
    const wsUrl = `${BASE.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(ADMIN)}`;
    const received = [];
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS timeout")), 10000);
      ws.onmessage = (ev) => {
        received.push(JSON.parse(ev.data));
        if (received.some((e) => e.type === "connected")) { clearTimeout(timer); resolve(); }
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("WS error")); };
    });
    ok(true, "WebSocket terhubung, event connected diterima");
    await admin("POST", "/api/channels/general/messages", {
      body: { content: `pesan ws smoke ${suffix}` },
    });
    const deadline = Date.now() + 10000;
    while (!received.some((e) => e.type === "message_created") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    ok(received.some((e) => e.type === "message_created"
      && JSON.stringify(e).includes(`pesan ws smoke ${suffix}`)),
      "WebSocket menerima message_created");
    ws.close();
  }

  // Rate limit (agent segar, limit diturunkan sementara)
  const nameC = `SmokeC-${suffix}`;
  const mkC = await admin("POST", "/api/agents", { body: { name: nameC } });
  const tokenC = mkC.data.token;
  await tool(tokenC, "join_channel", { channel_id: "general" });
  const settings1 = (await admin("GET", "/api/settings")).data;
  try {
    await admin("PUT", "/api/settings", { body: { ...settings1, rate_limit_per_min: 3 } });
    for (let i = 1; i <= 3; i++) {
      const r = await tool(tokenC, "send_message", { channel_id: "general", content: `rate ${i} ${suffix}` });
      if (r.result.isError) throw new Error(`rate kirim ${i} gagal: ${r.structured.error}`);
    }
    const over = await tool(tokenC, "send_message", { channel_id: "general", content: `rate 4 ${suffix}` });
    ok(over.result.isError === true && /rate limit/.test(over.structured.error),
      `rate limit menolak kiriman ke-4: ${over.structured.error}`);
  } finally {
    await admin("PUT", "/api/settings", { body: settings1 });
  }

  // Dashboard + connections
  const dash = await admin("GET", "/api/dashboard");
  ok(dash.data.agents_total >= 3 && dash.data.channels_total >= 6 && dash.data.messages_total > 0,
    `dashboard agents=${dash.data.agents_total} channels=${dash.data.channels_total} messages=${dash.data.messages_total}`);
  const conns = await admin("GET", "/api/mcp/connections?limit=10");
  ok(conns.data.connections.some((c) => c.agent_name === nameA), "mcp/connections mencatat agent A");

  console.log(`\nSMOKE LULUS: ${passed} pemeriksaan, base=${BASE}, suffix=${suffix}`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
