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

function reset() {
  const password = crypto.randomBytes(18).toString('base64url');
  const { salt, hash } = hashPassword(password);
  const cfg = {
    salt,
    hash,
    enabled: true,
    version: crypto.randomBytes(8).toString('hex'),
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  writeConfig(cfg);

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
  default:
    console.error('Dùng: dartc-website admin [reset|on|off|status|log]');
    process.exit(1);
}
