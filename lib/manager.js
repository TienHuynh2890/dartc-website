'use strict';

/*
 * Quản lý vòng đời website trên mọi hệ điều hành.
 *
 * - Linux + unit systemd đã cài: dùng systemctl, giữ nguyên cách chạy trên Pi.
 * - Còn lại (Linux không systemd, macOS, Windows): chạy nền bằng tiến trình
 *   tách rời (detached) + file PID, có supervisor tự khởi động lại server.
 *
 * Không dùng bash, tmux hay python nên chạy được trên Windows.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { APP_DIR, defaultStateDir, resolvePort } = require('./config');

const WEBSITE_UNIT = 'dartc-website';
const TUNNEL_UNIT = 'dartc-tunnel';
const IS_WINDOWS = process.platform === 'win32';

function context(overrides = {}) {
  const stateDir = path.resolve(overrides.stateDir || defaultStateDir());
  return {
    appDir: overrides.appDir || APP_DIR,
    stateDir,
    port: resolvePort(overrides.port),
    host: overrides.host || process.env.HOST || '127.0.0.1',
    websitePid: path.join(stateDir, 'dartc-website.pid'),
    tunnelPid: path.join(stateDir, 'dartc-tunnel.pid'),
    websiteLog: path.join(stateDir, 'dartc-website.log'),
    tunnelLog: path.join(stateDir, 'dartc-tunnel.log'),
    siteRootFile: path.join(overrides.appDir || APP_DIR, '.site-root'),
    cloudflaredConfig:
      overrides.cloudflaredConfig ||
      process.env.CLOUDFLARED_CONFIG ||
      path.join(overrides.appDir || APP_DIR, 'cloudflared', 'config.yml'),
  };
}

function ensureStateDir(ctx) {
  fs.mkdirSync(ctx.stateDir, { recursive: true });
}

function commandExists(name) {
  const finder = IS_WINDOWS ? 'where' : 'which';
  const result = spawnSync(finder, [name], { stdio: 'ignore' });
  return result.status === 0;
}

function systemdUnitExists(unit) {
  if (process.platform !== 'linux') return false;
  return [
    `/etc/systemd/system/${unit}.service`,
    `/lib/systemd/system/${unit}.service`,
    `/usr/lib/systemd/system/${unit}.service`,
  ].some((file) => fs.existsSync(file));
}

function useSystemd(ctx = context()) {
  if (process.env.DART_WEBSITE_NO_SYSTEMD === '1') return false;
  return process.platform === 'linux' && systemdUnitExists(WEBSITE_UNIT) && commandExists('systemctl');
}

function hasTunnelSystemd() {
  return process.platform === 'linux' && systemdUnitExists(TUNNEL_UNIT) && commandExists('systemctl');
}

function systemdActive(unit) {
  if (!commandExists('systemctl')) return false;
  return spawnSync('systemctl', ['is-active', '--quiet', unit], { stdio: 'ignore' }).status === 0;
}

function asRoot(command, args) {
  if (IS_WINDOWS) return spawnSync(command, args, { stdio: 'inherit' });
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (uid === 0) return spawnSync(command, args, { stdio: 'inherit' });
  return spawnSync('sudo', [command, ...args], { stdio: 'inherit' });
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function writePid(file, pid) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${pid}\n`);
}

function removePid(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* không có file */
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function health(port, timeout = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/healthz', timeout },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitHealth(port, attempts = 30, delay = 500) {
  for (let i = 0; i < attempts; i++) {
    if (await health(port)) return true;
    await sleep(delay);
  }
  return false;
}

function tailFile(file, lines = 30) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trimEnd();
    return raw.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function openLog(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return fs.openSync(file, 'a');
}

function spawnDetached(ctx, script, args, logFile, extraEnv) {
  ensureStateDir(ctx);
  const fd = openLog(logFile);
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ctx.appDir,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
    env: Object.assign({}, process.env, extraEnv),
  });
  child.unref();
  try {
    fs.closeSync(fd);
  } catch {
    /* bỏ qua */
  }
  return child.pid;
}

