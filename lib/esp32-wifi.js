'use strict';

/*
 * esp32-wifi — quản lý các board ESP32 kết nối qua WiFi (không cần USB).
 *
 * Thiết bị tự gửi heartbeat/poll lên server. Server giữ danh sách thiết bị,
 * hàng đợi lệnh, và trạng thái gần nhất để trang web hiển thị/điều khiển.
 *
 * Xác thực thiết bị bằng header X-Dartc-Token (hoặc ?token=).
 * Token lấy từ DARTC_ESP_TOKEN, mặc định giống firmware.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_TOKEN = 'dartc-c6-wifi-2026';
const OFFLINE_MS = 45000;
const MAX_QUEUE = 20;
const MAX_DEVICES = 32;

function createEsp32Wifi(opts = {}) {
  const stateDir = opts.stateDir || path.join(__dirname, '..', 'data');
  const token = String(opts.token || process.env.DARTC_ESP_TOKEN || DEFAULT_TOKEN);
  // Mã phụ cho trình duyệt (tuỳ chọn). Đặt DARTC_WIFI_UI_TOKEN để bắt buộc
  // nhập mã khi điều khiển từ xa; bỏ trống = mở như các endpoint cũ.
  const uiToken = String(opts.uiToken || process.env.DARTC_WIFI_UI_TOKEN || '');
  const file = path.join(stateDir, 'esp32-wifi.json');

  const devices = new Map(); // id -> device
  const queues = new Map();  // id -> [command]
  const streams = new Map(); // id -> Set<ServerResponse> (SSE stream)
  let saveTimer = null;

  function now() { return Date.now(); }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const d of raw.devices || []) {
        if (!d || typeof d.id !== 'string') continue;
        devices.set(d.id, { ...d, lastSeen: 0, online: false });
      }
    } catch {
      /* chưa có file hoặc file hỏng: bắt đầu rỗng */
    }
  }

  function persist() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const list = [...devices.values()].map(({ online, ...d }) => d);
      fs.writeFileSync(file, JSON.stringify({ version: 1, devices: list }, null, 2));
    } catch {
      /* không chặn server nếu đĩa lỗi */
    }
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, 500);
    if (saveTimer.unref) saveTimer.unref();
  }

  function checkToken(req, url) {
    let given = req.headers['x-dartc-token'] || (url && url.searchParams.get('token')) || '';
    const auth = String(req.headers.authorization || '');
    if (!given && auth.toLowerCase().startsWith('bearer ')) given = auth.slice(7).trim();
    given = String(given);
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Kiểm tra mã trình duyệt. Không cấu hình uiToken => cho qua.
  function checkUi(req, url) {
    if (!uiToken) return true;
    const given = String(
      req.headers['x-dartc-ui'] || (url && url.searchParams.get('ui')) || ''
    );
    const a = Buffer.from(given);
    const b = Buffer.from(uiToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function validId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 64 && /^[A-Za-z0-9._:-]+$/.test(id);
  }

  function upsert(id, patch = {}) {
    if (!validId(id)) throw new Error('id không hợp lệ');
    let d = devices.get(id);
    if (!d) {
      if (devices.size >= MAX_DEVICES) throw new Error('quá nhiều thiết bị');
      d = {
        id,
        firstSeen: now(),
        firmware: 'unknown',
        version: 0,
        chip: '',
        ip: '',
        mac: '',
        rssi: 0,
        heap: 0,
        uptime: 0,
        state: {},
      };
      devices.set(id, d);
    }
    const clean = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (typeof v === 'string') clean[k] = v.slice(0, 200);
      else if (typeof v === 'number' && Number.isFinite(v)) clean[k] = v;
      else if (typeof v === 'boolean') clean[k] = v;
      else if (v && typeof v === 'object' && (k === 'state' || k === 'lastAck' || k === 'lastCommand')) clean[k] = v;
    }
    Object.assign(d, clean, { lastSeen: now(), online: true });
    scheduleSave();
    return d;
  }

  function isOnline(d) {
    return d && now() - Number(d.lastSeen || 0) < OFFLINE_MS;
  }

  function list() {
    return [...devices.values()]
      .map((d) => ({
        ...d,
        online: isOnline(d),
        queued: (queues.get(d.id) || []).length,
      }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  function get(id) {
    const d = devices.get(id);
    return d ? { ...d, online: isOnline(d), queued: (queues.get(id) || []).length } : null;
  }

  function sanitizeCommand(command) {
    if (!command || typeof command !== 'object') throw new Error('command không hợp lệ');
    const cmd = String(command.cmd || '');
    const allowed = new Set(['ping', 'off', 'led', 'relay', 'pulse']);
    if (!allowed.has(cmd)) throw new Error('lệnh không hỗ trợ: ' + cmd);
    const out = { cmd };
    if (cmd === 'led' || cmd === 'relay') {
      if (typeof command.on !== 'boolean') throw new Error('thiếu "on" (true/false)');
      out.on = command.on;
    }
    if (cmd === 'pulse') {
      const ms = Number(command.ms);
      out.ms = Math.max(50, Math.min(10000, Number.isFinite(ms) ? Math.round(ms) : 500));
    }
    return out;
  }

  function attachStream(id, res) {
    if (!streams.has(id)) streams.set(id, new Set());
    streams.get(id).add(res);
  }
  function detachStream(id, res) {
    const set = streams.get(id);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) streams.delete(id);
  }
  function pushStream(id, payload) {
    const set = streams.get(id);
    if (!set || set.size === 0) return 0;
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    let n = 0;
    for (const res of [...set]) {
      try { res.write(data); n++; } catch { set.delete(res); try { res.end(); } catch {} }
    }
    if (set.size === 0) streams.delete(id);
    return n;
  }

  function enqueue(id, command) {
    if (!devices.has(id)) throw new Error('thiết bị chưa đăng ký');
    const cmd = {
      ...sanitizeCommand(command),
      cmdId: `${now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      ts: now(),
    };

    // Đẩy thẳng qua SSE stream nếu có (gần như tức thì, không đợi poll).
    const streamed = pushStream(id, cmd);
    if (streamed === 0) {
      const q = queues.get(id) || [];
      q.push(cmd);
      while (q.length > MAX_QUEUE) q.shift();
      queues.set(id, q);
    }

    const d = devices.get(id);
    d.lastCommand = cmd;
    scheduleSave();
    return { ...cmd, streamed: streamed > 0 };
  }

  function take(id) {
    const q = queues.get(id) || [];
    if (q.length === 0) return null;
    const cmd = q[0];
    // Chỉ xoá khi đã gửi lâu (phòng client mất kết nối sau khi server gửi).
    // Ack sẽ xoá chính xác theo cmdId.
    if (!cmd.sentAt) cmd.sentAt = now();
    else if (now() - cmd.sentAt < 3000) return cmd; // chưa tới lúc gửi lại
    else cmd.sentAt = now(); // gửi lại
    return cmd;
  }

  function removeQueued(id, cmdId) {
    const q = queues.get(id) || [];
    const idx = q.findIndex((c) => c.cmdId === cmdId);
    if (idx >= 0) q.splice(idx, 1);
    if (q.length === 0) queues.delete(id);
  }

  // Long-poll: giữ request tới khi có lệnh hoặc hết thời gian chờ.
  function waitForCommand(id, timeoutMs = 20000) {
    const deadline = now() + Math.max(500, Math.min(30000, timeoutMs));
    return new Promise((resolve) => {
      const tick = () => {
        const cmd = take(id);
        if (cmd) return resolve(cmd);
        if (now() >= deadline) return resolve(null);
        const t = setTimeout(tick, 60);
        if (t.unref) t.unref();
      };
      tick();
    });
  }

  function ack(id, data = {}) {
    const prev = devices.get(id);
    const cmdId = data.cmdId ? String(data.cmdId).slice(0, 80) : '';
    if (cmdId) removeQueued(id, cmdId);
    const patch = {
      lastAck: {
        cmdId,
        ok: !!data.ok,
        message: data.message ? String(data.message).slice(0, 200) : '',
        at: now(),
      },
    };
    if (data.state && typeof data.state === 'object') patch.state = data.state;
    else if (prev && prev.state) patch.state = prev.state;
    return upsert(id, patch);
  }
  function remove(id) {
    const existed = devices.delete(id);
    queues.delete(id);
    if (existed) scheduleSave();
    return existed;
  }

  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    persist();
  }

  load();

  return {
    token,
    uiToken,
    offlineMs: OFFLINE_MS,
    checkToken,
    checkUi,
    upsert,
    list,
    get,
    enqueue,
    take,
    waitForCommand,
    ack,
    attachStream,
    detachStream,
    remove,
    flush,
  };
}

module.exports = { createEsp32Wifi, DEFAULT_TOKEN, OFFLINE_MS };
