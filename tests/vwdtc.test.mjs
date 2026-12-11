import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResponse, toIsoTpFrames, assembleIsoTp } from '../js/obd.js';
import { parseUdsDtcs, parseClear, statusLabel, toEvidence, STATUS } from '../js/vwdtc.js';

const msgs = (id, data) => assembleIsoTp(toIsoTpFrames(data).map((bytes) => ({ id, bytes })));

test('parse VW fault memory with status and failure type', () => {
  const data = [0x59, 0x02, 0xff,
    0x02, 0x69, 0x00, 0x2f, // P0269 00 active
    0x03, 0x03, 0x00, 0x28, // P0303 00 intermittent (confirmed, not active)
    0x02, 0x01, 0x13, 0x24, // P0201 13 pending + failed since clear
    0x04, 0x01, 0x00, 0x00, // status 0: not relevant, skipped
    0xd1, 0x13, 0x00, 0x08]; // U1113 00 confirmed
  const r = parseUdsDtcs(msgs('7E8', data), '7E8');
  assert.equal(r.ok, true);
  assert.deepEqual(r.dtcs.map((d) => `${d.full} ${d.state}`), [
    'P0269 00 Active', 'P0303 00 Intermittent', 'P0201 13 Pending', 'U1113 00 Intermittent']);
  assert.match(r.dtcs[2].desc, /Injector circuit.*open circuit/);
  assert.deepEqual(toEvidence(r.dtcs).map((d) => d.type), ['Stored', 'Stored', 'Pending', 'Stored']);
});

test('no faults, negative reply, other ECU', () => {
  assert.deepEqual(parseUdsDtcs(msgs('778', [0x59, 0x02, 0xff]), '778'), { ok: true, dtcs: [] });
  const neg = parseUdsDtcs(parseResponse('778 03 7F 19 11 AA AA AA AA\r').messages, '778');
  assert.equal(neg.ok, false);
  assert.equal(parseUdsDtcs(msgs('7E8', [0x59, 0x02, 0xff]), '778'), null);
});

test('clear replies', () => {
  assert.deepEqual(parseClear(parseResponse('7E8 01 54 AA AA AA AA AA AA\r').messages, '7E8'), { ok: true });
  assert.match(parseClear(parseResponse('7E8 03 7F 14 22 AA AA AA AA\r').messages, '7E8').text, /engine off/);
  assert.equal(parseClear(parseResponse('7E8 03 7F 14 78 AA AA AA AA\r7E8 01 54 AA AA AA AA AA AA\r').messages).ok, true);
});

test('status labels', () => {
  assert.equal(statusLabel(STATUS.testFailed | STATUS.confirmed), 'Active');
  assert.equal(statusLabel(STATUS.confirmed), 'Intermittent');
  assert.equal(statusLabel(STATUS.pending), 'Pending');
});

test('extended data / snapshot request and raw parse', async () => {
  const { dtcRecordRequest, parseDtcRecord } = await import('../js/vwdtc.js');
  const d = { bytes: [0x02, 0x69, 0x00] };
  assert.equal(dtcRecordRequest(d, '06'), '19060269 00FF'.replace(' ', ''));
  const r = parseDtcRecord(msgs('7E8', [0x59, 0x06, 0x02, 0x69, 0x00, 0x2f, 0x01, 0x05, 0x02]), '06', '7E8');
  assert.deepEqual(r, { ok: true, status: 0x2f, raw: [0x01, 0x05, 0x02] });
  assert.equal(parseDtcRecord(msgs('7E8', [0x7f, 0x19, 0x31]), '04', '7E8').ok, false);
});
