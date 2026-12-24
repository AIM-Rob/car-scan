// Pure OBD-II / ISO-TP parsing helpers. No DOM, no I/O — unit tested in tests/.

const HEX2 = /^[0-9A-F]{2}$/;

/** Adapter status/error words that can appear instead of (or around) data. */
export const ELM_ERRORS = /^(NO DATA|CAN ERROR|BUS ERROR|BUS BUSY|DATA ERROR|<DATA ERROR|<RX ERROR|FB ERROR|BUFFER FULL|UNABLE TO CONNECT|STOPPED|LV RESET|ACT ALERT|ERR\d+|\?)$/;

/**
 * Split raw ELM327 output into CAN frames.
 * Normal format (ATH1, ATS1, 11-bit CAN): "7E8 06 41 0C 1A F8 AA AA".
 * Also tolerates clones that ignore settings:
 *  - spaces off:   "7E8064100BE3FA813"            → frame with header
 *  - headers off:  "41 0C 1A F8" / "410C1AF8"     → message with unknown ECU (ecu: null, no PCI byte)
 *  - headers off, multi-frame: "014" then "0: 49 02 01 …", "1: …" → one message
 * Returns { frames: [{id, bytes}], headerless: [{ecu:null, data}], messages: [string] }.
 */
export function parseElmLines(text) {
  const frames = [];
  const headerless = [];
  const messages = [];
  let multi = null; // headerless multi-frame being collected
  const flushMulti = () => {
    if (multi) { headerless.push({ ecu: null, data: multi.data.slice(0, multi.len || multi.data.length) }); multi = null; }
  };
  for (const raw of text.split(/[\r\n]+/)) {
    // eslint-disable-next-line no-control-regex
    const line = raw.replace(/>/g, '').replace(/[\x00-\x1f]/g, '').trim();
    if (!line) continue;
    const up = line.toUpperCase();
    const parts = up.split(/\s+/);
    if (/^[0-9A-F]{3}$/.test(parts[0]) && parts.length > 1 && parts.slice(1).every((p) => HEX2.test(p))) {
      flushMulti();
      frames.push({ id: parts[0], bytes: parts.slice(1).map((h) => parseInt(h, 16)) });
    } else if (parts.length === 1 && /^[0-9A-F]{3}(?:[0-9A-F]{2})+$/.test(up) && up.length >= 7) {
      // spaces off, header on (odd length: 3-digit header + bytes)
      flushMulti();
      frames.push({ id: up.slice(0, 3), bytes: up.slice(3).match(/../g).map((h) => parseInt(h, 16)) });
    } else if (parts.length === 1 && /^[0-9A-F]{3}$/.test(up)) {
      // headers off: byte count line that starts a multi-frame answer
      flushMulti();
      multi = { len: parseInt(up, 16), data: [] };
    } else if (/^[0-9A-F]:$/.test(parts[0]) && parts.slice(1).every((p) => HEX2.test(p))) {
      multi ??= { len: 0, data: [] };
      multi.data.push(...parts.slice(1).map((h) => parseInt(h, 16)));
    } else if (/^[0-9A-F]:[0-9A-F]+$/.test(up) && up.length % 2 === 0) {
      multi ??= { len: 0, data: [] };
      multi.data.push(...up.slice(2).match(/../g).map((h) => parseInt(h, 16)));
    } else if (parts.every((p) => HEX2.test(p)) && parts.length >= 2) {
      flushMulti();
      headerless.push({ ecu: null, data: parts.map((h) => parseInt(h, 16)) });
    } else if (parts.length === 1 && /^(?:[0-9A-F]{2}){2,}$/.test(up) && !ELM_ERRORS.test(up)) {
      flushMulti();
      headerless.push({ ecu: null, data: up.match(/../g).map((h) => parseInt(h, 16)) });
    } else {
      flushMulti();
      messages.push(line);
    }
  }
  flushMulti();
  return { frames, headerless, messages };
}

