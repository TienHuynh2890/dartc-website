#!/usr/bin/env node
'use strict';

/*
 * Supervisor nhỏ cho chế độ chạy nền không dùng systemd (macOS, Windows,
 * Linux không systemd). Nó chạy server.js và tự khởi động lại nếu server
 * thoát bất thường — tương đương Restart=on-failure của systemd.
 */

const path = require('node:path');
const { spawn } = require('node:child_process');

const APP_DIR = path.resolve(__dirname, '..');
const SERVER = path.join(APP_DIR, 'server.js');

let child = null;
let stopping = false;
let restarts = 0;

function startServer() {
  if (stopping) return;

  child = spawn(process.execPath, [SERVER], {
    cwd: APP_DIR,
    env: process.env,
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    console.error(`[supervisor] không chạy được server: ${err.message}`);
  });

  child.on('exit', (code, signal) => {
    if (stopping) {
      process.exit(0);
      return;
    }

    restarts += 1;
    const delay = Math.min(1000 * restarts, 5000);
    const reason = signal ? `tín hiệu ${signal}` : `mã ${code}`;
    console.error(`[supervisor] server thoát (${reason}); chạy lại sau ${delay} ms.`);
    setTimeout(startServer, delay);
  });
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[supervisor] nhận ${signal}, đang dừng server...`);
  if (child && !child.killed) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* bỏ qua */
    }
  }
  setTimeout(() => process.exit(0), 4000).unref();
}

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGHUP', () => stop('SIGHUP'));

startServer();