function spawnDetachedCommand(ctx, command, args, logFile, extraEnv) {
  ensureStateDir(ctx);
  const fd = openLog(logFile);
  const child = spawn(command, args, {
    cwd: ctx.appDir,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
    env: Object.assign({}, process.env, extraEnv),
  });
  child.unref();
  try {
    fs.closeSync(fd);
  } catch {
    /* bỏ qua */
  }
  return child.pid;
}

function serverEnv(ctx) {
  return {
    HOST: ctx.host,
    PORT: String(ctx.port),
    STATE_DIR: ctx.stateDir,
    DART_WEBSITE_MANAGED: '1',
  };
}

async function terminate(pid, label) {
  if (!isAlive(pid)) return;
  if (IS_WINDOWS) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* đã thoát */
    }
  }
  for (let i = 0; i < 20; i++) {
    if (!isAlive(pid)) return;
    await sleep(250);
  }
  if (isAlive(pid) && !IS_WINDOWS) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* bỏ qua */
    }
  }
  if (label) {
    // Không ném lỗi: dừng dịch vụ phải "best effort".
  }
}

function tunnelEnabled(ctx) {
  const env = String(process.env.TUNNEL || '').trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(env)) return false;
  if (!commandExists('cloudflared')) return false;
  if (!fs.existsSync(ctx.cloudflaredConfig)) return false;
  // TUNNEL=1: bật rõ ràng. Mặc định: tự bật nếu đã có cloudflared + config.
  return true;
}

/* ------------------------------------------------------------------ */
/* start                                                              */
/* ------------------------------------------------------------------ */

async function startSystemd(ctx) {
  if (systemdActive(WEBSITE_UNIT) && (await health(ctx.port))) {
    return { ok: true, changed: false, message: 'dartc-website đang chạy sẵn.' };
  }

  const started = asRoot('systemctl', ['start', WEBSITE_UNIT]);
  if (started.status !== 0) {
    throw new Error('Không khởi động được systemd unit dartc-website.');
  }
  if (!(await waitHealth(ctx.port))) {
    throw new Error(`Web server không phản hồi trên cổng ${ctx.port}.`);
  }

  if (hasTunnelSystemd()) {
    asRoot('systemctl', ['start', TUNNEL_UNIT]);
  }
  return { ok: true, changed: true, message: 'Đã khởi động website.' };
}

async function startDetached(ctx) {
  const oldPid = readPid(ctx.websitePid);
  if (isAlive(oldPid) && (await health(ctx.port))) {
    return { ok: true, changed: false, message: 'dartc-website đang chạy sẵn.' };
  }
  if (oldPid && !isAlive(oldPid)) removePid(ctx.websitePid);

  if (await health(ctx.port)) {
    return {
      ok: true,
      changed: false,
      message: `Cổng ${ctx.port} đã có một web server khác phản hồi; không khởi động trùng.`,
    };
  }

  const supervisor = path.join(ctx.appDir, 'lib', 'supervisor.js');
  const pid = spawnDetached(ctx, supervisor, [], ctx.websiteLog, serverEnv(ctx));
  writePid(ctx.websitePid, pid);

  if (!(await waitHealth(ctx.port, 40, 500))) {
    await terminate(pid);
    removePid(ctx.websitePid);
    const log = tailFile(ctx.websiteLog, 20);
    throw new Error(
      `Web server không khởi động được trên cổng ${ctx.port}.` +
        (log ? `\n\n--- log cuối ---\n${log}` : '')
    );
  }

  if (tunnelEnabled(ctx)) {
    const tunnelPid = spawnDetachedCommand(
      ctx,
      'cloudflared',
      ['tunnel', '--config', ctx.cloudflaredConfig, 'run'],
      ctx.tunnelLog,
      {}
    );
    writePid(ctx.tunnelPid, tunnelPid);
  }

  return { ok: true, changed: true, message: 'Đã khởi động website.' };
}