/**
 * Reassemble ISO 15765-2 (ISO-TP) messages from frames that include the PCI byte.
 * Returns [{ ecu, data: number[] }] in completion order.
 */
export function assembleIsoTp(frames) {
  const pending = new Map();
  const out = [];
  for (const { id, bytes } of frames) {
    if (!bytes.length) continue;
    const type = bytes[0] >> 4;
    if (type === 0) {
      const len = bytes[0] & 0x0f;
      out.push({ ecu: id, data: bytes.slice(1, 1 + len) });
    } else if (type === 1) {
      const len = ((bytes[0] & 0x0f) << 8) | bytes[1];
      pending.set(id, { len, data: bytes.slice(2) });
    } else if (type === 2) {
      const p = pending.get(id);
      if (!p) continue;
      p.data.push(...bytes.slice(1));
      if (p.data.length >= p.len) {
        out.push({ ecu: id, data: p.data.slice(0, p.len) });
        pending.delete(id);
      }
    }
    // type 3 = flow control, ignored
  }
  return out;
}

/** Parse an ELM response into complete ISO-TP messages. */
export function parseResponse(text) {
  const { frames, headerless, messages } = parseElmLines(text);
  const notes = messages;
  return {
    messages: [...assembleIsoTp(frames), ...headerless],
    notes,
    errors: notes.filter((n) => ELM_ERRORS.test(n.toUpperCase()) && n.toUpperCase() !== 'NO DATA'),
  };
}

/** Build ISO-TP frames (8 data bytes, padded with 0xAA) — used by the simulator. */
export function toIsoTpFrames(data) {
  const pad = (arr) => { while (arr.length < 8) arr.push(0xaa); return arr; };
  if (data.length <= 7) return [pad([data.length, ...data])];
  const frames = [pad([0x10 | (data.length >> 8), data.length & 0xff, ...data.slice(0, 6)])];
  let seq = 1;
  for (let i = 6; i < data.length; i += 7) {
    frames.push(pad([0x20 | (seq & 0x0f), ...data.slice(i, i + 7)]));
    seq++;
  }
  return frames;
}

export const hex = (n, w = 2) => n.toString(16).toUpperCase().padStart(w, '0');

// ---------- Mode 01 PIDs ----------

const pct = (a) => (a * 100) / 255;
const trim = (a) => ((a - 128) * 100) / 128;
const lambda = (a, b) => (2 / 65536) * (a * 256 + b);

const FUEL_SYS = {
  0: 'Off', 1: 'Open loop – warming up', 2: 'Closed loop', 4: 'Open loop – load/decel',
  8: 'Open loop – system fault', 16: 'Closed loop – feedback fault',
};

