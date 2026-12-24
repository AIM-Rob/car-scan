// ELM327 command protocol: serialised request/response plus a CAN monitor (ATMA) mode.

export class Elm327 {
  /**
   * @param transport one of the transports in transport.js (or the simulator)
   * @param {object} opts
   * @param {(dir:'tx'|'rx'|'mon', text:string) => void} [opts.onTraffic]
   */
  constructor(transport, { onTraffic = () => {}, onEvent = () => {} } = {}) {
    this.t = transport;
    this.onTraffic = onTraffic;
    // onEvent('reset' | 'stall' | 'recovered' | 'retry', detail): adapter health notifications.
    this.onEvent = onEvent;
    this.timeouts = 0;
    this.initCmds = ['ATE0', 'ATL0', 'ATS1', 'ATH1', 'ATAT1', 'ATSP6', 'ATCAF1'];
    this.buffer = '';
    this.pending = null;
    this.chain = Promise.resolve();
    this.monitor = null;
    this.header = '7DF'; // ELM327 default for 11-bit CAN OBD requests
    transport.onData((chunk) => this._onData(chunk));
  }

  _onData(chunk) {
    this.buffer += chunk;
    if (this.monitor) {
      // Emit complete lines as they arrive; a '>' means the adapter left monitor mode.
      const promptIdx = this.buffer.indexOf('>');
      const body = promptIdx >= 0 ? this.buffer.slice(0, promptIdx) : this.buffer;
      const lines = body.split(/[\r\n]+/);
      const tail = promptIdx >= 0 ? '' : lines.pop();
      for (const l of lines) {
        const line = l.trim();
        if (line) { this.onTraffic('mon', line); this.monitor.onLine(line); }
      }
      if (promptIdx >= 0) {
        this.buffer = this.buffer.slice(promptIdx + 1);
        const m = this.monitor;
        this.monitor = null;
        m.done();
      } else {
        this.buffer = tail;
      }
      return;
    }
    const idx = this.buffer.indexOf('>');
    if (idx >= 0 && this.pending) {
      const text = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      const p = this.pending;
      this.pending = null;
      clearTimeout(p.timer);
      this.onTraffic('rx', text.trim());
      p.resolve(text);
    }
  }

  /** Write one command and wait for the '>' prompt. Must only run inside the queue. */
  _exec(cmd, timeout) {
    return new Promise((resolve, reject) => {
      if (this.monitor) return reject(new Error('Adapter is in monitor mode'));
      this.buffer = '';
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`Timeout waiting for reply to "${cmd}"`));
      }, timeout);
      this.pending = { resolve, reject, timer };
      this.onTraffic('tx', cmd);
      this.t.write(`${cmd}\r`).catch((e) => { clearTimeout(timer); this.pending = null; reject(e); });
    });
  }

  /**
   * Send a command and resolve with the raw text up to the '>' prompt. Commands are queued.
   * If `header` is given (e.g. '7DF' functional OBD, '7E0' engine ECU), the CAN header is
   * switched first within the same queue slot, so concurrent callers can't interleave.
   */
  send(cmd, timeout = 4000, header = null) {
    const compact = cmd.replace(/\s+/g, '').toUpperCase();
    const isAt = compact.startsWith('AT');
    const run = async () => {
      if (header && header !== this.header) {
        await this._exec(`ATSH${header}`, 2000);
        this.header = header;
      }
      let r;
      for (let attempt = 0; ; attempt++) {
        try {
          r = await this._exec(cmd, timeout);
          if (this.timeouts >= 3) this.onEvent('recovered');
          this.timeouts = 0;
        } catch (e) {
          if (/Timeout/.test(e.message) && ++this.timeouts >= 3) this.onEvent('stall', this.timeouts);
          throw e;
        }
        // Drop an echoed command line (adapter ignored ATE0 or was reset).
        r = r.split(/\r/).filter((l) => l.replace(/\s+/g, '').toUpperCase() !== compact).join('\r');
        // Unsolicited reset: a voltage dip (cranking) can reboot the adapter, losing our settings.
        if (compact !== 'ATZ' && compact !== 'ATWS' && /LV RESET|ELM327 v\d/i.test(r)) {
          this.onEvent('reset');
          await this._reapplySettings();
          if (attempt === 0) continue;
        }
        // Transient bus/adapter hiccups: retry once.
        if (!isAt && attempt === 0 && /^(STOPPED|BUFFER FULL|CAN ERROR|BUS BUSY|<RX ERROR)$/m.test(r)) {
          this.onEvent('retry', r.trim());
          continue;
        }
        break;
      }
      if (compact.startsWith('ATSH')) this.header = compact.slice(4);
      if (compact === 'ATZ' || compact === 'ATD' || compact === 'ATWS') this.header = '7DF';
      return r;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Re-send our configuration (inside the queue) after the adapter reset itself. */
  async _reapplySettings() {
    for (const c of this.initCmds) { try { await this._exec(c, 2000); } catch {} }
    if (this.header && this.header !== '7DF') { try { await this._exec(`ATSH${this.header}`, 2000); } catch {} }
  }

  /** Reset and configure for VW MQB (Golf Mk7): ISO 15765-4 CAN, 11-bit, 500 kbaud. */
  /**
   * @param log   status callback
   * @param soft  true for Bluetooth: skip the ATZ hard reset, which reboots the radio on some BLE
   *              adapters and drops the link. Wake it, identify it (ATI) and restore defaults (ATD).
   */
  async init(log = () => {}, { soft = false } = {}) {
    let version;
    if (soft) {
      try { await this.send('', 1500); } catch { /* wake-up: some adapters stay silent */ }
      let ati;
      for (let attempt = 1; ; attempt++) {
        try { ati = await this.send('ATI', 4000); break; } catch (e) { if (attempt >= 2) throw e; log('No answer yet, retrying…'); }
      }
      version = (ati.match(/ELM327[^\r\n>]*/i) || [ati.trim()])[0];
      await this.send('ATD', 3000);
    } else {
      const reset = await this.send('ATZ', 6000);
      version = (reset.match(/ELM327[^\r\n>]*/i) || [reset.trim()])[0];
    }
    log(`Adapter: ${version}`);
    for (const cmd of this.initCmds) {
      const r = await this.send(cmd);
      if (!/OK/i.test(r)) log(`Warning: ${cmd} → ${r.trim()}`);
    }
    let voltage = '';
    try { voltage = (await this.send('ATRV')).trim(); } catch {}
    return { version, voltage };
  }

  /**
   * Enter CAN monitor mode. onLine is called for each line received.
   * Resolves when monitoring has started; call stopMonitor() to end it.
   */
  async startMonitor(cmd, onLine, onEnd = () => {}) {
    await this.chain;
    if (this.monitor) throw new Error('Already monitoring');
    this.buffer = '';
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    this.monitor = { onLine, done: () => { resolveDone(); onEnd(); } };
    this.monitorDone = done;
    this.onTraffic('tx', cmd);
    await this.t.write(`${cmd}\r`);
  }

  /** Any character sent to the ELM327 stops monitor mode; it then prints '>' */
  async stopMonitor() {
    if (!this.monitor) return;
    await this.t.write('\r');
    await Promise.race([this.monitorDone, new Promise((r) => setTimeout(r, 2000))]);
    this.monitor = null;
    this.buffer = '';
  }
}
