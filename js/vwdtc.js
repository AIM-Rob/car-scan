// VW fault memory over UDS (ISO 14229 service 0x19 ReadDTCInformation, 0x14 ClearDiagnosticInformation).
// Pure helpers, unit tested. This is what VCDS/OBDeleven show as "fault codes" per module.
import { decodeDtc, describeDtc, hex } from './obd.js';
import { NRC } from './uds.js';

/** Request: report DTCs by status mask, all status bits. */
export const READ_DTCS = '1902FF';
/** Request: clear all DTC groups. */
export const CLEAR_DTCS = '14FFFFFF';

/** ISO 14229 DTC status bits. */
export const STATUS = {
  testFailed: 0x01,
  testFailedThisCycle: 0x02,
  pending: 0x04,
  confirmed: 0x08,
  notCompletedSinceClear: 0x10,
  failedSinceClear: 0x20,
  notCompletedThisCycle: 0x40,
  warningLamp: 0x80,
};

/** SAE J2012 failure type byte (the last 2 digits VCDS/OBDeleven show after the code). */
export const FTB = {
  0x00: 'no sub-type information', 0x01: 'general electrical failure', 0x02: 'general signal failure',
  0x11: 'short to ground', 0x12: 'short to battery', 0x13: 'open circuit', 0x14: 'short to ground or open',
  0x15: 'short to battery or open', 0x16: 'voltage below threshold', 0x17: 'voltage above threshold',
  0x18: 'current below threshold', 0x19: 'current above threshold', 0x1c: 'voltage out of range',
  0x1f: 'circuit intermittent', 0x21: 'signal amplitude < minimum', 0x22: 'signal amplitude > maximum',
  0x29: 'signal invalid', 0x31: 'no signal', 0x62: 'signal compare failure', 0x64: 'signal plausibility failure',
  0x71: 'actuator stuck', 0x72: 'actuator stuck open', 0x73: 'actuator stuck closed', 0x84: 'signal below allowable range',
  0x85: 'signal above allowable range', 0x92: 'performance or incorrect operation', 0x96: 'component internal failure',
};

/** Human status, VCDS-style: active now ("static"), intermittent, pending. */
export function statusLabel(st) {
  if (st & STATUS.testFailed) return 'Active';
  if (st & STATUS.confirmed) return 'Intermittent';
  if (st & STATUS.pending) return 'Pending';
  if (st & STATUS.failedSinceClear) return 'Occurred since last clear';
  return 'Stored';
}

/** Statuses worth showing (the ECU may list every supported DTC with status 0). */
export const isRelevant = (st) => (st & (STATUS.testFailed | STATUS.pending | STATUS.confirmed | STATUS.failedSinceClear)) !== 0;

/**
 * Parse "59 02 <availMask> [DTC_hi DTC_mid FTB status]..." from one ECU.
 * Returns { ok:true, dtcs:[...] } | { ok:false, nrc, text } | null (no reply).
 */
export function parseUdsDtcs(messages, ecu = null) {
  let negative = null;
  for (const m of messages) {
    if (ecu && m.ecu && m.ecu !== ecu) continue;
    const d = m.data;
    if (d[0] === 0x59 && d[1] === 0x02) {
      const dtcs = [];
      for (let i = 3; i + 3 < d.length; i += 4) {
        const [a, b, ftb, st] = d.slice(i, i + 4);
        if (!a && !b && !ftb) continue;
        if (!isRelevant(st)) continue;
        const code = decodeDtc(a, b);
        dtcs.push({
          code,
          bytes: [a, b, ftb],
          ftb,
          full: `${code} ${hex(ftb)}`,
          status: st,
          state: statusLabel(st),
          active: !!(st & STATUS.testFailed),
          warningLamp: !!(st & STATUS.warningLamp),
          desc: [describeDtc(code), FTB[ftb] && ftb ? FTB[ftb] : ''].filter(Boolean).join(': '),
        });
      }
      return { ok: true, dtcs };
    }
    if (d[0] === 0x7f && d[1] === 0x19 && d[2] !== 0x78) negative = { ok: false, nrc: d[2], text: NRC[d[2]] ?? `NRC 0x${hex(d[2])}` };
  }
  return negative;
}

/** Parse the reply to 14 FF FF FF. Returns { ok:true } | { ok:false, nrc, text } | null. */
export function parseClear(messages, ecu = null) {
  for (const m of messages) {
    if (ecu && m.ecu && m.ecu !== ecu) continue;
    if (m.data[0] === 0x54) return { ok: true };
    if (m.data[0] === 0x7f && m.data[1] === 0x14 && m.data[2] !== 0x78) {
      const why = m.data[2] === 0x22 ? 'conditions not correct (switch the engine off, ignition on)' : NRC[m.data[2]] ?? `NRC 0x${hex(m.data[2])}`;
      return { ok: false, nrc: m.data[2], text: why };
    }
  }
  return null;
}

/** Map UDS DTCs to the {code, type} shape the diagnosis engine uses. */
export function toEvidence(dtcs) {
  return dtcs.map((d) => ({ code: d.code, type: d.status & STATUS.confirmed || d.active ? 'Stored' : 'Pending', source: 'VW', ftb: d.ftb }));
}

/** Request for one DTC's extended data (sub 06) or snapshot (sub 04), all records. */
export function dtcRecordRequest(dtc, sub) {
  return `19${sub}${dtc.bytes.map((x) => hex(x)).join('')}FF`;
}

/**
 * Parse "59 <sub> <DTC 3 bytes> <status> <records...>". The record layout is manufacturer-specific
 * and VW doesn't publish it, so the records are returned raw (never interpreted).
 * Returns { ok:true, status, raw:number[] } | { ok:false, text } | null.
 */
export function parseDtcRecord(messages, sub, ecu = null) {
  const subByte = parseInt(sub, 16);
  for (const m of messages) {
    if (ecu && m.ecu && m.ecu !== ecu) continue;
    const d = m.data;
    if (d[0] === 0x59 && d[1] === subByte) return { ok: true, status: d[5], raw: d.slice(6) };
    if (d[0] === 0x7f && d[1] === 0x19 && d[2] !== 0x78) return { ok: false, text: NRC[d[2]] ?? `NRC 0x${hex(d[2])}` };
  }
  return null;
}