/** Mode 01 PID definitions. decode(bytes) -> number. */
export const PIDS = {
  0x03: { name: 'Fuel system status', bytes: 2, unit: '', decode: ([a]) => a, format: (v) => FUEL_SYS[v] ?? `0x${hex(v)}`, noChart: true },
  0x04: { name: 'Engine load', bytes: 1, unit: '%', decode: ([a]) => pct(a), min: 0, max: 100 },
  0x05: { name: 'Coolant temp', bytes: 1, unit: '°C', decode: ([a]) => a - 40 },
  0x06: { name: 'Short-term fuel trim B1', bytes: 1, unit: '%', decode: ([a]) => trim(a), min: -25, max: 25, zero: true },
  0x07: { name: 'Long-term fuel trim B1', bytes: 1, unit: '%', decode: ([a]) => trim(a), min: -25, max: 25, zero: true },
  0x0b: { name: 'Intake manifold pressure', bytes: 1, unit: 'kPa', decode: ([a]) => a },
  0x0c: { name: 'Engine RPM', bytes: 2, unit: 'rpm', decode: ([a, b]) => (a * 256 + b) / 4, min: 0 },
  0x0d: { name: 'Vehicle speed', bytes: 1, unit: 'km/h', decode: ([a]) => a, min: 0 },
  0x0e: { name: 'Ignition timing advance', bytes: 1, unit: '°', decode: ([a]) => a / 2 - 64 },
  0x0f: { name: 'Intake air temp', bytes: 1, unit: '°C', decode: ([a]) => a - 40 },
  0x10: { name: 'MAF air flow', bytes: 2, unit: 'g/s', decode: ([a, b]) => (a * 256 + b) / 100, min: 0 },
  0x11: { name: 'Throttle position', bytes: 1, unit: '%', decode: ([a]) => pct(a), min: 0, max: 100 },
  0x14: { name: 'O2 B1S1 voltage', bytes: 2, unit: 'V', decode: ([a]) => a / 200, min: 0, max: 1.275 },
  0x15: { name: 'O2 B1S2 voltage', bytes: 2, unit: 'V', decode: ([a]) => a / 200, min: 0, max: 1.275 },
  0x1f: { name: 'Run time since start', bytes: 2, unit: 's', decode: ([a, b]) => a * 256 + b },
  0x22: { name: 'Fuel rail pressure (rel.)', bytes: 2, unit: 'kPa', decode: ([a, b]) => 0.079 * (a * 256 + b) },
  0x23: { name: 'Fuel rail pressure', bytes: 2, unit: 'bar', decode: ([a, b]) => (a * 256 + b) / 10, min: 0 },
  0x24: { name: 'O2 S1 lambda (voltage type)', bytes: 4, unit: 'λ', decode: ([a, b]) => lambda(a, b) },
  0x2f: { name: 'Fuel tank level', bytes: 1, unit: '%', decode: ([a]) => pct(a) },
  0x33: { name: 'Barometric pressure', bytes: 1, unit: 'kPa', decode: ([a]) => a },
  0x34: { name: 'O2 S1 lambda (wideband)', bytes: 4, unit: 'λ', decode: ([a, b]) => lambda(a, b) },
  0x42: { name: 'Control module voltage', bytes: 2, unit: 'V', decode: ([a, b]) => (a * 256 + b) / 1000 },
  0x44: { name: 'Commanded lambda', bytes: 2, unit: 'λ', decode: ([a, b]) => lambda(a, b) },
  0x45: { name: 'Relative throttle', bytes: 1, unit: '%', decode: ([a]) => pct(a) },
  0x46: { name: 'Ambient air temp', bytes: 1, unit: '°C', decode: ([a]) => a - 40 },
  0x5c: { name: 'Engine oil temp', bytes: 1, unit: '°C', decode: ([a]) => a - 40 },
  0x5e: { name: 'Engine fuel rate', bytes: 2, unit: 'L/h', decode: ([a, b]) => (a * 256 + b) / 20 },
};

/** PIDs worth watching for an injector fault on a 4-cylinder petrol (TSI) engine. */
export const INJECTOR_PRESET = [0x0c, 0x04, 0x05, 0x03, 0x06, 0x07, 0x34, 0x44, 0x10, 0x23, 0x0e];

/** PIDs worth watching on a common-rail diesel (TDI): no fuel trims or lambda control on these. */
export const DIESEL_PRESET = [0x0c, 0x04, 0x05, 0x23, 0x5e, 0x10, 0x0b, 0x42];

/** Decode a mode 01 PID from assembled messages. Returns {ecu, value} or null. */
export function decodePid(pid, messages) {
  const def = PIDS[pid];
  for (const m of messages) {
    if (m.data[0] === 0x41 && m.data[1] === pid) {
      const payload = m.data.slice(2);
      return { ecu: m.ecu, value: def ? def.decode(payload) : payload[0], raw: payload };
    }
  }
  return null;
}

/**
 * Decode a multi-PID mode 01 response (e.g. request "01 0C 06 07"): 41 0C A B 06 A 07 A.
 * Returns Map(pid -> value) or null if it could not be walked.
 */
