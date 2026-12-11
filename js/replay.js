// Replay a recorded session (Traffic log CSV export or debug bundle JSON) as if it were the adapter.
// Lets problems seen on the real car be reproduced at the desk. Pure index + a transport.
import { parseCsv } from './csvview.js';

/**
 * traffic: [[timeMs, dir ('tx'|'rx'|'mon'), text], ...] in order.
 * Returns Map(normalisedCommand → [reply text, ...]) in recorded order, plus monitor lines.
 */
export function buildReplayIndex(traffic) {
  const replies = new Map();
  const monitor = [];
  let cmd = null;
  let lines = [];
  const flush = () => {
    if (cmd == null) return;
    if (!replies.has(cmd)) replies.set(cmd, []);
    replies.get(cmd).push(lines.join('\r'));
    cmd = null; lines = [];
  };
  for (const [, dir, text] of traffic) {
    if (dir === 'tx') { flush(); cmd = norm(text); } else if (dir === 'rx') { if (cmd != null) lines.push(text); } else if (dir === 'mon') monitor.push(text);
  }
  flush();
  return { replies, monitor };
}

const norm = (c) => String(c).replace(/\s+/g, '').toUpperCase();

/** Accepts a debug bundle (JSON with .traffic) or a Traffic log CSV export. Returns traffic rows. */
export function parseRecording(text) {
  const t = text.trim();
  if (t.startsWith('{')) {
    const j = JSON.parse(t);
    if (!Array.isArray(j.traffic)) throw new Error('This JSON has no traffic log. Use a Car Scan debug bundle.');
    return j.traffic;
  }
  const rows = parseCsv(t);
  const [header, ...data] = rows;
  const iT = header.indexOf('time_iso'); const iD = header.indexOf('direction'); const iX = header.indexOf('text');
  if (iD < 0 || iX < 0) throw new Error('Not a Car Scan traffic log (expected time_iso,direction,text columns).');
  return data.map((r) => [Date.parse(r[iT]) || 0, r[iD], r[iX]]);
}

export class ReplayTransport {
  constructor(traffic = null) {
    this.label = 'Replay (recorded session)';
    this._data = () => {};
    this._close = () => {};
    this.traffic = traffic;
    this.used = new Map();
    this.misses = [];
  }

  static supported() { return true; }
  onData(cb) { this._data = cb; }
  onClose(cb) { this._close = cb; }

  /** Ask for a recording (must run inside the click that started Connect, for the file picker). */
  connect() {
    if (this.traffic) { this._index(); return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,.csv,application/json,text/csv';
      input.addEventListener('change', async () => {
        try {
          const f = input.files[0];
          if (!f) throw new Error('No recording chosen.');
          this.traffic = parseRecording(await f.text());
          this.label = `Replay of ${f.name}`;
          this._index();
          resolve();
        } catch (e) { reject(e); }
      });
      input.addEventListener('cancel', () => reject(new Error('No recording chosen.')));
      input.click();
    });
  }

  _index() {
    const { replies, monitor } = buildReplayIndex(this.traffic);
    this.replies = replies;
    this.monitorLines = monitor;
  }

  async write(text) {
    if (this.monTimer) { clearInterval(this.monTimer); this.monTimer = null; setTimeout(() => this._data('STOPPED\r\r>'), 5); return; }
    const cmd = norm(text);
    if (!cmd) return;
    if (cmd === 'ATMA' && this.monitorLines.length) {
      let i = 0;
      this.monTimer = setInterval(() => { this._data(`${this.monitorLines[i++ % this.monitorLines.length]}\r`); }, 20);
      return;
    }
    const list = this.replies.get(cmd);
    let reply;
    if (list?.length) {
      const n = this.used.get(cmd) ?? 0;
      reply = list[Math.min(n, list.length - 1)]; // play in order, then keep repeating the last one
      this.used.set(cmd, n + 1);
    } else {
      this.misses.push(cmd);
      reply = cmd.startsWith('AT') ? 'OK' : 'NO DATA';
    }
    setTimeout(() => this._data(`${reply}\r\r>`), 10);
  }

  async disconnect() { clearInterval(this.monTimer); this._close(); }
}
