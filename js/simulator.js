// A fake ELM327 + Golf Mk7 1.4 TSI engine ECU with a weak cylinder-3 injector.
// Lets you try the whole app without a car. Replies as an ELM327 with ATH1/ATS1 would.

import { PIDS, toIsoTpFrames, hex } from './obd.js';

const VIN = 'SIMULATED0VW12345';

export class SimulatorTransport {
  constructor() {
    this.label = 'Simulator (no car)';
    this._data = () => {};
    this._close = () => {};
    this.t0 = performance.now();
    this.codes = [0x0303, 0x0171];
    this.pendingCodes = [0x0303];
    this.misfire = { 0xa2: 2, 0xa3: 1, 0xa4: 37, 0xa5: 0 };
    this.monitorTimer = null;
  }

  static supported() { return true; }
  onData(cb) { this._data = cb; }
  onClose(cb) { this._close = cb; }
  async connect() {}
  async disconnect() { this._stopMonitor(); this._close(); }

  async write(text) {
    if (this.monitorTimer) { this._stopMonitor(); this._reply('STOPPED\r\r>'); return; }
    const cmd = text.replace(/\s+/g, '').toUpperCase();
    if (!cmd) return;
    setTimeout(() => this._handle(cmd), 15 + Math.random() * 20);
  }

  _reply(s) { this._data(s); }

  _frames(id, data) {
    return toIsoTpFrames(data).map((f) => `${id} ${f.map((b) => hex(b)).join(' ')}`).join('\r');
  }

  _send(id, data) { this._reply(`${this._frames(id, data)}\r\r>`); }

  _state() {
    const t = (performance.now() - this.t0) / 1000;
    const rev = Math.max(0, Math.sin(t / 6)) ** 3; // occasional blips of throttle
    const rpm = 780 + rev * 2200 + (Math.random() - 0.5) * 40 - (Math.random() < 0.08 ? 90 : 0);
    // Cylinder 3 runs lean, so the ECU adds fuel overall.
    this.misfire[0xa4] += Math.random() < 0.01 ? 1 : 0;
    return {
      t, rpm,
      load: 22 + rev * 50 + Math.random() * 2,
      coolant: Math.min(90, 40 + t * 0.8),
      stft: 6 + Math.sin(t * 1.7) * 4 + (Math.random() - 0.5) * 3,
      ltft: 9.4,
      maf: 3.2 + rev * 18,
      lambda: 1 + Math.sin(t * 2.3) * 0.02 + (Math.random() < 0.08 ? 0.06 : 0),
      rail: 48 + rev * 90 + Math.random() * 3,
      timing: 8 + rev * 18 + (Math.random() - 0.5) * 2,
      tps: 14 + rev * 40,
      volts: 14.1 + (Math.random() - 0.5) * 0.1,
    };
  }

  _encodePid(pid) {
    const s = this._state();
    const u16 = (v) => { const n = Math.max(0, Math.min(65535, Math.round(v))); return [n >> 8, n & 0xff]; };
    const u8 = (v) => [Math.max(0, Math.min(255, Math.round(v)))];
    const trimB = (pct) => u8(pct * 128 / 100 + 128);
    switch (pid) {
      case 0x03: return [s.coolant < 60 ? 1 : 2, 0]; // 2 bytes (bank 1, bank 2)
      case 0x04: return u8(s.load * 255 / 100);
      case 0x05: return u8(s.coolant + 40);
      case 0x06: return trimB(s.stft);
      case 0x07: return trimB(s.ltft);
      case 0x0b: return u8(30 + s.load * 0.7);
      case 0x0c: return u16(s.rpm * 4);
      case 0x0d: return [0];
      case 0x0e: return u8((s.timing + 64) * 2);
      case 0x0f: return u8(28 + 40);
      case 0x10: return u16(s.maf * 100);
      case 0x11: return u8(s.tps * 255 / 100);
      case 0x1f: return u16(s.t);
      case 0x23: return u16(s.rail * 10);
      case 0x33: return [101];
      case 0x34: return [...u16(s.lambda * 32768), 0x80, 0x00];
      case 0x42: return u16(s.volts * 1000);
      case 0x44: return u16(32768);
      case 0x46: return u8(12 + 40);
      case 0x5c: return u8(s.coolant - 5 + 40);
      default: return null;
    }
  }