export function decodeMultiPid(messages) {
  // Several ECUs can answer a functional request (engine 7E8, gearbox 7E9…), in completion order:
  // the engine's long multi-frame reply often completes after the gearbox's short one.
  const m = engineFirst(messages.filter((x) => x.data[0] === 0x41))[0];
  if (!m) return null;
  const out = new Map();
  let i = 1;
  while (i < m.data.length) {
    const pid = m.data[i];
    const def = PIDS[pid];
    if (!def) return out.size ? out : null;
    const payload = m.data.slice(i + 1, i + 1 + def.bytes);
    if (payload.length < def.bytes) break;
    out.set(pid, def.decode(payload));
    i += 1 + def.bytes;
  }
  return out;
}

/** Messages ordered engine ECU (7E8) first, then by most data. */
export function engineFirst(messages) {
  return [...messages].sort((a, b) => (b.ecu === '7E8') - (a.ecu === '7E8') || b.data.length - a.data.length);
}

/** Decode a "supported PIDs" bitmap response (01 00 / 01 20 / ...). Returns array of PIDs. */
export function decodeSupported(base, payload) {
  const out = [];
  for (let i = 0; i < 32; i++) {
    const byte = payload[i >> 3] ?? 0;
    if (byte & (0x80 >> (i & 7))) out.push(base + i + 1);
  }
  return out;
}

// ---------- DTCs ----------

export function decodeDtc(a, b) {
  const letter = 'PCBU'[a >> 6];
  return `${letter}${(a >> 4) & 0x03}${hex(a & 0x0f, 1)}${hex(b)}`;
}

/** Parse mode 03/07/0A responses (CAN format: 4x NN [A B]...). Returns [{ecu, codes}] */
export function parseDtcs(messages, responseSid) {
  const out = [];
  for (const m of messages) {
    if (m.data[0] !== responseSid) continue;
    const codes = [];
    for (let i = 2; i + 1 < m.data.length; i += 2) {
      const [a, b] = [m.data[i], m.data[i + 1]];
      if (a === 0 && b === 0) continue;
      codes.push(decodeDtc(a, b));
    }
    out.push({ ecu: m.ecu, codes });
  }
  return out;
}

