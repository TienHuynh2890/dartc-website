'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const BRIDGE = path.join(__dirname, 'esp32-bridge.py');
const DEFAULT_PORT = '/dev/ttyACM0';
const DEFAULT_BAUD = 115200;

function now() { return Date.now(); }

function createEsp32(opts = {}) {
  const appDir = opts.appDir || path.resolve(__dirname, '..');
  const stateDir = opts.stateDir || path.join(appDir, 'data');
  const sketchDir = opts.sketchDir || path.join(appDir, 'esp32', 'dartc_rgb');
  const profileName = opts.profileName || 'dartc-rgb';

  let child = null;
  let port = process.env.ESP32_PORT || DEFAULT_PORT;
  let baud = Number(process.env.ESP32_BAUD || DEFAULT_BAUD);
  let connected = false;
  let lastError = null;
  let lastHello = null;
  let lastStatus = null;
  let lastSignal = null;
  let signalHistory = []; // last 50
  const sseClients = new Set();
  let flashJob = null; // { running, ok, output, startedAt, endedAt }

  function emit(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  }

  function pushSignal(obj) {
    lastSignal = obj;
    signalHistory.push(obj);
    if (signalHistory.length > 50) signalHistory.splice(0, signalHistory.length - 50);
    emit('signal', obj);
  }

  function setStatus(obj) {
    lastStatus = obj;
    emit('status', obj);
  }

  function handleLine(line) {
    let obj;
    try { obj = JSON.parse(line); } catch { obj = { type: 'serial', text: line }; }
    if (!obj || typeof obj !== 'object') obj = { type: 'serial', data: obj };

    if (obj.type === 'bridge') {
      if (obj.event === 'open') {
        connected = true;
        lastError = null;
        emit('bridge', { connected: true, port, baud });
      } else if (obj.event === 'closed') {
        connected = false;
        emit('bridge', { connected: false, port, baud });
      } else if (obj.event === 'error') {
        lastError = obj.message || 'bridge error';
        emit('bridge', { connected, error: lastError });
      }
      return;
    }

    if (obj.type === 'hello') {
      lastHello = obj;
      emit('hello', obj);
      return;
    }
    if (obj.type === 'status') {
      setStatus(obj);
      return;
    }
    if (obj.type === 'signal') {
      pushSignal(obj);
      return;
    }
    emit('message', obj);
  }

  function connect(newPort, newBaud) {
    if (newPort) port = String(newPort);
    if (newBaud) baud = Number(newBaud);
    if (child) return { ok: true, message: 'đã kết nối', port, baud };

    if (!fs.existsSync(BRIDGE)) {
      lastError = 'Thiếu lib/esp32-bridge.py';
      return { ok: false, error: lastError };
    }
    if (!fs.existsSync(port)) {
      lastError = `Không thấy cổng ${port}`;
      return { ok: false, error: lastError };
    }

    child = spawn('python3', [BRIDGE, '--port', port, '--baud', String(baud)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    connected = false;
    lastError = null;

    let outBuf = '';
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      let idx;
      while ((idx = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, idx).replace(/\r$/, '');
        outBuf = outBuf.slice(idx + 1);
        if (line.trim()) handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        lastError = msg.slice(0, 500);
        emit('bridge', { connected, error: lastError });
      }
    });
    child.on('exit', (code, signal) => {
      child = null;
      connected = false;
      emit('bridge', { connected: false, port, baud, code, signal });
    });

    return { ok: true, message: 'đang kết nối', port, baud };
  }

  function disconnect() {
    if (!child) return { ok: true, message: 'đã ngắt' };
    try { child.kill('SIGTERM'); } catch {}
    child = null;
    connected = false;
    emit('bridge', { connected: false, port, baud });
    return { ok: true, message: 'đã ngắt' };
  }

  function send(obj) {
    if (!child || !child.stdin.writable) return { ok: false, error: 'chưa kết nối ESP32' };
    try {
      child.stdin.write(JSON.stringify(obj) + '\n');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  function setLed(r, g, b) {
    r = Math.max(0, Math.min(255, Number(r) | 0));
    g = Math.max(0, Math.min(255, Number(g) | 0));
    b = Math.max(0, Math.min(255, Number(b) | 0));
    return send({ cmd: 'led', r, g, b });
  }

  function ledOff() { return send({ cmd: 'off' }); }
  function ping() { return send({ cmd: 'ping' }); }

  function status() {
    return {
      ok: true,
      connected,
      port,
      baud,
      lastError,
      lastHello,
      lastStatus,
      lastSignal,
      signalHistory: signalHistory.slice(-20),
      flash: flashJob ? { running: flashJob.running, ok: flashJob.ok, startedAt: flashJob.startedAt, endedAt: flashJob.endedAt, output: (flashJob.output || '').slice(-4000) } : null,
    };
  }

  function sseHandler(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(status())}\n\n`);
    sseClients.add(res);
    const keep = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch {}
    }, 15000);
    req.on('close', () => { clearInterval(keep); sseClients.delete(res); });
  }

  function findDartcTool() {
    const candidates = [
      process.env.DARTC_ESP32_TOOL,
      '/home/dartc/.local/bin/dartc-arduinoesp32sendbin',
      path.join(process.env.HOME || '', '.local/bin/dartc-arduinoesp32sendbin'),
      'dartc-arduinoesp32sendbin',
    ].filter(Boolean);
    for (const c of candidates) {
      if (c.includes(path.sep)) { if (fs.existsSync(c)) return c; }
      else {
        const r = spawnSync('which', [c], { encoding: 'utf8' });
        if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
      }
    }
    return null;
  }

  async function flash() {
    if (flashJob && flashJob.running) return { ok: false, error: 'đang flash, vui lòng đợi' };
    const tool = findDartcTool();
    if (!tool) return { ok: false, error: 'Không tìm thấy dartc-arduinoesp32sendbin' };
    if (!fs.existsSync(sketchDir)) return { ok: false, error: `Không thấy sketch: ${sketchDir}` };

    // Disconnect bridge so serial port is free
    disconnect();
    await new Promise(r => setTimeout(r, 800));

    flashJob = { running: true, ok: null, output: '', startedAt: now(), endedAt: null };
    emit('flash', { running: true, startedAt: flashJob.startedAt });

    const run = (args) => new Promise((resolve) => {
      const p = spawn(tool, args, { env: process.env, cwd: appDir });
      p.stdout.on('data', d => { flashJob.output += d.toString('utf8'); emit('flash', { running: true, chunk: d.toString('utf8') }); });
      p.stderr.on('data', d => { flashJob.output += d.toString('utf8'); emit('flash', { running: true, chunk: d.toString('utf8') }); });
      p.on('close', code => resolve(code));
    });

    try {
      // Ensure profile exists
      flashJob.output += `$ ${tool} add ${profileName} ${sketchDir}\n`;
      let code = await run(['add', profileName, sketchDir]);
      // add fails if exists - that's fine, try flash anyway
      flashJob.output += `$ ${tool} flash ${profileName} -p ${port}\n`;
      code = await run(['flash', profileName, '-p', port, '--force-build']);
      flashJob.ok = code === 0;
      flashJob.running = false;
      flashJob.endedAt = now();
      emit('flash', { running: false, ok: flashJob.ok, endedAt: flashJob.endedAt });
      if (flashJob.ok) {
        setTimeout(() => connect(port, baud), 1500);
      }
      return { ok: flashJob.ok, output: flashJob.output.slice(-4000) };
    } catch (e) {
      flashJob.ok = false;
      flashJob.running = false;
      flashJob.endedAt = now();
      flashJob.output += `\nLỗi: ${e.message}\n`;
      emit('flash', { running: false, ok: false, error: e.message });
      return { ok: false, error: e.message, output: flashJob.output.slice(-4000) };
    }
  }

  function shutdown() { disconnect(); }

  // Không tự mở cổng serial khi khởi động: giữ cổng trống cho việc nạp firmware.
  // Muốn tự kết nối, đặt ESP32_AUTO_CONNECT=1.
  if (process.env.ESP32_AUTO_CONNECT === '1') {
    setTimeout(() => {
      try { if (!child && fs.existsSync(port)) connect(port, baud); } catch {}
    }, 1200);
  }

  return { connect, disconnect, send, setLed, ledOff, ping, status, sseHandler, flash, shutdown, get port() { return port; } };
}

module.exports = { createEsp32 };
