// A fake ELM327 + Golf Mk7 1.4 TSI engine ECU with a weak cylinder-3 injector.
// Lets you try the whole app without a car. Replies as an ELM327 with ATH1/ATS1 would.

import { PIDS, toIsoTpFrames, hex } from './obd.js';

const VIN = 'SIMULATED0VW12345';

// Fake modules for the module list / coding backup (identities are made up for the demo).
const SIM_MODULES = {
  '7E0': { res: '7E8', F187: '04L906026SIM', F189: '9971', F191: '04L907309SIM', F1A3: 'H13', F197: 'R4 1.6L EDC', F18C: 'SIMENG000001', '0600': '01 1A 00 20 01 00 0C 60 00 00 00 00' },
  '7E1': { res: '7E9', F187: '0AM300059SIM', F189: '3305', F191: '0AM927769SIM', F1A3: 'H06', F197: 'DQ200-MQB', F18C: 'SIMGBX000001', '0600': '00 00 08 01' },
  '713': { res: '77D', F187: '5Q0907379SIM', F189: '0480', F191: '5Q0614517SIM', F1A3: 'H31', F197: 'ESC', F18C: 'SIMABS000001', '0600': '00 2E 04 C9 B1 26 FA 00 02 F0 08 08 C0 00' },
  '70E': { res: '778', F187: '5Q0937084SIM', F189: '0249', F191: '5Q0937084SIM', F1A3: 'H36', F197: 'BCM MQB', F18C: 'SIMBCM000001', '0600': '3F 3A 1A 7F 8A 08 82 54 0C 0F 08 47 7F 4F 06 00 80 00 00 04 42 06 88 42 04 0C 00 00 00 00' },
  '714': { res: '77E', F187: '5G1920740SIM', F189: '0404', F191: '5G1920740SIM', F1A3: 'H04', F197: 'KOMBI', F18C: 'SIMKOM000001', '0600': '23 0B 00 00 02 21 00 00 40 00 00 01' },
  '710': { res: '77A', F187: '5Q0907530SIM', F189: '1360', F191: '5Q0907530SIM', F1A3: 'H07', F197: 'GW MQB High', F18C: 'SIMGWY000001', '0600': '03 01 07 00 34 08 00 01 02 00 00 00 00 00 00 00 00 00 00 00' },
  '746': { res: '7B0', F187: '5G0907044SIM', F189: '1001', F191: '5G0907044SIM', F1A3: 'H03', F197: 'Climatic', F18C: 'SIMHVC000001', '0600': '00 00 02 1C 00' },
};

export class SimulatorTransport {
  constructor() {
    this.label = 'Simulator (no car)';
    this._data = () => {};
    this._close = () => {};
    this.t0 = performance.now();
    // ?sim=warm starts with a fully warm engine (handy for trying the Diagnose check).
    const mode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sim') : null;
    this.warm = mode === 'warm';
    // ?sim=cold: cold engine, switched off. It "starts" after the app has polled RPM a few times
    // while waiting for you to start it, then hunts at idle until it warms up.
    this.cold = mode === 'cold';
    this.engineStart = null;
    this.offPolls = 0;
    this.codes = [0x0269, 0x0303]; // cyl 3 contribution + misfire: an active injector fault
    this.pendingCodes = [0x0269];
    this.misfire = { 0xa2: 2, 0xa3: 1, 0xa4: 37, 0xa5: 0 };
    this.monitorTimer = null;
    this.u1113 = true; // a typical VW-only "function limited due to fault message" code
    this.moduleDtcs = { '70E': [[0x91, 0x2e, 0x13, 0x08]], '710': [[0xc1, 0x01, 0x00, 0x28]] };
  }