const DTC_TEXT = {
  P0087: 'Fuel rail/system pressure too low',
  P0093: 'Fuel system large leak detected',
  P0101: 'Mass air flow sensor range/performance',
  P0116: 'Coolant temperature sensor range/performance',
  P0117: 'Coolant temperature sensor low input',
  P0118: 'Coolant temperature sensor high input',
  P0190: 'Fuel rail pressure sensor circuit',
  P0192: 'Fuel rail pressure sensor low input',
  P0193: 'Fuel rail pressure sensor high input',
  P0234: 'Turbo overboost',
  P0299: 'Turbo underboost',
  P0380: 'Glow plug/heater circuit A',
  P0401: 'EGR flow insufficient',
  P0402: 'EGR flow excessive',
  P0403: 'EGR control circuit',
  P0670: 'Glow plug control module circuit',
  P0671: 'Glow plug cylinder 1 circuit',
  P0672: 'Glow plug cylinder 2 circuit',
  P0673: 'Glow plug cylinder 3 circuit',
  P0674: 'Glow plug cylinder 4 circuit',
  P0683: 'Glow plug control module communication',
  P2002: 'Diesel particulate filter efficiency below threshold',
  P2146: 'Injector group A supply voltage circuit',
  P2149: 'Injector group B supply voltage circuit',
  P2463: 'Diesel particulate filter soot accumulation',
  U0100: 'Lost communication with engine ECU',
  U0101: 'Lost communication with transmission ECU',
  U0121: 'Lost communication with ABS module',
  U0155: 'Lost communication with instrument cluster',
  U1113: 'Function limitation due to fault messages received (VW: another module reported a fault)',
  P0088: 'Fuel rail/system pressure too high',
  P0089: 'Fuel pressure regulator performance',
  P0171: 'System too lean (bank 1)',
  P0172: 'System too rich (bank 1)',
  P0191: 'Fuel rail pressure sensor range/performance',
  P0201: 'Injector circuit / open – cylinder 1',
  P0202: 'Injector circuit / open – cylinder 2',
  P0203: 'Injector circuit / open – cylinder 3',
  P0204: 'Injector circuit / open – cylinder 4',
  P0261: 'Cylinder 1 injector circuit low',
  P0262: 'Cylinder 1 injector circuit high',
  P0264: 'Cylinder 2 injector circuit low',
  P0265: 'Cylinder 2 injector circuit high',
  P0267: 'Cylinder 3 injector circuit low',
  P0268: 'Cylinder 3 injector circuit high',
  P0270: 'Cylinder 4 injector circuit low',
  P0271: 'Cylinder 4 injector circuit high',
  P0263: 'Cylinder 1 contribution/balance',
  P0266: 'Cylinder 2 contribution/balance',
  P0269: 'Cylinder 3 contribution/balance',
  P0272: 'Cylinder 4 contribution/balance',
  P0300: 'Random/multiple cylinder misfire detected',
  P0301: 'Cylinder 1 misfire detected',
  P0302: 'Cylinder 2 misfire detected',
  P0303: 'Cylinder 3 misfire detected',
  P0304: 'Cylinder 4 misfire detected',
  P0351: 'Ignition coil A (cyl 1) circuit',
  P0352: 'Ignition coil B (cyl 2) circuit',
  P0353: 'Ignition coil C (cyl 3) circuit',
  P0354: 'Ignition coil D (cyl 4) circuit',
};

export const describeDtc = (code) => DTC_TEXT[code] ?? '';

// ---------- Mode 06 misfire monitor ----------

export const MISFIRE_MIDS = { 0xa1: 'All cylinders', 0xa2: 'Cyl 1', 0xa3: 'Cyl 2', 0xa4: 'Cyl 3', 0xa5: 'Cyl 4' };

/**
 * Parse a mode 06 response into test records.
 * CAN format: 46 then repeated [MID TID UASID V1 V2 MIN1 MIN2 MAX1 MAX2].
 */
export function parseMode06(messages) {
  const out = [];
  for (const m of messages) {
    if (m.data[0] !== 0x46) continue;
    const d = m.data.slice(1);
    for (let i = 0; i + 8 < d.length; i += 9) {
      out.push({
        ecu: m.ecu,
        mid: d[i],
        tid: d[i + 1],
        uasid: d[i + 2],
        value: (d[i + 3] << 8) | d[i + 4],
        min: (d[i + 5] << 8) | d[i + 6],
        max: (d[i + 7] << 8) | d[i + 8],
      });
    }
  }
  return out;
}

/** Turn mode 06 records into {mid: {current, ewma}} misfire counts. */
export function misfireCounts(records) {
  const out = {};
  for (const r of records) {
    if (!(r.mid in MISFIRE_MIDS)) continue;
    out[r.mid] ??= {};
    if (r.tid === 0x0c) out[r.mid].current = r.value; // misfires, last/current driving cycle
    if (r.tid === 0x0b) out[r.mid].ewma = r.value; // EWMA over last 10 driving cycles
  }
  return out;
}