  _supported(base) {
    const bits = [0, 0, 0, 0];
    const set = (p) => { const i = p - base - 1; if (i >= 0 && i < 32) bits[i >> 3] |= 0x80 >> (i & 7); };
    for (const p of Object.keys(PIDS).map(Number)) if (this._encodePid(p)) set(p);
    if (base < 0x60) set(base + 0x20); // "next range supported"
    return bits;
  }

  _dtcBytes(list) { return list.flatMap((c) => [c >> 8, c & 0xff]); }

  _handle(cmd) {
    if (cmd.startsWith('AT')) {
      if (cmd === 'ATZ') return this._reply('\r\rELM327 v1.5 (simulator)\r\r>');
      if (cmd === 'ATRV') return this._reply(`${this._state().volts.toFixed(1)}V\r\r>`);
      if (cmd === 'ATDP') return this._reply('ISO 15765-4 (CAN 11/500)\r\r>');
      if (cmd === 'ATI') return this._reply('ELM327 v1.5 (simulator)\r\r>');
      if (cmd === 'ATMA') return this._startMonitor();
      return this._reply('OK\r\r>');
    }
    if (!/^[0-9A-F]+$/.test(cmd) || cmd.length % 2) return this._reply('?\r\r>');
    const b = cmd.match(/../g).map((h) => parseInt(h, 16));
    const [sid, pid] = b;
    if (sid === 0x01) {
      if ([0x00, 0x20, 0x40, 0x60].includes(pid)) return this._send('7E8', [0x41, pid, ...this._supported(pid)]);
      const out = [0x41];
      for (const p of b.slice(1, 7)) { // up to 6 PIDs per request, like a real ECU
        const data = this._encodePid(p);
        if (data) out.push(p, ...data);
      }
      return out.length > 1 ? this._send('7E8', out) : this._reply('NO DATA\r\r>');
    }
    if (sid === 0x03) {
      return this._reply(`${this._frames('7E8', [0x43, this.codes.length, ...this._dtcBytes(this.codes)])}\r${this._frames('7E9', [0x43, 0])}\r\r>`);
    }
    if (sid === 0x07) return this._send('7E8', [0x47, this.pendingCodes.length, ...this._dtcBytes(this.pendingCodes)]);
    if (sid === 0x0a) return this._send('7E8', [0x4a, 0]);
    if (sid === 0x04) {
      this.codes = []; this.pendingCodes = [];
      for (const k of Object.keys(this.misfire)) this.misfire[k] = 0;
      return this._send('7E8', [0x44]);
    }
    if (sid === 0x06 && pid >= 0xa1 && pid <= 0xa5) {
      const v = pid === 0xa1 ? Object.values(this.misfire).reduce((a, c) => a + c, 0) : this.misfire[pid];
      const ewma = Math.round(v * 0.6);
      return this._send('7E8', [0x46, pid, 0x0b, 0x24, ewma >> 8, ewma & 0xff, 0, 0, 0xff, 0xff,
        pid, 0x0c, 0x24, v >> 8, v & 0xff, 0, 0, 0xff, 0xff]);
    }
    if (sid === 0x09 && pid === 0x02) return this._send('7E8', [0x49, 0x02, 0x01, ...[...VIN].map((c) => c.charCodeAt(0))]);
    return this._reply('NO DATA\r\r>');
  }

  _startMonitor() {
    let n = 0;
    this.monitorTimer = setInterval(() => {
      const s = this._state();
      const lines = [];
      const r = Math.round(s.rpm * 4);
      lines.push(`280 ${['49', '0E', hex(r & 0xff), hex(r >> 8), '0E', '00', '1B', '0E'].join(' ')}`);
      if (n % 2 === 0) lines.push(`288 ${hex(Math.round(s.coolant + 64))} 00 ${hex(n & 0xff)} 00 00 00 00 00`);
      if (n % 5 === 0) lines.push(`5A0 00 ${hex(Math.round(s.volts * 10))} 00 00 00 00 00 00`);
      n++;
      this._reply(`${lines.join('\r')}\r`);
    }, 20);
  }

  _stopMonitor() {
    clearInterval(this.monitorTimer);
    this.monitorTimer = null;
  }
}
