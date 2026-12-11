// Pure UDS (ISO 14229) helpers for ReadDataByIdentifier (service 0x22). No DOM, unit tested.
import { hex } from './obd.js';

export const NRC = {
  0x10: 'General reject',
  0x11: 'Service not supported',
  0x12: 'Sub-function not supported',
  0x13: 'Incorrect message length',
  0x14: 'Response too long',
  0x22: 'Conditions not correct',
  0x31: 'Request out of range (DID not supported)',
  0x33: 'Security access denied',
  0x78: 'Response pending',
  0x7e: 'Not supported in active session',
  0x7f: 'Service not supported in active session',
};

/** Standard DIDs that any UDS engine ECU should answer. F4xx mirrors OBD mode 01 PID xx. */
export const STANDARD_PROFILE = [
  { did: 'F190', name: 'VIN', type: 'ascii' },
  { did: 'F187', name: 'VW spare part number', type: 'ascii' },
  { did: 'F189', name: 'Software version', type: 'ascii' },
  { did: 'F40C', name: 'Engine RPM (via UDS)', type: 'u16', factor: 0.25, unit: 'rpm' },
  { did: 'F405', name: 'Coolant temp (via UDS)', type: 'u8', offset: -40, unit: '°C' },
  { did: 'F423', name: 'Fuel rail pressure (via UDS)', type: 'u16', factor: 0.1, unit: 'bar' },
];

/**
 * DIDs that only exist in the built-in simulator, for trying the per-cylinder view.
 * They are NOT real VW identifiers.
 */
export const SIMULATOR_PROFILE = [
  ...STANDARD_PROFILE.slice(3),
  { did: 'FD10', name: 'Injector qty deviation', type: 's16', count: 4, factor: 0.01, unit: 'mg/stroke', group: 'Injector quantity deviation', limit: 2 },
  { did: 'FD20', name: 'Idle smoothness correction', type: 's16', count: 4, factor: 0.01, unit: 'rpm', group: 'Idle smoothness correction' },
];

export const TYPES = { u8: 1, s8: 1, u16: 2, s16: 2, u32: 4, s32: 4 };

export function normaliseDid(text) {
  const did = String(text).trim().toUpperCase().replace(/^0X/, '');
  if (!/^[0-9A-F]{1,4}$/.test(did)) throw new Error(`"${text}" is not a 2-byte hex DID`);
  return did.padStart(4, '0');
}

/**
 * Find the reply to "22 DID" in assembled ISO-TP messages.
 * Returns {ok:true, data:number[]} | {ok:false, nrc, text} | null (no reply).
 * A "response pending" (0x78) is skipped in favour of the final reply when both are present.
 */
export function parseReadDid(messages, did, ecu = '7E8') {
  const hi = parseInt(did.slice(0, 2), 16);
  const lo = parseInt(did.slice(2), 16);
  let negative = null;
  for (const m of messages) {
    if (ecu && m.ecu && m.ecu !== ecu) continue; // ecu null = adapter sent no headers
    const d = m.data;
    if (d[0] === 0x62 && d[1] === hi && d[2] === lo) return { ok: true, data: d.slice(3) };
    if (d[0] === 0x7f && d[1] === 0x22 && d[2] !== 0x78) negative = { ok: false, nrc: d[2], text: NRC[d[2]] ?? `NRC 0x${hex(d[2])}` };
  }
  return negative;
}

function readInt(bytes, at, size, signed) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + bytes[at + i];
  if (signed && v >= 2 ** (size * 8 - 1)) v -= 2 ** (size * 8);
  return v;
}

/**
 * Decode DID payload according to a profile entry.
 * Returns {values:number[]} for numeric types (count values, big-endian), or {text} for ascii/hex.
 */
export function decodeDid(bytes, { type = 'hex', count = 1, factor = 1, offset = 0 } = {}) {
  if (type === 'ascii') return { text: String.fromCharCode(...bytes.filter((b) => b >= 0x20 && b < 0x7f)).trim() };
  if (type === 'hex' || !TYPES[type]) return { text: bytes.map((b) => hex(b)).join(' ') };
  const size = TYPES[type];
  const signed = type.startsWith('s');
  const values = [];
  for (let i = 0; i < count && (i + 1) * size <= bytes.length; i++) {
    values.push(readInt(bytes, i * size, size, signed) * factor + offset);
  }
  return { values };
}

/** Short human hint of how a payload might decode, used in the scanner. */
export function guessDecodings(bytes) {
  const out = [];
  if (bytes.length === 1) out.push(`u8 ${bytes[0]}`, `s8 ${readInt(bytes, 0, 1, true)}`);
  if (bytes.length === 2) out.push(`u16 ${readInt(bytes, 0, 2, false)}`, `s16 ${readInt(bytes, 0, 2, true)}`);
  if (bytes.length === 4) out.push(`u32 ${readInt(bytes, 0, 4, false)}`);
  if (bytes.length >= 4 && bytes.length % 2 === 0 && bytes.length <= 16) {
    const n = bytes.length / 2;
    out.push(`${n}×s16 [${Array.from({ length: n }, (_, i) => readInt(bytes, i * 2, 2, true)).join(', ')}]`);
  }
  const printable = bytes.filter((b) => b >= 0x20 && b < 0x7f).length;
  if (bytes.length >= 4 && printable / bytes.length > 0.8) out.push(`"${String.fromCharCode(...bytes.filter((b) => b >= 0x20 && b < 0x7f))}"`);
  return out.join(' · ');
}

/** Find the cylinder that stands out in a set of per-cylinder values. */
export function cylinderOutlier(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  if (nums.length < 3) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const devs = values.map((v) => (Number.isFinite(v) ? Math.abs(v - median) : -1));
  const worst = devs.indexOf(Math.max(...devs));
  const others = devs.filter((_, i) => i !== worst && devs[i] >= 0);
  const typical = others.reduce((s, d) => s + d, 0) / Math.max(others.length, 1);
  if (devs[worst] > 0 && devs[worst] > typical * 3) {
    return { index: worst, deviation: values[worst] - median, median };
  }
  return null;
}