/** Plain-language read of the evidence. Returns array of {level, text}. */
export function assessInjector({ misfires = {}, stft, ltft, dtcs = [] }) {
  const notes = [];
  const cyl = [0xa2, 0xa3, 0xa4, 0xa5]
    .map((mid, i) => ({ n: i + 1, c: misfires[mid]?.current ?? null, e: misfires[mid]?.ewma ?? null }))
    .filter((x) => x.c !== null || x.e !== null);
  if (cyl.length) {
    const score = (x) => (x.c ?? 0) + (x.e ?? 0);
    const sorted = [...cyl].sort((a, b) => score(b) - score(a));
    const top = sorted[0];
    const rest = sorted.slice(1);
    const restAvg = rest.reduce((s, x) => s + score(x), 0) / Math.max(rest.length, 1);
    if (score(top) > 0 && score(top) >= Math.max(5, restAvg * 3)) {
      notes.push({ level: 'critical', text: `Cylinder ${top.n} is misfiring far more than the others (${score(top)} counted vs about ${restAvg.toFixed(1)} on each other cylinder, current + 10-cycle average). Swap its ignition coil with a neighbouring cylinder, clear codes and re-test: if the misfire moves, it's the coil; if it stays on cylinder ${top.n}, suspect the injector, spark plug or compression.` });
    } else if (score(top) > 0) {
      notes.push({ level: 'warning', text: 'Misfires are spread across several cylinders. This points more to a shared cause (fuel pressure, air leak, MAF, fuel quality) than to one injector.' });
    } else {
      notes.push({ level: 'good', text: 'No misfires recorded by the engine ECU monitor yet. Drive a full warm-up cycle and read again.' });
    }
  }
  const total = (stft ?? 0) + (ltft ?? 0);
  if (stft != null && ltft != null) {
    if (total > 10) notes.push({ level: 'warning', text: `Combined fuel trim is +${total.toFixed(1)}%: the ECU is adding fuel (running lean). Consistent with a clogged/under-delivering injector, low fuel pressure or an air leak.` });
    else if (total < -10) notes.push({ level: 'warning', text: `Combined fuel trim is ${total.toFixed(1)}%: the ECU is removing fuel (running rich). Consistent with a leaking/dribbling injector or a sticking-open injector.` });
    else notes.push({ level: 'good', text: `Combined fuel trim is ${total.toFixed(1)}%, within ±10%.` });
  }
  const injCodes = dtcs.filter((c) => /^P02(0[1-4]|6[1-9]|7[0-2])$/.test(c));
  if (injCodes.length) notes.push({ level: 'critical', text: `Injector-specific fault codes stored: ${injCodes.join(', ')}. Check the injector connector and wiring for that cylinder before replacing parts.` });
  return notes;
}

// ---------- Rail pressure (PID 6D) ----------

/**
 * PID 6D "Fuel pressure control system" (SAE J1979): A = support bits,
 * B-C commanded rail pressure A, D-E actual rail pressure A (both 10 kPa/bit), F rail temp A.
 * Returns { commanded, actual } in bar (null where the support bit is clear).
 */
export function decodeRail6D(payload) {
  const [sup, b, c, d, e] = payload;
  return {
    commanded: sup & 0x01 ? ((b << 8) | c) / 10 : null,
    actual: sup & 0x02 ? ((d << 8) | e) / 10 : null,
  };
}

// ---------- Freeze frame (mode 02) ----------

/** PIDs worth reading from a freeze frame on a diesel or petrol. */
export const FREEZE_PIDS = [0x04, 0x05, 0x0c, 0x0d, 0x0b, 0x10, 0x23, 0x0f, 0x11, 0x42, 0x1f, 0x03, 0x06, 0x07];

/** Find "42 PID FRAME data..." and decode it with the mode 01 definition. */
export function decodeFreezeFrame(pid, messages, frame = 0) {
  for (const m of messages) {
    if (m.data[0] === 0x42 && m.data[1] === pid && m.data[2] === frame) {
      const payload = m.data.slice(3);
      if (pid === 0x02) return { ecu: m.ecu, dtc: payload[0] || payload[1] ? decodeDtc(payload[0], payload[1]) : null };
      const def = PIDS[pid];
      return { ecu: m.ecu, value: def ? def.decode(payload) : payload[0], raw: payload };
    }
  }
  return null;
}