  /** UDS fault records [hi, mid, ftb, status] for the module the header points at, or null if absent. */
  _udsDtcs(hdr) {
    if (hdr === '7E0') {
      const recs = this.codes.map((c) => [c >> 8, c & 0xff, 0x00, c === 0x0269 ? 0x2f : 0x28]);
      if (this.u1113) recs.push([0xd1, 0x13, 0x00, 0x08]);
      return recs;
    }
    if (!SIM_MODULES[hdr]) return null;
    return this.moduleDtcs[hdr] ?? [];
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

  _coldState() {
    const now = performance.now();
    const noise = (a) => (Math.random() - 0.5) * a;
    const base = { t: (now - this.t0) / 1000, load: 20, maf: 4, lambda: 1, timing: 4, tps: 0, stft: 0, ltft: 0, iat: 7, volts: 12.4, railSag: 0, dev3: 4.6 };
    if (this.engineStart == null) return { ...base, rpm: 0, coolant: 6, rail: 0, volts: 12.4 };
    const since = (now - this.engineStart) / 1000;
    if (since < 1.6) return { ...base, rpm: 200 + noise(60), coolant: 6, rail: 150 * since, volts: 10.2 };
    const r = since - 1.6;
    const coolant = Math.min(90, 6 + r * 0.5);
    let rpm;
    if (r < 4) rpm = 1450 - (450 * r) / 4;
    else if (coolant < 40) rpm = 980 + Math.sin(r * 1.4) * 160 + noise(30);
    else if (coolant < 70) rpm = 900 + Math.sin(r * 1.4) * 50 + noise(20);
    else rpm = 830 + noise(20);
    return {
      ...base, rpm, coolant, volts: 14.1 + noise(0.1),
      rail: 290 + noise(6), railSag: coolant < 40 ? 30 : 0,
      dev3: coolant < 40 ? 4.6 : coolant < 70 ? 3.4 : 2.4,
    };
  }

  _state() {
    if (this.cold) return this._coldState();
    const t = (performance.now() - this.t0) / 1000;
    const rev = this.warm ? 0 : Math.max(0, Math.sin(t / 15)) ** 40; // steady idle (rare blip unless warm test mode)
    const rpm = 780 + rev * 2200 + (Math.random() - 0.5) * 40 - (Math.random() < 0.08 ? 90 : 0);
    // Cylinder 3 runs lean, so the ECU adds fuel overall.
    this.misfire[0xa4] += Math.random() < 0.01 ? 1 : 0;
    return {
      t, rpm,
      load: 22 + rev * 50 + Math.random() * 2,
      coolant: this.warm ? 88 + Math.min(2, t / 60) : Math.min(90, 40 + t * 0.8),
      stft: 6 + Math.sin(t * 1.7) * 4 + (Math.random() - 0.5) * 3,
      ltft: 9.4,
      maf: 3.2 + rev * 18,
      lambda: 1 + Math.sin(t * 2.3) * 0.02 + (Math.random() < 0.08 ? 0.06 : 0),
      rail: 280 + rev * 900 + (Math.random() - 0.5) * 6, // diesel common-rail, bar
      timing: 8 + rev * 18 + (Math.random() - 0.5) * 2,
      tps: 14 + rev * 40,
      volts: 14.1 + (Math.random() - 0.5) * 0.1,
    };
  }

  _encodePid(pid, s = this._state()) {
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
      case 0x0f: return u8((s.iat ?? 28) + 40);
      case 0x10: return u16(s.maf * 100);
      case 0x11: return u8(s.tps * 255 / 100);
      case 0x1f: return u16(s.t);
      case 0x23: return u16((s.rail - (s.railSag ?? 0)) * 10);
      case 0x33: return [101];
      case 0x34: return [...u16(s.lambda * 32768), 0x80, 0x00];
      case 0x42: return u16(s.volts * 1000);
      case 0x5e: return u16((0.8 + s.load * 0.1) * 20);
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
      if (cmd.startsWith('ATSH')) this.hdr = cmd.slice(4);
      if (cmd === 'ATZ') { this.hdr = '7DF'; return this._reply('\r\rELM327 v1.5 (simulator)\r\r>'); }
      if (cmd === 'ATRV') return this._reply(`${this._state().volts.toFixed(1)}V\r\r>`);
      if (cmd === 'ATDP') return this._reply('ISO 15765-4 (CAN 11/500)\r\r>');
      if (cmd === 'ATDPN') return this._reply('A6\r\r>');
      if (cmd === 'AT@1') return this._reply('Car Scan simulator\r\r>');
      if (cmd === 'ATI') return this._reply('ELM327 v1.5 (simulator)\r\r>');
      if (cmd === 'ATMA') return this._startMonitor();
      return this._reply('OK\r\r>');
    }
    if (!/^[0-9A-F]+$/.test(cmd) || cmd.length % 2) return this._reply('?\r\r>');
    const b = cmd.match(/../g).map((h) => parseInt(h, 16));
    const [sid, pid] = b;
    if (sid === 0x01 && this.cold && this.engineStart == null && b.slice(1).includes(0x0c) && ++this.offPolls >= 12) {
      this.engineStart = performance.now();
    }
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
      this.frozen = null;
      // The injector is still bad, so the ECU re-detects it almost immediately.
      setTimeout(() => { this.codes = [0x0269]; this.pendingCodes = [0x0269]; }, 1500);
      return this._send('7E8', [0x44]);
    }
    if (sid === 0x06 && pid >= 0xa1 && pid <= 0xa5) {
      const v = pid === 0xa1 ? Object.values(this.misfire).reduce((a, c) => a + c, 0) : this.misfire[pid];
      const ewma = Math.round(v * 0.6);
      return this._send('7E8', [0x46, pid, 0x0b, 0x24, ewma >> 8, ewma & 0xff, 0, 0, 0xff, 0xff,
        pid, 0x0c, 0x24, v >> 8, v & 0xff, 0, 0, 0xff, 0xff]);
    }
    if (sid === 0x02 && b.length === 3) {
      // Freeze frame 0, captured when P0303 was stored: warm-ish, light load.
      this.frozen ??= { ...this._state(), t: 412, rpm: 1840, load: 38, coolant: 71, maf: 14.2, rail: 612, tps: 22, volts: 14.2, stft: 7.8, ltft: 9.4 };
      if (b[1] === 0x00) return this._send('7E8', [0x42, 0x00, 0x00, ...this._supported(0x00)]);
      if (b[1] === 0x02) return this._send('7E8', [0x42, 0x02, 0x00, ...(this.codes.length ? [this.codes[0] >> 8, this.codes[0] & 0xff] : [0, 0])]);
      const data = this.codes.length ? this._encodePid(b[1], this.frozen) : null;
      return data ? this._send('7E8', [0x42, b[1], 0x00, ...data]) : this._reply('NO DATA\r\r>');
    }
    if (sid === 0x19 && b[1] === 0x02) {
      const hdr = this.hdr ?? '7DF';
      const recs = hdr === '7DF' ? null : this._udsDtcs(hdr);
      if (!recs) return this._reply('NO DATA\r\r>');
      return this._send(hdr === '7E0' ? '7E8' : SIM_MODULES[hdr].res, [0x59, 0x02, 0xff, ...recs.flat()]);
    }
    if (sid === 0x19 && (b[1] === 0x06 || b[1] === 0x04) && b.length === 6) {
      const hdr = this.hdr ?? '7DF';
      const recs = hdr === '7DF' ? null : this._udsDtcs(hdr);
      const rec = recs?.find((x) => x[0] === b[2] && x[1] === b[3] && x[2] === b[4]);
      if (!recs) return this._reply('NO DATA\r\r>');
      const res = hdr === '7E0' ? '7E8' : SIM_MODULES[hdr].res;
      if (!rec) return this._send(res, [0x7f, 0x19, 0x31]);
      const body = b[1] === 0x06 ? [0x01, 0x05, 0x02, 0x1a, 0x03, 0x00, 0x2e, 0x9c] : [0x01, 0x03, 0xf4, 0x0c, 0x0c, 0x30];
      return this._send(res, [0x59, b[1], ...rec, ...body]);
    }
    if (sid === 0x14) {
      const hdr = this.hdr ?? '7DF';
      if (hdr === '7E0') {
        this.codes = []; this.pendingCodes = []; this.u1113 = false; this.frozen = null;
        setTimeout(() => { this.codes = [0x0269]; this.pendingCodes = [0x0269]; }, 1500);
        return this._send('7E8', [0x54]);
      }
      if (!SIM_MODULES[hdr]) return this._reply('NO DATA\r\r>');
      this.moduleDtcs[hdr] = [];
      return this._send(SIM_MODULES[hdr].res, [0x54]);
    }
    if (sid === 0x22 && b.length === 3) {
      const hdr = this.hdr ?? '7DF';
      if (hdr !== '7DF' && hdr !== '7E0') return this._moduleReadDid(hdr, cmd.slice(2));
      const id = SIM_MODULES['7E0'][cmd.slice(2)];
      if (id && !/^F4|^F190/.test(cmd.slice(2)) && !['F187', 'F189'].includes(cmd.slice(2))) return this._moduleReadDid('7E0', cmd.slice(2));
      return this._readDid((b[1] << 8) | b[2]);
    }
    if (sid === 0x10) return this._send('7E8', [0x50, pid, 0x00, 0x32, 0x01, 0xf4]);
    if (sid === 0x3e) return this._send('7E8', [0x7e, pid & 0x7f]);
    if (sid === 0x09 && pid === 0x02) return this._send('7E8', [0x49, 0x02, 0x01, ...[...VIN].map((c) => c.charCodeAt(0))]);
    return this._reply('NO DATA\r\r>');
  }

  // UDS ReadDataByIdentifier. FDxx DIDs are made up for the demo; F4xx mirror OBD PIDs (standard).
  _readDid(did) {
    const ascii = (str) => [...str].map((c) => c.charCodeAt(0));
    const s16x4 = (vals) => vals.flatMap((v) => { const n = Math.round(v) & 0xffff; return [n >> 8, n & 0xff]; });
    const t = this._state().t;
    const jitter = () => (Math.random() - 0.5) * 30;
    let data = null;
    if (did === 0xf190) data = ascii(VIN);
    else if (did === 0xf187) data = ascii('04L906026SIM');
    else if (did === 0xf189) data = ascii('SIM1');
    else if ((did >> 8) === 0xf4) data = this._encodePid(did & 0xff);
    else if ([0x10ff, 0x1105, 0x1100, 0x1104].includes(did)) {
      const base = { 0x10ff: -0.2, 0x1105: 0.3, 0x1100: this._state().dev3 ?? 2.4, 0x1104: -0.4 }[did];
      const v = Math.round((base + (Math.random() - 0.5) * 0.1) * 100) & 0xffff;
      data = [v >> 8, v & 0xff];
    } else if (did === 0x121e) {
      // specified rail pressure, raw × 100 hPa (= raw / 10 bar). Actual (PID 23) wanders around it.
      const st = this._state();
      const spec = Math.round(st.rail * 0.98 * 10);
      data = [spec >> 8, spec & 0xff];
    } else if (did === 0x1139) { const v = Math.round((5.5 + Math.random() * 0.3) * 100); data = [v >> 8, v & 0xff]; }
    else if (did === 0xfd10) data = s16x4([12 + jitter(), -25 + jitter(), 340 + Math.sin(t) * 20, 8 + jitter()]);
    else if (did === 0xfd20) data = s16x4([150 + jitter(), -210 + jitter(), 2900 + jitter(), 90 + jitter()]);
    else if (did >= 0xfd00 && did <= 0xfd3f && did % 3 === 0) data = [did & 0xff, (did * 7) & 0xff]; // static filler
    else if (did === 0xfd31) data = [Math.round(t) & 0xff]; // a counter that changes
    if (data) return this._send('7E8', [0x62, did >> 8, did & 0xff, ...data]);
    return this._send('7E8', [0x7f, 0x22, 0x31]);
  }

  _moduleReadDid(hdr, did) {
    const m = SIM_MODULES[hdr];
    if (!m) return this._reply('NO DATA\r\r>');
    const v = m[did];
    const head = [0x62, parseInt(did.slice(0, 2), 16), parseInt(did.slice(2), 16)];
    if (v == null) return this._send(m.res, [0x7f, 0x22, 0x31]);
    const data = did === '0600' ? v.split(' ').map((h) => parseInt(h, 16)) : [...v].map((c) => c.charCodeAt(0));
    return this._send(m.res, [...head, ...data]);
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