async function start(overrides = {}) {
  const ctx = context(overrides);
  if (useSystemd(ctx)) return startSystemd(ctx);
  return startDetached(ctx);
}

/* ------------------------------------------------------------------ */
/* stop / restart                                                     */
/* ------------------------------------------------------------------ */

async function stop(overrides = {}) {
  const ctx = context(overrides);
  if (useSystemd(ctx)) {
    if (hasTunnelSystemd()) asRoot('systemctl', ['stop', TUNNEL_UNIT]);
    asRoot('systemctl', ['stop', WEBSITE_UNIT]);
    return { ok: true, message: 'Đã dừng website.' };
  }

  const tunnelPid = readPid(ctx.tunnelPid);
  const websitePid = readPid(ctx.websitePid);
  if (!isAlive(websitePid) && !isAlive(tunnelPid)) {
    removePid(ctx.websitePid);
    removePid(ctx.tunnelPid);
    return { ok: true, message: 'dartc-website không chạy.' };
  }

  if (isAlive(tunnelPid)) await terminate(tunnelPid, 'tunnel');
  if (isAlive(websitePid)) await terminate(websitePid, 'website');
  removePid(ctx.websitePid);
  removePid(ctx.tunnelPid);
  return { ok: true, message: 'Đã dừng website.' };
}

async function restart(overrides = {}) {
  await stop(overrides);
  await sleep(700);
  return start(overrides);
}

/* ------------------------------------------------------------------ */
/* status                                                             */
/* ------------------------------------------------------------------ */

async function status(overrides = {}) {
  const ctx = context(overrides);
  const systemd = useSystemd(ctx);
  const websitePid = readPid(ctx.websitePid);
  const tunnelPid = readPid(ctx.tunnelPid);

  const info = {
    mode: systemd ? 'systemd' : 'process',
    port: ctx.port,
    stateDir: ctx.stateDir,
    website: 'stopped',
    tunnel: 'off',
    health: await health(ctx.port),
    pid: null,
    root: null,
  };

  if (systemd) {
    info.website = systemdActive(WEBSITE_UNIT) ? 'active' : 'stopped';
    info.tunnel = hasTunnelSystemd() ? (systemdActive(TUNNEL_UNIT) ? 'active' : 'stopped') : 'off';
  } else {
    info.website = isAlive(websitePid) ? 'active' : 'stopped';
    info.pid = isAlive(websitePid) ? websitePid : null;
    info.tunnel = isAlive(tunnelPid) ? 'active' : 'off';
  }

  try {
    info.root = fs.readFileSync(ctx.siteRootFile, 'utf8').trim() || null;
  } catch {
    info.root = null;
  }

  return info;
}

function statusLines(info) {
  const lines = [];
  lines.push(`  Chế độ          : ${info.mode === 'systemd' ? 'systemd' : 'tiến trình nền'}`);
  lines.push(`  Web server      : ${info.website === 'active' ? 'đang chạy' : 'đã dừng'}`);
  lines.push(`  Health          : ${info.health ? 'ok' : 'không phản hồi'}`);
  lines.push(`  Cổng            : ${info.port}`);
  lines.push(`  Thư mục phục vụ : ${info.root || '(mặc định public/)'}`);
  lines.push(`  Dữ liệu         : ${info.stateDir}`);
  if (info.tunnel !== 'off') {
    lines.push(`  Cloudflare      : ${info.tunnel === 'active' ? 'đang chạy' : 'đã dừng'}`);
  }
  if (info.pid) lines.push(`  PID             : ${info.pid}`);
  return lines;
}

/* ------------------------------------------------------------------ */
/* logs                                                               */
/* ------------------------------------------------------------------ */

