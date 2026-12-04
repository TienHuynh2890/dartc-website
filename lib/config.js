'use strict';

/*
 * Cấu hình dùng chung cho server, CLI và supervisor.
 *
 * Thứ tự chọn thư mục trạng thái (chứa visits.json, admin.json, log, pid):
 *   1. biến môi trường STATE_DIR
 *   2. /var/lib/dartc trên Linux nếu thư mục đã tồn tại và ghi được
 *      (giữ tương thích với bản chạy systemd trên Raspberry Pi)
 *   3. <thư mục dự án>/data
 *
 * Nhờ vậy cùng một mã nguồn chạy được trên Linux, macOS và Windows mà
 * không cần sửa đường dẫn.
 */

const fs = require('node:fs');
const path = require('node:path');

const APP_DIR = path.resolve(__dirname, '..');
const DEFAULT_PORT = 8080;
const LEGACY_STATE_DIR = '/var/lib/dartc';

function isDirectoryWritable(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultStateDir() {
  const fromEnv = process.env.STATE_DIR;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());

  if (process.platform === 'linux' && isDirectoryWritable(LEGACY_STATE_DIR)) {
    return LEGACY_STATE_DIR;
  }

  return path.join(APP_DIR, 'data');
}

function resolvePort(value) {
  const n = Number(value || process.env.PORT || DEFAULT_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

function siteRootFile() {
  return path.join(APP_DIR, '.site-root');
}

module.exports = {
  APP_DIR,
  DEFAULT_PORT,
  defaultStateDir,
  isDirectoryWritable,
  resolvePort,
  siteRootFile,
};
