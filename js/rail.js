// Rail pressure: specified (commanded) vs actual.
// Preferred: standard PID 6D (both values, 10 kPa/bit). Many diesel ECUs don't support it, so
// fall back to standard PID 23 (actual) + VW DID 121E from OBDb (specified, raw × 100, unit
// undocumented; assumed hPa, i.e. raw / 10 bar). A sanity check flags the assumption if
// specified and actual disagree wildly.
import { parseResponse, decodePid, decodeRail6D } from './obd.js';
import { parseReadDid, decodeDid } from './uds.js';

export class RailReader {
  constructor() { this.reset(); }

  reset() {
    this.has121E = null; // unknown until first try
    this.ratios = [];
  }

  /** @returns {Promise<{commanded:number|null, actual:number|null, source:string, warning?:string}>} */
  async read(elm, supported) {
    if (supported?.has(0x6d)) {
      const r = parseResponse(await elm.send('016D', undefined, '7DF'));
      const m = r.messages.find((x) => x.data[0] === 0x41 && x.data[1] === 0x6d);
      if (m) return { ...decodeRail6D(m.data.slice(2)), source: 'Standard PID 6D' };
    }
    let actual = null;
    let commanded = null;
    if (!supported || supported.has(0x23)) {
      actual = decodePid(0x23, parseResponse(await elm.send('0123', undefined, '7DF')).messages)?.value ?? null;
    }
    if (this.has121E !== false) {
      try {
        const r = parseReadDid(parseResponse(await elm.send('22121E', 1500, '7E0')).messages, '121E', '7E8');
        if (r?.ok) {
          this.has121E = true;
          commanded = decodeDid(r.data, { type: 's16', factor: 0.1 }).values[0]; // raw×100 hPa → bar
        } else if (r) {
          this.has121E = false;
        }
      } catch { /* timeout: try again next cycle */ }
    }
    const out = { commanded, actual, source: commanded != null ? 'Actual: PID 23 · Specified: VW DID 121E (scale assumed)' : 'Actual: PID 23 (no specified value available)' };
    if (commanded != null && actual > 20) {
      this.ratios.push(commanded / actual);
      if (this.ratios.length > 20) this.ratios.shift();
      const sorted = [...this.ratios].sort((a, b) => a - b);
      const median = sorted[sorted.length >> 1];
      if (this.ratios.length >= 10 && (median < 0.5 || median > 2)) {
        out.warning = `Specified is consistently ${median.toFixed(2)}× actual, so the assumed 121E scaling is probably wrong for this ECU. Compare shapes, not absolute values.`;
      }
    }
    return out;
  }
}