function followFiles(files, lines = 50) {
  return new Promise((resolve) => {
    const positions = new Map();

    const readNew = (file, initial) => {
      try {
        const stat = fs.statSync(file);
        let position = positions.get(file);
        if (position === undefined) {
          const start = Math.max(0, stat.size - 64 * 1024);
          position = start;
        }
        if (stat.size < position) position = 0;
        if (stat.size === position) {
          positions.set(file, position);
          return;
        }
        const fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(stat.size - position);
        fs.readSync(fd, buffer, 0, buffer.length, position);
        fs.closeSync(fd);
        let text = buffer.toString('utf8');
        if (initial) {
          const rows = text.trimEnd().split(/\r?\n/).slice(-lines);
          text = rows.join('\n') + '\n';
        }
        positions.set(file, stat.size);
        if (text.trim()) process.stdout.write(text);
      } catch {
        positions.set(file, 0);
      }
    };

    for (const file of files) {
      process.stdout.write(`--- ${path.basename(file)} ---\n`);
      readNew(file, true);
    }

    const onChange = () => {
      for (const file of files) readNew(file, false);
    };

    const timer = setInterval(onChange, 700);
    const stop = () => {
      clearInterval(timer);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

async function logs(overrides = {}, lines = 50, follow = true) {
  const ctx = context(overrides);
  if (useSystemd(ctx)) {
    const units = hasTunnelSystemd() ? ['-u', WEBSITE_UNIT, '-u', TUNNEL_UNIT] : ['-u', WEBSITE_UNIT];
    const args = [...units, '-n', String(lines)];
    if (follow) args.push('-f');
    else args.push('--no-pager');
    const child = spawn('journalctl', args, { stdio: 'inherit' });
    return new Promise((resolve) => child.on('close', resolve));
  }

  const files = [ctx.websiteLog, ctx.tunnelLog].filter((file) => fs.existsSync(file));
  if (!files.length) {
    process.stdout.write('Chưa có file log. Hãy chạy: dartc-website start\n');
    return;
  }
  if (!follow) {
    for (const file of files) {
      const text = tailFile(file, lines);
      if (text) process.stdout.write(`--- ${path.basename(file)} ---\n${text}\n`);
    }
    return;
  }
  process.stdout.write('Nhấn Ctrl+C để thoát log.\n');
  await followFiles(files, lines);
}

function readLogText(ctx, lines = 100) {
  if (useSystemd(ctx)) {
    const units = hasTunnelSystemd() ? ['-u', WEBSITE_UNIT, '-u', TUNNEL_UNIT] : ['-u', WEBSITE_UNIT];
    const result = spawnSync('journalctl', [...units, '-n', String(lines), '--no-pager'], {
      encoding: 'utf8',
    });
    return (result.stdout || '').trim() || '(không có log)';
  }

  const parts = [];
  for (const file of [ctx.websiteLog, ctx.tunnelLog]) {
    const text = tailFile(file, lines);
    if (text) parts.push(`--- ${path.basename(file)} ---\n${text}`);
  }
  return parts.join('\n\n') || '(chưa có log)';
}

/* ------------------------------------------------------------------ */
/* site root                                                          */
/* ------------------------------------------------------------------ */

function currentRoot(overrides = {}) {
  const ctx = context(overrides);
  try {
    const saved = fs.readFileSync(ctx.siteRootFile, 'utf8').trim();
    if (saved) return path.resolve(saved);
  } catch {
    /* chưa cấu hình */
  }
  return path.join(ctx.appDir, 'public');
}

function setRoot(dir, overrides = {}) {
  const ctx = context(overrides);
  fs.writeFileSync(ctx.siteRootFile, path.resolve(dir) + '\n');
}

module.exports = {
  TUNNEL_UNIT,
  WEBSITE_UNIT,
  commandExists,
  context,
  currentRoot,
  ensureStateDir,
  health,
  isAlive,
  readLogText,
  readPid,
  restart,
  setRoot,
  start,
  status,
  statusLines,
  stop,
  logs,
  tailFile,
  tunnelEnabled,
  useSystemd,
  waitHealth,
};
