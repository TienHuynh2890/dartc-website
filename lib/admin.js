'use strict';

/*
 * Trang quản trị của dartc-website.
 *
 *   /admin              đăng nhập (mật khẩu scrypt) rồi mở console
 *   /admin/login        POST mật khẩu
 *   /admin/logout       POST đăng xuất
 *   /admin/run          POST chạy một lệnh trong allowlist
 *   /admin/audit        GET lịch sử lệnh
 *   /admin/app.css      giao diện
 *
 * Chỉ chạy các lệnh khai báo sẵn, không dùng shell, không nhận đường dẫn
 * tuỳ ý. Mật khẩu và session secret nằm trong STATE_DIR/admin.json (0600).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const ADMIN_ROOT = '/admin';
const IS_WINDOWS_PLATFORM = process.platform === 'win32';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://dartc.site';
const COOKIE_NAME = 'dartc_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 16 * 1024;
const MAX_OUTPUT = 200 * 1024;
const RUN_TIMEOUT_MS = 30 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim().replace(/^::ffff:/, '');
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim().replace(/^::ffff:/, '');
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function commandExists(name) {
  const finder = IS_WINDOWS_PLATFORM ? 'where' : 'which';
  return spawnSync(finder, [name], { stdio: 'ignore' }).status === 0;
}

function publicHostLabel() {
  try {
    return new URL(PUBLIC_URL).host;
  } catch {
    return 'dartc.site';
  }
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
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body quá lớn'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function tokenize(input) {
  const out = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (const ch of String(input)) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (quote) return null;
  if (current) out.push(current);
  return out;
}

function createAdmin(options) {
  const appDir = options.appDir;
  const stateDir = options.stateDir;
  const unit = options.unit || 'dartc-website';
  const tunnelUnit = options.tunnelUnit || 'dartc-tunnel';
  const version = options.version || '1.4.0';
  const onRestart = options.onRestart || (() => {});
  const publicHosts = (options.publicHosts || []).map((h) => String(h).toLowerCase());

  const adminFile = path.join(stateDir, 'admin.json');
  const auditFile = path.join(stateDir, 'admin-audit.log');
  const cssFile = path.join(appDir, 'lib', 'admin-app.css');

  let cache = { mtimeMs: -1, cfg: null };
  const loginAttempts = new Map();

  function loadConfig() {
    let stat;
    try {
      stat = fs.statSync(adminFile);
    } catch {
      cache = { mtimeMs: -1, cfg: null };
      return null;
    }

    if (cache.mtimeMs === stat.mtimeMs && cache.cfg !== null) return cache.cfg;

    try {
      const cfg = JSON.parse(fs.readFileSync(adminFile, 'utf8'));
      if (
        !cfg ||
        typeof cfg.salt !== 'string' ||
        typeof cfg.hash !== 'string' ||
        typeof cfg.sessionSecret !== 'string'
      ) {
        cache = { mtimeMs: stat.mtimeMs, cfg: null };
        return null;
      }
      cache = { mtimeMs: stat.mtimeMs, cfg };
      return cfg;
    } catch {
      cache = { mtimeMs: stat.mtimeMs, cfg: null };
      return null;
    }
  }

  function enabledConfig() {
    const cfg = loadConfig();
    if (!cfg || !cfg.enabled) return null;
    return cfg;
  }

  function audit(entry) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.appendFileSync(auditFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
      const stat = fs.statSync(auditFile);
      if (stat.size > 1024 * 1024) {
        try {
          fs.renameSync(auditFile, auditFile + '.1');
        } catch {
          /* bỏ qua */
        }
      }
    } catch {
      /* không để lỗi log làm hỏng request */
    }
  }

  function recentAudit(limit) {
    try {
      const lines = fs
        .readFileSync(auditFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .slice(-limit);
      return lines
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /* ------------------------------- session ------------------------------ */

  function sign(cfg, payload) {
    return crypto
      .createHmac('sha256', cfg.sessionSecret)
      .update(payload)
      .digest('base64url');
  }

  function makeToken(cfg) {
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = `${exp}.${cfg.version || ''}`;
    return `${payload}.${sign(cfg, payload)}`;
  }

  function verifyToken(cfg, token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return false;
    const [expRaw, verRaw, sig] = parts;
    if (verRaw !== String(cfg.version || '')) return false;
    const exp = Number(expRaw);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const want = sign(cfg, `${expRaw}.${verRaw}`);
    return safeEqual(sig, want);
  }

  function verifyPassword(cfg, password) {
    const salt = Buffer.from(cfg.salt, 'base64');
    const expected = Buffer.from(cfg.hash, 'base64');
    if (!salt.length || !expected.length) return false;
    let actual;
    try {
      actual = crypto.scryptSync(String(password).slice(0, 256), salt, expected.length);
    } catch {
      return false;
    }
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  function isSecureRequest(req) {
    return Boolean(
      req.headers['cf-ray'] ||
        String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
    );
  }

  function setSessionCookie(req, res, cfg) {
    const token = makeToken(cfg);
    const parts = [
      `${COOKIE_NAME}=${token}`,
      'Path=/admin',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ];
    if (isSecureRequest(req)) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(req, res) {
    const parts = [
      `${COOKIE_NAME}=`,
      'Path=/admin',
      'HttpOnly',
      'SameSite=Strict',
      'Max-Age=0',
    ];
    if (isSecureRequest(req)) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function hasSession(req, cfg) {
    return verifyToken(cfg, parseCookies(req)[COOKIE_NAME]);
  }

  function loginState(ip) {
    const now = Date.now();
    const item = loginAttempts.get(ip);
    if (!item) return { blockedUntil: 0, fails: 0 };
    if (item.blockedUntil && item.blockedUntil > now) return item;
    if (now - item.firstAt > LOGIN_WINDOW_MS) {
      loginAttempts.delete(ip);
      return { blockedUntil: 0, fails: 0 };
    }
    return item;
  }

  function recordLoginFailure(ip) {
    const now = Date.now();
    const item = loginState(ip);
    const fails = (item.fails || 0) + 1;
    const next = {
      fails,
      firstAt: item.firstAt || now,
      blockedUntil: fails >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_MS : 0,
    };
    loginAttempts.set(ip, next);
    if (loginAttempts.size > 2000) {
      for (const [key, value] of loginAttempts) {
        if ((value.blockedUntil || 0) < now && now - (value.firstAt || 0) > LOGIN_WINDOW_MS) {
          loginAttempts.delete(key);
        }
      }
    }
    return next;
  }

  /* ------------------------------- responses ----------------------------- */

  function baseHeaders(extra) {
    return Object.assign(
      {
        'Cache-Control': 'no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; " +
          "connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
      extra || {}
    );
  }

  function sendHtml(req, res, status, html) {
    const body = Buffer.from(html, 'utf8');
    res.writeHead(
      status,
      baseHeaders({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
      })
    );
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  }

  function sendJson(res, status, data) {
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    res.writeHead(
      status,
      baseHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
      })
    );
    res.end(body);
  }

  function sendText(req, res, status, text) {
    const body = Buffer.from(text, 'utf8');
    res.writeHead(
      status,
      baseHeaders({
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
      })
    );
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  }

  function sendHidden(req, res) {
    sendText(req, res, 404, '404 — Không tìm thấy trang.\n');
  }

  function redirect(res, location) {
    res.writeHead(303, baseHeaders({ Location: location }));
    res.end();
  }

  /* ------------------------------- commands ------------------------------ */

  const visitorFlags = new Set(['-i', '--ip', '-u', '--ua', '--json', '-h', '--help']);

  function validateFlags(args) {
    if (args.length > 4) return 'quá nhiều tùy chọn';
    for (const arg of args) {
      if (!visitorFlags.has(arg)) return `tùy chọn không hợp lệ: ${arg}`;
    }
    return null;
  }

  function validateCheck(args) {
    if (args.length > 2) return 'tối đa 2 tham số';
    let ip = null;
    let json = false;
    for (const arg of args) {
      if (arg === '--json') json = true;
      else if (arg === '-h' || arg === '--help') return null;
      else if (!ip && /^[0-9a-fA-F:.]{2,64}$/.test(arg)) ip = arg;
      else return `tham số không hợp lệ: ${arg}`;
    }
    return null;
  }

  function validateLogLines(args) {
    if (!args.length) return null;
    if (args.length > 1) return 'chỉ nhận một số dòng';
    if (!/^\d+$/.test(args[0])) return 'số dòng phải là số nguyên';
    const n = Number(args[0]);
    if (n < 10 || n > 500) return 'số dòng trong khoảng 10–500';
    return null;
  }

  function shellQuoteList(args) {
    return args.map((a) => (/^[-\w./:=@]+$/.test(a) ? a : JSON.stringify(a))).join(' ');
  }

  const nodeCli = path.join(appDir, 'bin', 'dartc-website');

  function nodeCommand(args) {
    return [process.execPath, [nodeCli, ...args]];
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let index = 0;
    let left = value;
    while (left >= 1024 && index < units.length - 1) {
      left /= 1024;
      index++;
    }
    return `${left.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
  }

  function formatUptime(total) {
    const seconds = Math.max(0, Math.floor(Number(total) || 0));
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const parts = [];
    if (days) parts.push(`${days} ngày`);
    if (hours || days) parts.push(`${hours} giờ`);
    parts.push(`${minutes} phút`);
    return parts.join(' ');
  }

  function diskReport() {
    const target = IS_WINDOWS_PLATFORM ? path.parse(appDir).root : '/';
    try {
      const stats = fs.statfsSync(target);
      const blockSize = Number(stats.bsize) || 4096;
      const total = blockSize * Number(stats.blocks);
      const free = blockSize * Number(stats.bfree);
      const available = blockSize * Number(stats.bavail);
      const used = total - free;
      const percent = total ? Math.round((used / total) * 100) : 0;
      return [
        'Filesystem      Size      Used     Avail     Use%   Mounted on',
        `${String(target).padEnd(14)} ${formatBytes(total).padEnd(9)} ${formatBytes(used).padEnd(8)} ${formatBytes(available).padEnd(9)} ${String(percent + '%').padEnd(6)} ${target}`,
      ].join('\n');
    } catch {
      const result = spawnSync('df', ['-h'], { encoding: 'utf8' });
      return (result.stdout || 'Không đọc được dung lượng đĩa.').trim();
    }
  }

  function memoryReport() {
    const total = os.totalmem();
    const free = os.freemem();
    const used = total - free;
    return [
      '              total        used        free      shared  buff/cache   available',
      `Mem:   ${formatBytes(total).padEnd(12)}${formatBytes(used).padEnd(12)}${formatBytes(free).padEnd(12)}${'-'.padEnd(10)}${'-'.padEnd(12)}${formatBytes(free)}`,
    ].join('\n');
  }

  function networkReport() {
    const lines = [];
    const interfaces = os.networkInterfaces();
    for (const [name, list] of Object.entries(interfaces)) {
      for (const item of list || []) {
        if (item.family !== 'IPv4' && item.family !== 'IPv6') continue;
        lines.push(
          `${name.padEnd(14)} ${String(item.family).padEnd(6)} ${String(item.address).padEnd(40)} ${item.internal ? '(nội bộ)' : ''}`
        );
      }
    }
    return lines.length ? lines.join('\n') : 'Không có giao diện mạng.';
  }

  function thermalReport() {
    if (process.platform === 'linux') {
      const thermal = '/sys/class/thermal/thermal_zone0/temp';
      try {
        const raw = Number(fs.readFileSync(thermal, 'utf8').trim());
        if (Number.isFinite(raw) && raw > 0) {
          const celsius = raw > 1000 ? raw / 1000 : raw;
          return `Nhiệt độ CPU: ${celsius.toFixed(1)}°C`;
        }
      } catch {
        /* thử vcgencmd */
      }
      if (fs.existsSync('/usr/bin/vcgencmd')) {
        const result = spawnSync('/usr/bin/vcgencmd', ['measure_temp'], { encoding: 'utf8' });
        if (result.status === 0 && result.stdout) return result.stdout.trim();
      }
    }
    return 'Máy này không cung cấp cảm biến nhiệt độ cho Node.js.';
  }

  const COMMANDS = {
    help: {
      desc: 'Danh sách lệnh được phép',
      usage: 'help',
      internal: true,
    },
    status: {
      desc: 'Trạng thái website và tunnel',
      usage: 'status',
      build: () => nodeCommand(['status']),
    },
    site: {
      desc: 'Thư mục HTML đang phục vụ',
      usage: 'site',
      build: () => nodeCommand(['site']),
    },
    visitors: {
      desc: 'Người đang xem, tổng lượt, khách',
      usage: 'visitors [-i] [-u] [--json]',
      build: (args) => nodeCommand(['visitors', ...args]),
      validate: validateFlags,
    },
    check: {
      desc: 'IP của máy, hoặc tra một IP',
      usage: 'check [IP] [--json]',
      build: (args) => nodeCommand(['check', ...args]),
      validate: validateCheck,
    },
    logs: {
      desc: 'Log gần đây của website + tunnel',
      usage: 'logs [10-500]',
      build: (args) => nodeCommand(['logs', args[0] || '100', '--no-follow']),
      validate: validateLogLines,
    },
    audit: {
      desc: 'Lịch sử lệnh đã chạy trên trang này',
      usage: 'audit',
      internal: true,
    },
    restart: {
      desc: 'Khởi động lại web server (tự chạy lại)',
      usage: 'restart',
      internal: true,
      needsConfirm: true,
    },
    uptime: {
      desc: 'Máy đã chạy bao lâu',
      usage: 'uptime',
      native: () => formatUptime(os.uptime()),
    },
    df: {
      desc: 'Dung lượng ổ đĩa',
      usage: 'df',
      native: diskReport,
    },
    free: {
      desc: 'Bộ nhớ RAM',
      usage: 'free',
      native: memoryReport,
    },
    ip: {
      desc: 'Địa chỉ mạng của máy chủ',
      usage: 'ip',
      native: networkReport,
    },
    net: {
      desc: 'Cổng đang mở',
      usage: 'net',
      build: () => {
        if (process.platform === 'win32') return ['netstat', ['-ano', '-p', 'tcp']];
        if (process.platform === 'darwin') {
          return ['lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']];
        }
        return ['ss', ['-tln']];
      },
    },
    ps: {
      desc: 'Tiến trình dùng CPU nhiều nhất',
      usage: 'ps',
      build: () => {
        if (process.platform === 'win32') return ['tasklist', ['/FO', 'TABLE', '/NH']];
        if (process.platform === 'darwin') {
          return ['ps', ['-Ao', 'pid,comm,%cpu,%mem', '-r']];
        }
        return ['ps', ['-eo', 'pid,comm,%cpu,%mem', '--sort=-%cpu']];
      },
    },
    services: {
      desc: 'Dịch vụ đang lỗi',
      usage: 'services',
      native: () => {
        if (process.platform === 'linux' && commandExists('systemctl')) {
          const result = spawnSync('systemctl', ['--failed', '--no-pager', '--no-legend'], {
            encoding: 'utf8',
          });
          return (result.stdout || '').trim() || 'Không có dịch vụ nào lỗi.';
        }
        return 'Lệnh này chỉ dùng systemd (Linux).';
      },
    },
    date: {
      desc: 'Giờ hệ thống',
      usage: 'date',
      native: () => new Date().toString(),
    },
    uname: {
      desc: 'Thông tin hệ điều hành',
      usage: 'uname',
      native: () => `${os.type()} ${os.release()} ${os.arch()} (${process.platform})`,
    },
    whoami: {
      desc: 'Tài khoản đang chạy server',
      usage: 'whoami',
      native: () => os.userInfo().username,
    },
    temp: {
      desc: 'Nhiệt độ CPU (nếu có cảm biến)',
      usage: 'temp',
      native: thermalReport,
    },
  };

  function helpText() {
    const rows = Object.entries(COMMANDS)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, item]) => `  ${name.padEnd(10)} ${item.desc}${item.needsConfirm ? '  (hỏi xác nhận)' : ''}`);
    return [
      'dartc-website admin — các lệnh được phép',
      '',
      ...rows,
      '',
      'Gõ tên lệnh rồi Enter. Tab để gợi ý, ↑/↓ để lịch sử, Ctrl+L để xoá màn hình.',
      'Không có shell tự do: mọi lệnh đều nằm trong allowlist ở trên.',
    ].join('\n');
  }

  function auditText() {
    const rows = recentAudit(25).reverse();
    if (!rows.length) return 'Chưa có lệnh nào.';
    const lines = ['Thời gian            IP               Lệnh                       Exit'];
    for (const row of rows) {
      let time = '?';
      try {
        time = new Date(row.t).toLocaleString('vi-VN');
      } catch {
        /* bỏ qua */
      }
      const cmd = String(row.cmd || '-').slice(0, 26);
      lines.push(
        `${time.padEnd(20)} ${String(row.ip || '-').padEnd(16)} ${cmd.padEnd(26)} ${row.code}`
      );
    }
    return lines.join('\n');
  }

  function runCommand(argv, ctx) {
    const command = COMMANDS[argv[0]];
    if (!command) {
      return { code: 127, ok: false, output: `Lệnh không có trong allowlist: ${argv[0]}\nGõ "help" để xem danh sách.` };
    }

    const args = argv.slice(1);
    const usage = command.usage || argv[0];

    if (args.includes('-h') || args.includes('--help')) {
      return { code: 0, ok: true, output: `Dùng: ${usage}\n\n${command.desc}` };
    }

    if (command.build) {
      const invalid = command.validate ? command.validate(args) : args.length ? 'lệnh này không nhận tham số' : null;
      if (invalid) {
        return { code: 2, ok: false, output: `Dùng: ${usage}\nLỗi: ${invalid}` };
      }
    } else if (args.length) {
      return { code: 2, ok: false, output: `Lỗi: ${argv[0]} không nhận tham số.` };
    }

    if (command.internal) {
      if (argv[0] === 'help') return { code: 0, ok: true, output: helpText() };
      if (argv[0] === 'audit') return { code: 0, ok: true, output: auditText() };
      if (argv[0] === 'restart') {
        if (!ctx.confirm) {
          return { code: 2, ok: false, output: 'Cần xác nhận trước khi khởi động lại web server.' };
        }
        setTimeout(onRestart, 900);
        return {
          code: 0,
          ok: true,
          output:
            'Đang khởi động lại web server...\n' +
            'Trang sẽ mất kết nối khoảng 5–10 giây rồi tự chạy lại.\n' +
            'Tunnel Cloudflare không bị ảnh hưởng.',
        };
      }
    }

    return null;
  }

  function execute(argv, ctx) {
    return new Promise((resolve) => {
      const quick = runCommand(argv, ctx);
      if (quick) return resolve(quick);

      const command = COMMANDS[argv[0]];
      if (command.native) {
        const started = Date.now();
        try {
          return resolve({
            code: 0,
            ok: true,
            output: String(command.native()),
            ms: Date.now() - started,
          });
        } catch (err) {
          return resolve({
            code: 1,
            ok: false,
            output: `Lỗi: ${err.message}`,
            ms: Date.now() - started,
          });
        }
      }
      const [file, args] = command.build(argv.slice(1));
      const started = Date.now();
      let output = '';
      let truncated = false;
      let timedOut = false;

      let child;
      try {
        child = spawn(file, args, {
          cwd: appDir,
          env: Object.assign({}, process.env, {
            PORT: process.env.PORT || '8080',
            STATE_DIR: stateDir,
          }),
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          timeout: RUN_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        });
      } catch (err) {
        return resolve({
          code: 127,
          ok: false,
          output: `Không chạy được ${file}: ${err.message}`,
          ms: Date.now() - started,
        });
      }

      child.on('error', (err) => {
        resolve({
          code: 127,
          ok: false,
          output: `Không chạy được ${file}: ${err.message}`,
          ms: Date.now() - started,
        });
      });

      child.on('timeout', () => {
        timedOut = true;
      });

      const collect = (chunk) => {
        if (truncated) return;
        output += chunk.toString('utf8');
        if (output.length > MAX_OUTPUT) {
          output = output.slice(0, MAX_OUTPUT);
          truncated = true;
        }
      };

      child.stdout.on('data', collect);
      child.stderr.on('data', collect);

      child.on('close', (code, signal) => {
        if (timedOut) {
          output += `\n\n[đã dừng sau ${Math.floor(RUN_TIMEOUT_MS / 1000)} giây]`;
        }
        if (truncated) {
          output += `\n\n[đã cắt bớt, chỉ hiện ${Math.floor(MAX_OUTPUT / 1024)} KB đầu]`;
        }
        if (!output.trim()) {
          output = signal ? `[kết thúc bởi ${signal}]` : '(không có kết quả)';
        }
        resolve({
          code: typeof code === 'number' ? code : -1,
          ok: code === 0 && !timedOut,
          output,
          ms: Date.now() - started,
        });
      });
    });
  }

  /* -------------------------------- pages -------------------------------- */

  function loginPage(errorCode) {
    const messages = {
      1: 'Mật khẩu không đúng.',
      2: 'Quá nhiều lần thử. Thử lại sau ít phút.',
      3: 'Phiên đã hết hạn. Đăng nhập lại.',
    };
    const error = messages[errorCode] ? `<p class="error">${escapeHtml(messages[errorCode])}</p>` : '';

    return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Đăng nhập · dartc-website</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='24' fill='%230b1020'/%3E%3Ctext x='50' y='68' font-family='monospace' font-size='52' font-weight='700' fill='%2364e6b0' text-anchor='middle'%3ED%3C/text%3E%3C/svg%3E">
  <link rel="stylesheet" href="/admin/app.css">
</head>
<body>
  <main class="login-wrap">
    <section class="card">
      <div class="logo"><span class="mark">D</span><span>dartc-website</span><span class="badge">admin</span></div>
      <h1>Đăng nhập</h1>
      <p class="sub">Trang quản trị máy chủ. Chỉ dành cho chủ website.</p>
      ${error}
      <form method="post" action="/admin/login" autocomplete="off">
        <label for="password">Mật khẩu</label>
        <input id="password" name="password" type="password" required autofocus
               maxlength="256" autocapitalize="off" spellcheck="false" autocomplete="current-password">
        <button class="btn-primary" type="submit">Mở console</button>
      </form>
      <p class="foot">${escapeHtml(publicHostLabel())} · đăng xuất tự động sau 12 giờ</p>
    </section>
  </main>
</body>
</html>`;
  }

  function consolePage(cfg) {
    const quick = [
      ['status', 'status'],
      ['site', 'site'],
      ['visitors', 'visitors'],
      ['visitors -i', 'visitors -i'],
      ['logs 100', 'logs 100'],
      ['df', 'df'],
      ['free', 'free'],
      ['uptime', 'uptime'],
      ['audit', 'audit'],
    ]
      .map(
        ([label, cmd]) =>
          `<button type="button" class="chip" data-cmd="${escapeHtml(cmd)}">${escapeHtml(label)}</button>`
      )
      .join('');

    const commandNames = Object.keys(COMMANDS)
      .sort()
      .map((name) => `'${name.replace(/'/g, "\\'")}'`)
      .join(',');

    return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Console · dartc-website</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='24' fill='%230b1020'/%3E%3Ctext x='50' y='68' font-family='monospace' font-size='52' font-weight='700' fill='%2364e6b0' text-anchor='middle'%3ED%3C/text%3E%3C/svg%3E">
  <link rel="stylesheet" href="/admin/app.css">
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="left">
        <span class="mark">D</span>
        <span>dartc-website</span>
        <span class="badge">admin</span>
      </div>
      <span class="meta">v${escapeHtml(version)} · ${escapeHtml(unit)}</span>
      <span class="spacer"></span>
      <form method="post" action="/admin/logout">
        <button class="ghost" type="submit">Đăng xuất</button>
      </form>
    </header>

    <section class="panel">
      <form class="cmdbar" id="cmdform" autocomplete="off">
        <span class="prompt">$</span>
        <input id="cmd" name="cmd" type="text" placeholder="help · status · visitors · logs 100 · df"
               maxlength="200" spellcheck="false" autocapitalize="off" autofocus>
        <button class="run" type="submit">Chạy</button>
      </form>
      <div class="out" id="out" role="log" aria-live="polite"></div>
    </section>

    <div class="quick">${quick}</div>

    <section class="help">
      <div class="row"><strong>Allowlist.</strong> Chỉ chạy được các lệnh bên dưới, không có shell tự do.</div>
      <div class="row"><code>help</code> xem danh sách · <code>status</code> trạng thái · <code>visitors -i</code> kèm IP · <code>logs 200</code> log · <code>audit</code> lịch sử</div>
      <div class="row"><code>restart</code> khởi động lại web server (hỏi xác nhận). Tunnel không bị ảnh hưởng.</div>
    </section>

    <p class="note">
      Lệnh chạy dưới tài khoản <code>${escapeHtml(os.userInfo().username)}</code>. Mọi lệnh đều được ghi vào
      <code>${escapeHtml(path.join(stateDir, 'admin-audit.log'))}</code>.
    </p>
  </div>

  <script>
    (function () {
      var out = document.getElementById('out');
      var form = document.getElementById('cmdform');
      var input = document.getElementById('cmd');
      var busy = false;
      var history = [];
      var historyIndex = 0;
      var STORE = 'dartc-admin-history';
      var NAMES = [${commandNames}];

      try {
        var saved = JSON.parse(localStorage.getItem(STORE) || '[]');
        if (Array.isArray(saved)) history = saved.slice(-100);
      } catch (e) { history = []; }
      historyIndex = history.length;

      function add(text, cls) {
        var line = document.createElement('div');
        if (cls) line.className = cls;
        line.textContent = text;
        out.appendChild(line);
        out.scrollTop = out.scrollHeight;
        return line;
      }

      function echo(cmd) {
        add('$ ' + cmd, 'cmdline');
      }

      function remember(cmd) {
        if (!cmd) return;
        if (history[history.length - 1] !== cmd) history.push(cmd);
        if (history.length > 100) history = history.slice(-100);
        historyIndex = history.length;
        try { localStorage.setItem(STORE, JSON.stringify(history)); } catch (e) {}
      }

      function setBusy(value) {
        busy = value;
        input.disabled = value;
        if (!value) input.focus();
      }

      function finish(data) {
        if (data.output) add(String(data.output).replace(/\\s+$/, ''), data.ok ? '' : 'err');
        if (typeof data.code === 'number') {
          add('exit ' + data.code + ' · ' + data.ms + ' ms', 'meta');
        }
      }

      function send(cmd, extra) {
        if (busy) return;
        cmd = String(cmd || '').trim();
        if (!cmd) return;

        if (cmd === 'clear' || cmd === 'cls') {
          out.textContent = '';
          return;
        }

        if (cmd === 'restart' && !(extra && extra.confirm)) {
          if (!window.confirm('Khởi động lại web server? Trang sẽ mất kết nối vài giây.')) return;
          extra = { confirm: true };
        }

        setBusy(true);
        echo(cmd);
        remember(cmd);

        fetch('/admin/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'dartc-admin'
          },
          body: JSON.stringify({ cmd: cmd, confirm: Boolean(extra && extra.confirm) })
        })
          .then(function (res) {
            if (res.status === 401) {
              window.location.href = '/admin?e=3';
              throw new Error('phiên hết hạn');
            }
            return res.json();
          })
          .then(function (data) {
            if (data.error && !data.output) {
              add(data.error, 'err');
            } else {
              finish(data);
            }
          })
          .catch(function (err) {
            add('Không gửi được lệnh: ' + (err && err.message ? err.message : err), 'err');
          })
          .finally(function () {
            setBusy(false);
          });
      }

      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var cmd = input.value;
        input.value = '';
        send(cmd);
      });

      document.querySelectorAll('.chip').forEach(function (chip) {
        chip.addEventListener('click', function () {
          send(chip.getAttribute('data-cmd'));
        });
      });

      input.addEventListener('keydown', function (event) {
        if (event.key === 'Tab') {
          event.preventDefault();
          var value = input.value;
          if (value.indexOf(' ') !== -1) return;
          var matches = NAMES.filter(function (name) {
            return name.indexOf(value) === 0;
          });
          if (matches.length === 1) input.value = matches[0] + ' ';
          else if (matches.length > 1) add(matches.join('  '), 'meta');
          return;
        }

        if (event.key === 'ArrowUp') {
          event.preventDefault();
          if (!history.length) return;
          historyIndex = Math.max(0, historyIndex - 1);
          input.value = history[historyIndex] || '';
          return;
        }

        if (event.key === 'ArrowDown') {
          event.preventDefault();
          if (!history.length) return;
          historyIndex = Math.min(history.length, historyIndex + 1);
          input.value = history[historyIndex] || '';
          return;
        }

        if (event.ctrlKey && (event.key === 'l' || event.key === 'L')) {
          event.preventDefault();
          out.textContent = '';
        }
      });

      add('dartc-website admin console', 'ok');
      add('Gõ "help" để xem các lệnh được phép. Tab gợi ý, ↑/↓ lịch sử, Ctrl+L xoá màn hình.', 'meta');
      add('');
      input.focus();
    })();
  </script>
</body>
</html>`;
  }

  function errorPage(status, message) {
    return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Lỗi · dartc-website</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070b16;color:#e8edf8;
      font:15px/1.6 ui-sans-serif,system-ui,sans-serif}
    .box{max-width:460px;padding:28px;border:1px solid rgba(124,148,200,.2);border-radius:16px;
      background:#0d1426;text-align:center}
    h1{margin:0 0 10px;font-size:1.15rem} p{margin:0;color:#93a1bf} a{color:#64e6b0}
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(status)}</h1>
    <p>${escapeHtml(message)}</p>
    <p style="margin-top:14px"><a href="/admin">Quay lại đăng nhập</a></p>
  </div>
</body>
</html>`;
  }

  /* -------------------------------- router ------------------------------- */

  async function handle(req, res, pathname) {
    const cfg = enabledConfig();

    if (!cfg) {
      return sendHidden(req, res);
    }

    if (pathname === '/admin/app.css') {
      let css;
      try {
        css = fs.readFileSync(cssFile, 'utf8');
      } catch {
        return sendText(req, res, 404, '404\n');
      }
      const body = Buffer.from(css, 'utf8');
      res.writeHead(
        200,
        baseHeaders({
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': body.length,
        })
      );
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    }

    if (pathname === '/admin' || pathname === '/admin/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      if (hasSession(req, cfg)) {
        return sendHtml(req, res, 200, consolePage(cfg));
      }
      const url = new URL(req.url, 'http://localhost');
      const errorCode = Number(url.searchParams.get('e') || 0) || 0;
      return sendHtml(req, res, 200, loginPage(errorCode));
    }

    if (pathname === '/admin/login') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const ip = clientIp(req);
      const state = loginState(ip);
      if (state.blockedUntil && state.blockedUntil > Date.now()) {
        audit({ t: Date.now(), ip, cmd: 'login-blocked', code: 429, ms: 0, ok: false });
        return redirect(res, '/admin?e=2');
      }

      let body;
      try {
        body = await readBody(req, MAX_BODY);
      } catch {
        return sendJson(res, 413, { error: 'body quá lớn' });
      }

      const params = new URLSearchParams(body);
      const password = params.get('password') || '';
      const ok = verifyPassword(cfg, password);

      if (!ok) {
        const next = recordLoginFailure(ip);
        audit({
          t: Date.now(),
          ip,
          cmd: 'login-fail',
          code: 401,
          ms: 0,
          ok: false,
        });
        return redirect(res, next.blockedUntil ? '/admin?e=2' : '/admin?e=1');
      }

      loginAttempts.delete(ip);
      audit({ t: Date.now(), ip, cmd: 'login-ok', code: 0, ms: 0, ok: true });
      setSessionCookie(req, res, cfg);
      return redirect(res, '/admin');
    }

    if (pathname === '/admin/logout') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      clearSessionCookie(req, res);
      return redirect(res, '/admin');
    }

    if (pathname === '/admin/run') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      if (!hasSession(req, cfg)) {
        return sendJson(res, 401, { error: 'phiên hết hạn, đăng nhập lại' });
      }
      if (req.headers['x-requested-with'] !== 'dartc-admin') {
        return sendJson(res, 403, { error: 'thiếu header xác thực' });
      }

      let body;
      try {
        body = await readBody(req, MAX_BODY);
      } catch {
        return sendJson(res, 413, { error: 'body quá lớn' });
      }

      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        return sendJson(res, 400, { error: 'JSON không hợp lệ' });
      }

      const raw = String((payload && payload.cmd) || '').trim();
      if (!raw) return sendJson(res, 400, { error: 'chưa nhập lệnh' });
      if (raw.length > 200) return sendJson(res, 400, { error: 'lệnh quá dài' });

      const argv = tokenize(raw);
      if (!argv || !argv.length) {
        return sendJson(res, 400, { error: 'không đọc được lệnh' });
      }
      if (argv.length > 10) {
        return sendJson(res, 400, { error: 'quá nhiều tham số' });
      }

      const ctx = { confirm: Boolean(payload && payload.confirm) };
      const started = Date.now();
      let result;
      try {
        result = await execute(argv, ctx);
      } catch (err) {
        result = {
          code: -1,
          ok: false,
          output: `Lỗi nội bộ: ${err.message}`,
          ms: Date.now() - started,
        };
      }

      audit({
        t: Date.now(),
        ip: clientIp(req),
        cmd: argv.join(' '),
        code: result.code,
        ms: result.ms,
        ok: result.ok,
      });

      return sendJson(res, 200, {
        ok: result.ok,
        code: result.code,
        ms: result.ms,
        output: result.output,
      });
    }

    if (pathname === '/admin/audit') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      if (!hasSession(req, cfg)) {
        return sendJson(res, 401, { error: 'phiên hết hạn, đăng nhập lại' });
      }
      return sendJson(res, 200, { entries: recentAudit(50).reverse() });
    }

    return sendHidden(req, res);
  }

  return { handle };
}

module.exports = { createAdmin };
