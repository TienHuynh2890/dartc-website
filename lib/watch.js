#!/usr/bin/env node
'use strict';

/*
 * Dashboard `dartc-website visitors -w`.
 * Bản Node.js thuần, thay cho watch.py để chạy được trên Windows.
 */

const http = require('node:http');

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const RED = '\x1b[31m';

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const state = { tty: false, done: false };

function cleanup() {
  if (state.done) return;
  state.done = true;
  if (state.tty) {
    try {
      process.stdout.write('\x1b[?25h\x1b[?1049l');
    } catch {
      /* bỏ qua */
    }
  }
}

function visibleLen(text) {
  return text.replace(ANSI_RE, '').length;
}

function fit(text, width) {
  if (width <= 0) return '';
  if (visibleLen(text) <= width) return text;
  const plain = text.replace(ANSI_RE, '');
  if (width === 1) return '…';
  return plain.slice(0, width - 1) + '…';
}

function pad(text, width) {
  const clipped = fit(text, width);
  const missing = width - visibleLen(clipped);
  return clipped + ' '.repeat(Math.max(0, missing));
}

function fetchJson(port, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/__dartc/visitors',
        headers: { 'Cache-Control': 'no-store' },
        timeout,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
  });
}

function timeString(ms) {
  const date = new Date(Number(ms) || 0);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString('vi-VN', { hour12: false });
}

function buildFrame(data, width, height, showIp, showUa) {
  width = Math.max(46, width);
  const now = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  const lines = [];

  const title = '  dartc-website · Người ra vào';
  const gap = Math.max(1, width - title.length - now.length - 1);
  lines.push(BOLD + CYAN + title + RESET + ' '.repeat(gap) + DIM + now + RESET);
  lines.push(DIM + '─'.repeat(width) + RESET);

  const live = Number(data.live) || 0;
  const views = Number(data.views) || 0;
  const uniques = Number(data.uniques) || 0;
  lines.push(
    `  ${GREEN}●${RESET} ${BOLD}${live}${RESET} đang xem      ` +
      `${BOLD}${views}${RESET} lượt xem      ${BOLD}${uniques}${RESET} khách`
  );
  lines.push(DIM + '─'.repeat(width) + RESET);
  lines.push('  ' + DIM + 'GẦN ĐÂY' + RESET);

  const recent = Array.isArray(data.recent) ? data.recent : [];
  const timeW = 8;
  const ipW = showIp ? 18 : 0;
  const uaW = 9;
  const ccW = 3;
  const gaps = 2;
  let fixed = 2 + timeW + uaW + ccW + gaps * (showIp ? 4 : 3);
  if (showIp) fixed += ipW;
  const pathW = Math.max(12, width - fixed);

  let head = '  ' + pad('GIỜ', timeW);
  if (showIp) head += ' '.repeat(gaps) + pad('IP', ipW);
  head += ' '.repeat(gaps) + pad('ĐƯỜNG DẪN', pathW);
  head += ' '.repeat(gaps) + pad('MÁY', uaW);
  head += ' '.repeat(gaps) + pad('CC', ccW);
  lines.push(DIM + fit(head, width) + RESET);

  let maxRows = Math.max(3, height - 11);
  if (showUa) maxRows = Math.max(2, Math.floor((height - 11) / 2));

  recent.slice(0, maxRows).forEach((row, index) => {
    const path = String(row.path || '/').trim();
    const ua = String(row.ua || '?').trim();
    const cc = String(row.country || '-').trim() || '-';

    let line = '  ' + pad(timeString(row.t), timeW);
    if (showIp) line += ' '.repeat(gaps) + pad(String(row.ip || '-'), ipW);
    line += ' '.repeat(gaps) + pad(path, pathW);
    line += ' '.repeat(gaps) + pad(ua, uaW);
    line += ' '.repeat(gaps) + pad(cc.slice(0, ccW), ccW);
    line = fit(line, width);

    if (ua.toLowerCase() === 'bot') lines.push(YELLOW + line + RESET);
    else if (index === 0) lines.push(BOLD + line + RESET);
    else lines.push(line);

    if (showUa) {
      const full = String(row.uaFull || '').replace(/\s+/g, ' ').trim();
      if (full) {
        lines.push(
          ' '.repeat(timeW + 4) +
            DIM +
            'UA  ' +
            RESET +
            DIM +
            fit(full, width - timeW - 8) +
            RESET
        );
      }
    }
  });

  if (!recent.length) {
    lines.push('');
    lines.push('  ' + DIM + 'Chưa có lượt truy cập nào.' + RESET);
  }

  lines.push(DIM + '─'.repeat(width) + RESET);
  let footer = '  Cập nhật mỗi 2 giây · Ctrl+C để thoát';
  if (!showIp) footer += ' · -i để xem IP';
  if (!showUa) footer += ' · -u để xem UA';
  lines.push(DIM + fit(footer, width) + RESET);

  return lines;
}

function draw(data, width, height, showIp, showUa) {
  const frame = buildFrame(data, width, height, showIp, showUa);
  process.stdout.write('\x1b[H' + frame.join('\n') + '\x1b[0J');
}

function plainFrame(data, width, showIp, showUa) {
  return buildFrame(data, width, 999, showIp, showUa)
    .join('\n')
    .replace(ANSI_RE, '');
}

function parseArgs(argv) {
  const args = { port: 8080, interval: 2, ip: false, ua: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') args.port = Number(argv[++i]) || 8080;
    else if (arg === '--interval') args.interval = Number(argv[++i]) || 2;
    else if (arg === '--ip') args.ip = true;
    else if (arg === '--ua') args.ua = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tty = Boolean(process.stdout.isTTY);
  state.tty = tty;

  const stop = () => {
    cleanup();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', stop);

  if (tty) {
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b]0;dartc-website · Người ra vào\x07');
  }

  try {
    for (;;) {
      const width = process.stdout.columns || 100;
      const height = process.stdout.rows || 30;

      let data;
      let error = false;
      try {
        data = await fetchJson(args.port);
      } catch {
        data = { live: 0, views: 0, uniques: 0, recent: [] };
        error = true;
      }

      if (tty) {
        if (error) {
          process.stdout.write(
            '\x1b[H' + RED + BOLD + '  Không kết nối được tới website.' + RESET + '\x1b[0J'
          );
        } else {
          draw(data, width, height, args.ip, args.ua);
        }
      } else if (error) {
        console.log('Không kết nối được tới website.');
      } else {
        console.log(plainFrame(data, width, args.ip, args.ua));
        console.log('');
      }

      await new Promise((resolve) => setTimeout(resolve, Math.max(500, args.interval * 1000)));
    }
  } catch (err) {
    if (err && err.code === 'EPIPE') return;
    throw err;
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  cleanup();
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
