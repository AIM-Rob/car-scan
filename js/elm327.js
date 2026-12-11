// ELM327 command protocol: serialised request/response plus a CAN monitor (ATMA) mode.

export class Elm327 {
  /**
   * @param transport one of the transports in transport.js (or the simulator)
   * @param {object} opts
   * @param {(dir:'tx'|'rx'|'mon', text:string) => void} [opts.onTraffic]
   */
  constructor(transport, { onTraffic = () => {} } = {}) {
    this.t = transport;
    this.onTraffic = onTraffic;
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
    const run = async () => {
      if (header && header !== this.header) {
        await this._exec(`ATSH${header}`, 2000);
        this.header = header;
      }
      const compact = cmd.replace(/\s+/g, '').toUpperCase();
      const r = await this._exec(cmd, timeout);
      if (compact.startsWith('ATSH')) this.header = compact.slice(4);
      if (compact === 'ATZ' || compact === 'ATD' || compact === 'ATWS') this.header = '7DF';
      return r;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Reset and configure for VW MQB (Golf Mk7): ISO 15765-4 CAN, 11-bit, 500 kbaud. */
  async init(log = () => {}) {
    const reset = await this.send('ATZ', 6000);
    const version = (reset.match(/ELM327[^\r\n>]*/i) || [reset.trim()])[0];
    log(`Adapter: ${version}`);
    for (const cmd of ['ATE0', 'ATL0', 'ATS1', 'ATH1', 'ATAT1', 'ATSP6', 'ATCAF1']) {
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
