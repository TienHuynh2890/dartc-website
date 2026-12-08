#!/usr/bin/env node
'use strict';

/*
 * dartc-website — static web server chạy trên Linux, macOS và Windows.
 *
 * - Phục vụ thư mục HTML được chọn bởi lệnh `dartc-website run <thư-mục>`
 *   (lưu trong .site-root; mặc định là ./public).
 * - Đếm người ra vào: lượt xem, khách, số người đang xem.
 * - Tự chèn badge thống kê vào mọi trang HTML.
 * - Không dùng dependency ngoài.
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { defaultStateDir } = require('./lib/config');
const { createAdmin } = require('./lib/admin');
const { createEsp32 } = require('./lib/esp32');
const { createEsp32Wifi } = require('./lib/esp32-wifi');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8080);
const APP_DIR = __dirname;
const DEFAULT_ROOT = path.join(APP_DIR, 'public');
const STATE_DIR = defaultStateDir();
const STATE_FILE = path.join(STATE_DIR, 'visits.json');
const LIVE_WINDOW_MS = 75 * 1000;
const MAX_UNIQUES = 5000;
const RECENT_LIMIT = 30;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
};

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function resolveRoot() {
  const fromEnv = process.env.SITE_ROOT;
  if (fromEnv && fromEnv.trim()) {
    const candidate = path.resolve(fromEnv.trim());
    if (isDirectory(candidate)) return candidate;
    console.error(`SITE_ROOT không hợp lệ, bỏ qua: ${candidate}`);
  }

  try {
    const saved = fs.readFileSync(path.join(APP_DIR, '.site-root'), 'utf8').trim();
    if (saved) {
      const candidate = path.resolve(saved);
      if (isDirectory(candidate)) return candidate;
      console.error(`.site-root không còn tồn tại, dùng mặc định: ${candidate}`);
    }
  } catch {
    /* chưa cấu hình, dùng mặc định */
  }

  return DEFAULT_ROOT;
}

const ROOT = resolveRoot();

/* ------------------------------------------------------------------ */
/* Trang quản trị                                                      */
/* ------------------------------------------------------------------ */

const admin = createAdmin({
  appDir: APP_DIR,
  stateDir: STATE_DIR,
  unit: 'dartc-website',
  tunnelUnit: 'dartc-website-tunnel',
  version: '2.0.0',
  publicHosts: ['dartc.site', 'www.dartc.site', 'dartc.local:8080', '192.168.1.40:8080'],
  onRestart: () => {
    try {
      saveStats();
    } catch {
      /* bỏ qua */
    }
    setTimeout(() => process.exit(1), 900);
  },
});

/* ------------------------------------------------------------------ */
/* ESP32-C6 serial bridge                                              */
/* ------------------------------------------------------------------ */

const esp32 = createEsp32({
  appDir: APP_DIR,
  stateDir: STATE_DIR,
  sketchDir: path.join(APP_DIR, 'esp32', 'dartc_rgb'),
});

/* ------------------------------------------------------------------ */
/* ESP32-C3 qua WiFi (không cần USB)                                   */
/* ------------------------------------------------------------------ */

const esp32wifi = createEsp32Wifi({
  stateDir: STATE_DIR,
});

/* ------------------------------------------------------------------ */
/* Thống kê người ra vào                                               */
/* ------------------------------------------------------------------ */

const stats = {
  views: 0,
  uniques: Object.create(null), // visitorId -> lastSeen (ms)
  recent: [], // { t, path, ref, vid, ua }
};

function loadStats() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      stats.views = Number(raw.views) || 0;
      if (raw.uniques && typeof raw.uniques === 'object') {
        for (const [id, seen] of Object.entries(raw.uniques)) {
          if (typeof seen === 'number') stats.uniques[id] = seen;
        }
      }
      if (Array.isArray(raw.recent)) stats.recent = raw.recent.slice(-RECENT_LIMIT);
    }
  } catch {
    /* lần đầu chạy */
  }
}

function saveStats() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const payload = JSON.stringify({
      views: stats.views,
      uniques: stats.uniques,
      recent: stats.recent,
    });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    console.error('Không ghi được thống kê:', err.message);
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveStats();
  }, 15000);
}

