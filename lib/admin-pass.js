#!/usr/bin/env node
'use strict';

/*
 * Quản lý mật khẩu admin cho dartc-website.
 *
 *   node lib/admin-pass.js reset     tạo mật khẩu mới, in ra một lần
 *   node lib/admin-pass.js on|off    bật/tắt trang /admin
 *   node lib/admin-pass.js status    xem trạng thái
 *   node lib/admin-pass.js log       xem log lệnh admin gần đây
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { defaultStateDir } = require('./config');

const STATE_DIR = defaultStateDir();
const ADMIN_FILE = path.join(STATE_DIR, 'admin.json');
const AUDIT_FILE = path.join(STATE_DIR, 'admin-audit.log');
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://dartc.site').replace(/\/+$/, '');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeConfig(cfg) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = ADMIN_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, ADMIN_FILE);
  try {
    fs.chmodSync(ADMIN_FILE, 0o600);
  } catch {
    /* bỏ qua */
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return {
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
  };
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function makeToken(cfg) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = `${exp}.${cfg.version || ''}`;
  const sig = crypto.createHmac('sha256', cfg.sessionSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function reset(opts = {}) {
  const password = crypto.randomBytes(18).toString('base64url');
  const { salt, hash } = hashPassword(password);
  const prev = readConfig() || {};
  const cfg = {
    salt,
    hash,
    enabled: true,
    version: crypto.randomBytes(8).toString('hex'),
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  if (Array.isArray(prev.trustedUsbSerials) && prev.trustedUsbSerials.length) {
    cfg.trustedUsbSerials = prev.trustedUsbSerials.filter((s) => typeof s === 'string' && s.trim());
  }
  writeConfig(cfg);

  if (!opts.silent) {
    console.log('');
    console.log('  Đã tạo mật khẩu admin mới.');
    console.log('');
    console.log('    Mật khẩu : ' + password);
    console.log('    File     : ' + ADMIN_FILE);
    console.log('');
    console.log('  Mật khẩu chỉ hiện một lần. Lưu ngay vào trình quản lý mật khẩu.');
    console.log('  Đổi lại bất cứ lúc nào: dartc-website admin reset');
    console.log('');
  }
  return { password, cfg };
}

function setEnabled(value) {
  const cfg = readConfig();
  if (!cfg) {
    console.error('Chưa có mật khẩu admin. Chạy: dartc-website admin reset');
    process.exit(1);
  }
  if (!cfg.sessionSecret) cfg.sessionSecret = crypto.randomBytes(32).toString('hex');
  if (!cfg.version) cfg.version = crypto.randomBytes(8).toString('hex');
  cfg.enabled = value;
  writeConfig(cfg);
  console.log(value ? 'Đã bật trang /admin.' : 'Đã tắt trang /admin.');
}

function status() {
  const cfg = readConfig();
  if (!cfg) {
    console.log('  Trang admin : chưa cấu hình (chạy "dartc-website admin reset")');
    return;
  }
  console.log('  Trang admin : ' + (cfg.enabled ? 'bật' : 'tắt'));
  console.log('  Địa chỉ     : ' + PUBLIC_URL + '/admin');
  console.log('  Tạo lúc     : ' + (cfg.createdAt || '?'));
  console.log('  File        : ' + ADMIN_FILE);
  const trusted = trustedSerials(cfg);
  if (trusted.length) {
    console.log('  USB tin cậy : ' + trusted.join(', '));
  } else {
    console.log('  USB tin cậy : (chưa có) — chạy "dartc-website admin trust-usb"');
  }
  if (!cfg.sessionSecret) {
    console.log('  Cảnh báo    : thiếu sessionSecret — chạy "dartc-website admin reset"');
  }
}

function showLog() {
  let lines = [];
  try {
    lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').slice(-20);
  } catch {
    console.log('Chưa có log admin.');
    return;
  }

  if (!lines.length || !lines[0]) {
    console.log('Chưa có log admin.');
    return;
  }

  for (const line of lines) {
    try {
      const r = JSON.parse(line);
      const ts = new Date(r.t).toLocaleString('vi-VN');
      console.log(
        '  ' +
          ts.padEnd(20) +
          '  ' +
          String(r.ip || '-').padEnd(15) +
          '  ' +
          String(r.cmd || '').slice(0, 26).padEnd(26) +
          '  exit=' +
          r.code
      );
    } catch {
      /* bỏ qua dòng hỏng */
    }
  }
}

function adbDevices() {
  const r = spawnSync('adb', ['devices', '-l'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return [];
  return String(r.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('List of devices'))
    .map((line) => {
      const parts = line.split(/\s+/);
      const serial = parts[0] || '';
      const state = parts[1] || '';
      const kv = {};
      for (const p of parts.slice(2)) {
        const i = p.indexOf(':');
        if (i > 0) kv[p.slice(0, i)] = p.slice(i + 1);
      }
      return { serial, state, model: kv.model || '', product: kv.product || '', raw: line };
    })
    .filter((d) => d.serial);
}

function trustedSerials(cfg) {
  const list = Array.isArray(cfg && cfg.trustedUsbSerials) ? cfg.trustedUsbSerials : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

function trustUsb() {
  const devices = adbDevices().filter((d) => d.state === 'device');
  if (!devices.length) {
    console.error('Không thấy điện thoại USB nào đã authorize. Cắm USB, bật USB debugging, rồi thử lại.');
    process.exit(1);
  }

  const cfg = readConfig() || {};
  const list = trustedSerials(cfg);
  for (const d of devices) {
    if (!list.includes(d.serial)) list.push(d.serial);
  }
  cfg.trustedUsbSerials = list;
  if (!cfg.sessionSecret) cfg.sessionSecret = crypto.randomBytes(32).toString('hex');
  if (!cfg.version) cfg.version = crypto.randomBytes(8).toString('hex');
  if (typeof cfg.enabled !== 'boolean') cfg.enabled = false;
  writeConfig(cfg);

  console.log('');
  console.log('  Đã tin cậy thiết bị USB cho admin unlock:');
  for (const d of devices) {
    console.log(`    - ${d.serial}${d.model ? '  (' + d.model + ')' : ''}`);
  }
  console.log('  File: ' + ADMIN_FILE);
  console.log('');
}

function pushUnlockToPhone(serial, token) {
  const base = (process.env.PUBLIC_URL || PUBLIC_URL || 'https://dartc.site').replace(/\/+$/, '');
  const url = `dartcadmin://unlock?token=${encodeURIComponent(token)}&base=${encodeURIComponent(base)}`;
  const shellCmd = `am start -W -a android.intent.action.VIEW -d '${url.replace(/'/g, "'\\''")}' -n site.dartc.dartc_admin_app/.MainActivity`;
  const r = spawnSync(
    'adb',
    ['-s', serial, 'shell', shellCmd],
    { encoding: 'utf8', timeout: 15000 }
  );
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || '').trim() };
  return { ok: true };
}

function unlock() {
  const cfg = readConfig();
  if (!cfg) {
    console.error('Chưa có admin.json. Chạy: dartc-website admin reset');
    process.exit(1);
  }
  const trusted = trustedSerials(cfg);
  if (!trusted.length) {
    console.error('Chưa có điện thoại USB được tin cậy. Cắm điện thoại rồi chạy: dartc-website admin trust-usb');
    process.exit(1);
  }

  const devices = adbDevices();
  const authorized = devices.filter((d) => d.state === 'device');
  const matched = authorized.find((d) => trusted.includes(d.serial));
  if (!matched) {
    console.error('Không tìm thấy điện thoại USB đã tin cậy.');
    if (devices.length) {
      console.error('Thiết bị đang thấy:');
      for (const d of devices) console.error(`  - ${d.serial}  [${d.state}]${d.model ? ' ' + d.model : ''}`);
    } else {
      console.error('Không thấy thiết bị adb nào. Hãy cắm USB và bật USB debugging.');
    }
    console.error('Đăng ký lại bằng: dartc-website admin trust-usb');
    process.exit(1);
  }

  console.log(`  Đã nhận điện thoại tin cậy: ${matched.serial}${matched.model ? ' (' + matched.model + ')' : ''}`);
  const { cfg: newCfg, password } = reset({ silent: true });
  const token = makeToken(newCfg);

  console.log('');
  console.log('  Đã tạo mật khẩu admin mới và phiên unlock.');
  console.log('');
  console.log('    Mật khẩu : ' + password);
  console.log('    File     : ' + ADMIN_FILE);

  const pushed = pushUnlockToPhone(matched.serial, token);
  if (pushed.ok) {
    console.log('    App      : đã gửi unlock tới dartc admin app trên điện thoại');
  } else {
    console.log('    App      : chưa gửi được tới app (' + (pushed.error || 'unknown') + ')');
    console.log('               Bạn vẫn có thể nhập mật khẩu ở trên vào app.');
  }
  console.log('');
  console.log('  Mật khẩu chỉ hiện một lần. Đổi lại bất cứ lúc nào: dartc-website admin reset');
  console.log('');
}

const cmd = process.argv[2] || 'status';

switch (cmd) {
  case 'reset':
  case 'passwd':
    reset();
    break;
  case 'on':
    setEnabled(true);
    break;
  case 'off':
    setEnabled(false);
    break;
  case 'status':
    status();
    break;
  case 'log':
    showLog();
    break;
  case 'trust-usb':
  case 'trust':
    trustUsb();
    break;
  case 'unlock':
  case 'usb-unlock':
    unlock();
    break;
  default:
    console.error('Dùng: dartc-website admin [reset|on|off|status|log|trust-usb|unlock]');
    process.exit(1);
}
