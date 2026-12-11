import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResponse } from '../js/obd.js';
import { parseReadDid, decodeDid, normaliseDid, guessDecodings, cylinderOutlier } from '../js/uds.js';

test('positive 0x22 reply', () => {
  const { messages } = parseResponse('7E8 05 62 F4 0C 0C 30 AA AA\r');
  const r = parseReadDid(messages, 'F40C');
  assert.deepEqual(r, { ok: true, data: [0x0c, 0x30] });
  assert.deepEqual(decodeDid(r.data, { type: 'u16', factor: 0.25 }).values, [780]);
});

test('negative reply, ignoring response-pending', () => {
  const { messages } = parseResponse('7E8 03 7F 22 78 AA AA AA AA\r7E8 03 7F 22 31 AA AA AA AA\r');
  const r = parseReadDid(messages, '1234');
  assert.equal(r.ok, false);
  assert.equal(r.nrc, 0x31);
});

test('response pending then positive reply', () => {
  const { messages } = parseResponse('7E8 03 7F 22 78 AA AA AA AA\r7E8 04 62 12 34 07 AA AA AA\r');
  assert.deepEqual(parseReadDid(messages, '1234'), { ok: true, data: [7] });
});

test('ignores other ECUs', () => {
  const { messages } = parseResponse('7E9 04 62 12 34 07 AA AA AA\r');
  assert.equal(parseReadDid(messages, '1234', '7E8'), null);
});

test('4×s16 per-cylinder decode with factor', () => {
  const bytes = [0x00, 0x0c, 0xff, 0xe7, 0x01, 0x54, 0x00, 0x08];
  const v = decodeDid(bytes, { type: 's16', count: 4, factor: 0.01 }).values;
  assert.deepEqual(v.map((x) => +x.toFixed(2)), [0.12, -0.25, 3.4, 0.08]);
});

test('ascii and DID normalisation', () => {
  assert.equal(decodeDid([0x34, 0x4c, 0x00], { type: 'ascii' }).text, '4L');
  assert.equal(normaliseDid('0xf40c'), 'F40C');
  assert.equal(normaliseDid('fd'), '00FD');
  assert.throws(() => normaliseDid('XYZ'));
});

test('guesses', () => {
  assert.match(guessDecodings([0xff, 0xe7]), /s16 -25/);
  assert.match(guessDecodings([0, 1, 0, 2, 0, 3, 0, 4]), /4×s16 \[1, 2, 3, 4\]/);
});

test('cylinder outlier', () => {
  assert.equal(cylinderOutlier([0.12, -0.25, 3.4, 0.08]).index, 2);
  assert.equal(cylinderOutlier([0.1, 0.12, 0.11, 0.1]), null);
  assert.equal(cylinderOutlier([0, 0, 0, 0]), null);
});

test('bundled Golf Mk7 TDI profile is valid', async () => {
  const { readFile } = await import('node:fs/promises');
  const { TYPES } = await import('../js/uds.js');
  const p = JSON.parse(await readFile(new URL('../profiles/golf-mk7-tdi.json', import.meta.url)));
  assert.match(p.license, /CC BY-SA 4\.0/);
  const cyl = new Set();
  for (const e of p.entries) {
    assert.equal(normaliseDid(e.did), e.did);
    assert.ok(TYPES[e.type] || ['ascii', 'hex'].includes(e.type), e.did);
    if (e.group === 'Injection quantity deviation') cyl.add(e.cyl);
  }
  assert.deepEqual([...cyl].sort(), [1, 2, 3, 4]);
});

test('back-leak assessment', async () => {
  const { assessBackLeak } = await import('../js/backleak.js');
  assert.deepEqual(assessBackLeak([4, 4.5, 14, 4.2]).flagged, [3]);
  assert.equal(assessBackLeak([4, 4.5, 14, 4.2]).level, 'critical');
  assert.equal(assessBackLeak([4, 4.5, 5, 4.2]).level, 'good');
  assert.equal(assessBackLeak([0.2, 0.3, 0.7, 0.2]).level, 'good'); // 2× but < 1 ml difference
  assert.equal(assessBackLeak([4, NaN, 5, 4]).level, 'none');
});