function pruneUniques() {
  const ids = Object.keys(stats.uniques);
  if (ids.length <= MAX_UNIQUES) return;
  ids.sort((a, b) => stats.uniques[a] - stats.uniques[b]);
  for (const id of ids.slice(0, ids.length - MAX_UNIQUES)) {
    delete stats.uniques[id];
  }
}

function liveCount() {
  const cutoff = Date.now() - LIVE_WINDOW_MS;
  let n = 0;
  for (const seen of Object.values(stats.uniques)) {
    if (seen >= cutoff) n++;
  }
  return n;
}

function uniqueCount() {
  return Object.keys(stats.uniques).length;
}

function shortenUa(ua) {
  if (!ua) return 'không rõ';
  if (/bot|crawler|spider|curl|wget/i.test(ua)) return 'bot';
  if (/android/i.test(ua)) return 'Android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'iOS';
  if (/windows/i.test(ua)) return 'Windows';
  if (/mac os/i.test(ua)) return 'macOS';
  if (/linux/i.test(ua)) return 'Linux';
  return 'khác';
}

function parseCookies(req) {
  const out = Object.create(null);
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim().replace(/^::ffff:/, '');

  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim().replace(/^::ffff:/, '');

  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// Chỉ cho phép xem IP khi gọi trực tiếp trên máy Pi.
// Request đi qua Cloudflare Tunnel luôn có header cf-ray / cf-connecting-ip.
function isLocalRequest(req) {
  if (req.headers['cf-ray'] || req.headers['cf-connecting-ip']) return false;
  const ip = String(req.socket.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function ensureVisitor(req, res) {
  const cookies = parseCookies(req);
  let vid = cookies.dartc_vid;

  if (!vid || !/^[a-f0-9]{16,64}$/.test(vid)) {
    vid = crypto.randomBytes(12).toString('hex');
    res.setHeader(
      'Set-Cookie',
      `dartc_vid=${vid}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`
    );
  }

  return vid;
}

function recordView(req, res, vid) {
  const now = Date.now();
  const uaRaw = String(req.headers['user-agent'] || '').slice(0, 300);
  stats.views++;
  stats.uniques[vid] = now;

  stats.recent.push({
    t: now,
    path: (req.url.split('?')[0] || '/').slice(0, 120),
    ref: (req.headers.referer || '').slice(0, 160),
    vid: vid.slice(0, 6),
    ua: shortenUa(uaRaw),
    uaFull: uaRaw,
    country: String(req.headers['cf-ipcountry'] || '').slice(0, 4),
    ip: clientIp(req),
  });
  if (stats.recent.length > RECENT_LIMIT) {
    stats.recent.splice(0, stats.recent.length - RECENT_LIMIT);
  }

  pruneUniques();
  scheduleSave();
}

/* ------------------------------------------------------------------ */
/* Badge hiển thị trên website                                         */
/* ------------------------------------------------------------------ */

const BADGE_CLIENT = `(function () {
  if (window.__dartcBadge) return;
  window.__dartcBadge = true;

  var host = document.createElement('div');
  host.setAttribute('data-dartc-website-badge', '');
  var shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = [
    '<style>',
    ':host{all:initial}',
    '.wrap{position:fixed;right:16px;bottom:16px;z-index:2147483647;',
    'font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
    '.pill{display:inline-flex;align-items:center;gap:7px;padding:8px 13px;border-radius:999px;',
    'border:1px solid rgba(120,140,190,.35);background:rgba(10,16,30,.88);color:#e8edf8;',
    'font-size:12px;font-weight:600;line-height:1;cursor:pointer;backdrop-filter:blur(8px);',
    'box-shadow:0 6px 24px rgba(0,0,0,.35)}',
    '.pill:hover{border-color:rgba(100,230,176,.6)}',
    '.dot{width:7px;height:7px;border-radius:50%;background:#64e6b0;',
    'box-shadow:0 0 8px rgba(100,230,176,.9)}',
    '.sep{opacity:.4}',
    '.panel{position:absolute;right:0;bottom:46px;width:250px;padding:14px;border-radius:14px;',
    'border:1px solid rgba(120,140,190,.3);background:rgba(10,16,30,.97);color:#e8edf8;',
    'box-shadow:0 12px 40px rgba(0,0,0,.5);font-size:12px}',
    '.title{font-weight:700;margin-bottom:10px;font-size:13px}',
    'dl{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin:0 0 12px}',
    'dl div{background:rgba(255,255,255,.05);border-radius:9px;padding:7px 8px}',
    'dt{opacity:.6;font-size:10px;text-transform:uppercase;letter-spacing:.06em}',
    'dd{margin:2px 0 0;font-size:15px;font-weight:700}',
    '.sub{opacity:.6;font-size:10px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}',
    'ul{list-style:none;margin:0;padding:0;max-height:150px;overflow:auto}',
    'li{display:flex;gap:8px;padding:4px 0;border-top:1px solid rgba(255,255,255,.05)}',
    'li:first-child{border-top:0}',
    'li .tm{opacity:.55;min-width:38px}',
    'li .pth{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.err{opacity:.7}',
    '</style>',
    '<div class="wrap">',
    '  <button class="pill" type="button" aria-label="Thống kê người truy cập">',
    '    <span class="dot"></span><span class="live">…</span>',
    '    <span class="sep">·</span><span class="views">…</span>',
    '  </button>',
    '  <div class="panel" hidden>',
    '    <div class="title">Người ra vào</div>',
    '    <dl>',
    '      <div><dt>Đang xem</dt><dd class="p-live">–</dd></div>',
    '      <div><dt>Tổng lượt</dt><dd class="p-views">–</dd></div>',
    '      <div><dt>Khách</dt><dd class="p-uniques">–</dd></div>',
    '    </dl>',
    '    <div class="sub">Gần đây</div>',
    '    <ul class="recent"></ul>',
    '  </div>',
    '</div>'
  ].join('');

  var pill = shadow.querySelector('.pill');
  var panel = shadow.querySelector('.panel');
  var liveEl = shadow.querySelector('.live');
  var viewsEl = shadow.querySelector('.views');
  var recentEl = shadow.querySelector('.recent');

  function fmtTime(ms) {
    try {
      return new Date(ms).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '--:--';
    }
  }

  function toggle(open) {
    panel.hidden = !open;
    pill.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  pill.addEventListener('click', function () {
    toggle(panel.hidden);
  });

  document.addEventListener('click', function (ev) {
    if (!host.contains(ev.target)) toggle(false);
  });

  function render(data) {
    liveEl.textContent = data.live + ' đang xem';
    viewsEl.textContent = data.views + ' lượt';
    shadow.querySelector('.p-live').textContent = data.live;
    shadow.querySelector('.p-views').textContent = data.views;
    shadow.querySelector('.p-uniques').textContent = data.uniques;

    recentEl.textContent = '';
    (data.recent || []).slice(0, 8).forEach(function (item) {
      var li = document.createElement('li');
      var tm = document.createElement('span');
      tm.className = 'tm';
      tm.textContent = fmtTime(item.t);
      var pth = document.createElement('span');
      pth.className = 'pth';
      pth.textContent = item.path || '/';
      li.appendChild(tm);
      li.appendChild(pth);
      recentEl.appendChild(li);
    });

    if (!recentEl.children.length) {
      var empty = document.createElement('li');
      empty.className = 'err';
      empty.textContent = 'Chưa có lượt truy cập nào.';
      recentEl.appendChild(empty);
    }
  }

  function load() {
    fetch('/__dartc/stats', { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('bad status');
        return r.json();
      })
      .then(render)
      .catch(function () {
        liveEl.textContent = 'không kết nối';
        viewsEl.textContent = '—';
      });
  }

  function ping() {
    fetch('/__dartc/ping', { cache: 'no-store', keepalive: true }).catch(function () {});
  }

  if (document.body) {
    document.body.appendChild(host);
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      document.body.appendChild(host);
    });
  }

  load();
  ping();
  setInterval(load, 15000);
  setInterval(ping, 30000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      ping();
      load();
    }
  });
})();`;

const BADGE_TAG = '<script src="/__dartc/visitors.js" defer></script>';

function injectBadge(html) {
  if (html.includes('/__dartc/visitors.js')) return html;
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return html + BADGE_TAG;
  return html.slice(0, idx) + BADGE_TAG + html.slice(idx);
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function resolveRequestPath(rawUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(rawUrl, 'http://localhost').pathname);
  } catch {
    return null;
  }

  if (pathname.includes('\0')) return null;

  const resolved = path.resolve(ROOT, '.' + pathname);
  const relative = path.relative(ROOT, resolved);
  if (relative !== '' && (relative.startsWith('..') || path.isAbsolute(relative))) return null;

  return resolved;
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendNotFound(res, method) {
  const file = path.join(ROOT, '404.html');

  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('404 — Không tìm thấy trang.\n');
      return;
    }

    res.writeHead(404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function statsPayload() {
  return {
    live: liveCount(),
    views: stats.views,
    uniques: uniqueCount(),
    // Không trả IP ra ngoài vì endpoint này dùng cho badge công khai.
    recent: stats.recent.slice(-12).reverse().map((r) => ({
      t: r.t,
      path: r.path,
      ref: r.ref,
      vid: r.vid,
      ua: r.ua,
    })),
  };
}

function visitorsPayload() {
  return {
    live: liveCount(),
    views: stats.views,
    uniques: uniqueCount(),
    recent: stats.recent.slice(-20).reverse(),
  };
}

async function sendFile(req, res, filePath, stat) {
  const ext = path.extname(filePath).toLowerCase();
  const isHtml = ext === '.html' || ext === '.htm';
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    return res.end();
  }

  if (isHtml) {
    let html = await fsp.readFile(filePath, 'utf8');
    html = injectBadge(html);
    const body = Buffer.from(html, 'utf8');

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
      'ETag': etag,
      'Last-Modified': stat.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    if (req.method === 'HEAD') return res.end();
    return res.end(body);
  }

  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=3600',
    'ETag': etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
  });

  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  let pathname;
  let urlObj;
  try {
    urlObj = new URL(req.url, 'http://localhost');
    pathname = urlObj.pathname;
  } catch {
    return sendNotFound(res, req.method);
  }

  /* --- trang quản trị: /admin và /admin/* --- */
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    Promise.resolve(admin.handle(req, res, pathname)).catch((err) => {
      console.error('Lỗi trang admin:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('500 — Lỗi trang quản trị.\n');
    });
    return;
  }

  /* --- ESP32 qua WiFi (không cần USB) --- */
  if (pathname.startsWith('/__dartc/wifi/')) {
    const readBody = () => new Promise((resolve, reject) => {
      let buf = '';
      req.on('data', (c) => { buf += c; if (buf.length > 1e6) { req.destroy(); reject(new Error('body too large')); } });
      req.on('end', () => resolve(buf));
      req.on('error', reject);
    });
    const jsonBody = () => readBody().then((raw) => {
      try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
    });
    const deny = () => sendJson(res, 401, { ok: false, error: 'token không đúng' });
    const denyUi = () => sendJson(res, 401, { ok: false, error: 'mã điều khiển không đúng' });
    const needUi = () => esp32wifi.checkUi(req, urlObj);

    /* Thiết bị -> server */
    if (pathname === '/__dartc/wifi/beat') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      if (!esp32wifi.checkToken(req, urlObj)) return deny();
      return jsonBody().then((b) => {
        const d = esp32wifi.upsert(b.id, {
          firmware: b.firmware,
          version: b.version,
          chip: b.chip,
          ip: b.ip,
          mac: b.mac,
          rssi: b.rssi,
          heap: b.heap,
          uptime: b.uptime,
          state: b.state,
        });
        sendJson(res, 200, { ok: true, serverTime: Date.now(), offlineMs: esp32wifi.offlineMs, id: d.id });
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }

    if (pathname === '/__dartc/wifi/stream') {
      if (req.method !== 'GET' && req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'GET/POST only' });
      if (!esp32wifi.checkToken(req, urlObj)) return deny();
      const handle = (body = {}) => {
        const id = String(body.id || urlObj.searchParams.get('id') || '');
        const d = esp32wifi.upsert(id, {
          firmware: body.firmware || urlObj.searchParams.get('firmware') || undefined,
          version: body.version,
          chip: body.chip,
          ip: body.ip,
          mac: body.mac,
          rssi: body.rssi,
          heap: body.heap,
          uptime: body.uptime,
          state: body.state,
        });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`: ok ${Date.now()}\n\n`);
        esp32wifi.attachStream(d.id, res);

        // Xả hàng đợi cũ (nếu có) qua stream.
        for (;;) {
          const queued = esp32wifi.take(d.id);
          if (!queued) break;
          try { res.write(`data: ${JSON.stringify(queued)}\n\n`); } catch { break; }
        }

        const ka = setInterval(() => {
          try {
            esp32wifi.upsert(d.id, {}); // giữ online khi stream còn mở
            res.write(`: ping ${Date.now()}\n\n`);
          } catch {}
        }, 15000);
        req.on('close', () => { clearInterval(ka); esp32wifi.detachStream(d.id, res); });
      };
      if (req.method === 'POST') return jsonBody().then(handle).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
      return handle({});
    }

    if (pathname === '/__dartc/wifi/wait') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      if (!esp32wifi.checkToken(req, urlObj)) return deny();
      return jsonBody().then(async (b) => {
        const id = String(b.id || '');
        // Cho phép gửi kèm ack của lệnh trước để giảm số request.
        if (b.ack && typeof b.ack === 'object') esp32wifi.ack(id, b.ack);
        const d = esp32wifi.upsert(id, {
          firmware: b.firmware,
          version: b.version,
          chip: b.chip,
          ip: b.ip,
          mac: b.mac,
          rssi: b.rssi,
          heap: b.heap,
          uptime: b.uptime,
          state: b.state,
        });
        const wantSec = Number(b.timeout || urlObj.searchParams.get('timeout') || 20);
        const waitMs = Math.max(1, Math.min(30, Number.isFinite(wantSec) ? wantSec : 20)) * 1000;
        const command = await esp32wifi.waitForCommand(d.id, waitMs);
        sendJson(res, 200, { ok: true, command, serverTime: Date.now(), offlineMs: esp32wifi.offlineMs, id: d.id });
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }

    if (pathname === '/__dartc/wifi/poll') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
      if (!esp32wifi.checkToken(req, urlObj)) return deny();
      const id = urlObj.searchParams.get('id') || '';
      const d = esp32wifi.get(id);
      if (!d) return sendJson(res, 404, { ok: false, error: 'thiết bị chưa đăng ký' });
      return sendJson(res, 200, { ok: true, command: esp32wifi.take(id), serverTime: Date.now() });
    }

    if (pathname === '/__dartc/wifi/ack') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      if (!esp32wifi.checkToken(req, urlObj)) return deny();
      return jsonBody().then((b) => {
        const d = esp32wifi.ack(b.id, b);
        sendJson(res, 200, { ok: true, id: d.id });
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }

    /* Trình duyệt -> server */
    if (pathname === '/__dartc/wifi/devices') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
      if (!needUi()) return denyUi();
      return sendJson(res, 200, { ok: true, devices: esp32wifi.list(), offlineMs: esp32wifi.offlineMs, needUi: !!esp32wifi.uiToken });
    }

    if (pathname === '/__dartc/wifi/command') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      if (!needUi()) return denyUi();
      return jsonBody().then((b) => {
        const cmd = esp32wifi.enqueue(b.id, b.command);
        sendJson(res, 200, { ok: true, command: cmd });
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }

    if (pathname === '/__dartc/wifi/remove') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      if (!needUi()) return denyUi();
      return jsonBody().then((b) => {
        sendJson(res, 200, { ok: esp32wifi.remove(b.id) });
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }

    return sendJson(res, 404, { ok: false, error: 'not found' });
  }

  /* --- ESP32-C6 bridge --- */
  if (pathname.startsWith('/__dartc/esp/')) {
    const readBody = () => new Promise((resolve, reject) => {
      let buf = '';
      req.on('data', (c) => { buf += c; if (buf.length > 1e6) { req.destroy(); reject(new Error('body too large')); } });
      req.on('end', () => resolve(buf));
      req.on('error', reject);
    });
    const denyRemote = () => {
      sendJson(res, 403, { ok: false, error: 'chỉ dùng được trên máy chủ (local)' });
    };

    if (pathname === '/__dartc/esp/events') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
      return esp32.sseHandler(req, res);
    }

    if (pathname === '/__dartc/esp/status') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
      return sendJson(res, 200, esp32.status());
    }

    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });

    return readBody().then((raw) => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      if (pathname === '/__dartc/esp/connect') return sendJson(res, 200, esp32.connect(body.port, body.baud));
      if (pathname === '/__dartc/esp/disconnect') return sendJson(res, 200, esp32.disconnect());
      if (pathname === '/__dartc/esp/led') {
        if (body.off) return sendJson(res, 200, esp32.ledOff());
        return sendJson(res, 200, esp32.setLed(body.r, body.g, body.b));
      }
      if (pathname === '/__dartc/esp/ping') return sendJson(res, 200, esp32.ping());
      if (pathname === '/__dartc/esp/flash') {
        return esp32.flash().then((r) => sendJson(res, 200, r));
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }).catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Allow': 'GET, HEAD',
    });
    return res.end('405 — Phương thức không được hỗ trợ.\n');
  }

  /* --- endpoint nội bộ, không phụ thuộc thư mục đang phục vụ --- */
  if (pathname === '/healthz') {
    return sendJson(res, 200, { status: 'ok', uptime: Math.round(process.uptime()) });
  }

  if (pathname === '/__dartc/stats') {
    return sendJson(res, 200, statsPayload());
  }

  if (pathname === '/__dartc/visitors') {
    if (!isLocalRequest(req)) {
      return sendJson(res, 403, { error: 'chỉ xem được từ máy chủ' });
    }
    return sendJson(res, 200, visitorsPayload());
  }

  if (pathname === '/__dartc/info') {
    return sendJson(res, 200, {
      root: ROOT,
      port: PORT,
      uptime: Math.round(process.uptime()),
      views: stats.views,
    });
  }

  if (pathname === '/__dartc/ping') {
    const vid = ensureVisitor(req, res);
    stats.uniques[vid] = Date.now();
    scheduleSave();
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (pathname === '/__dartc/visitors.js') {
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(req.method === 'HEAD' ? undefined : BADGE_CLIENT);
  }

  if (pathname.startsWith('/__dartc/')) {
    return sendJson(res, 404, { error: 'not found' });
  }

  /* --- file tĩnh --- */
  const isHtmlRequest =
    pathname === '/' ||
    pathname.endsWith('/') ||
    /\.html?$/i.test(pathname);

  if (isHtmlRequest) {
    const vid = ensureVisitor(req, res);
    recordView(req, res, vid);
  }

  let filePath = resolveRequestPath(req.url);
  if (!filePath) return sendNotFound(res, req.method);

  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      return fs.stat(filePath, (err2, stat2) => {
        if (err2 || !stat2.isFile()) return sendNotFound(res, req.method);
        sendFile(req, res, filePath, stat2).catch(() => sendNotFound(res, req.method));
      });
    }

    if (err || !stat.isFile()) return sendNotFound(res, req.method);
    sendFile(req, res, filePath, stat).catch(() => sendNotFound(res, req.method));
  });
});

loadStats();

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Cổng ${PORT} đang bị chiếm. Đặt PORT khác rồi chạy lại.`);
  } else {
    console.error('Lỗi web server:', err && err.message ? err.message : err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`dartc-website đang chạy tại http://${HOST}:${PORT}`);
  console.log(`Thư mục phục vụ: ${ROOT}`);
  console.log(`Thư mục dữ liệu: ${STATE_DIR}`);
});

function shutdown(signal) {
  console.log(`Nhận ${signal}, đang dừng...`);
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try { esp32.shutdown(); } catch { /* bỏ qua */ }
  try { esp32wifi.flush(); } catch { /* bỏ qua */ }
  saveStats();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
