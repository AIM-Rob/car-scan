import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseResponse, toIsoTpFrames, assembleIsoTp, decodePid, decodeMultiPid, decodeSupported,
  decodeDtc, parseDtcs, parseMode06, misfireCounts, assessInjector,
} from '../js/obd.js';

test('single-frame RPM with padding', () => {
  const { messages } = parseResponse('7E8 04 41 0C 1A F8 AA AA AA\r\r>');
  assert.equal(decodePid(0x0c, messages).value, 0x1af8 / 4);
});

test('fuel trims decode to percent', () => {
  const { messages } = parseResponse('7E8 03 41 06 8C\r7E8 03 41 07 70\r');
  assert.ok(Math.abs(decodePid(0x06, messages).value - 9.375) < 1e-9);
  assert.ok(Math.abs(decodePid(0x07, messages).value + 12.5) < 1e-9);
});

test('multi-frame VIN reassembles', () => {
  const vin = 'WVWZZZAUZHW123456';
  const data = [0x49, 0x02, 0x01, ...[...vin].map((c) => c.charCodeAt(0))];
  const frames = toIsoTpFrames(data).map((bytes) => ({ id: '7E8', bytes }));
  const [m] = assembleIsoTp(frames);
  assert.equal(String.fromCharCode(...m.data.slice(3)), vin);
});

test('batched PIDs walk correctly', () => {
  const frames = toIsoTpFrames([0x41, 0x0c, 0x0c, 0x30, 0x06, 0x8c, 0x07, 0x80, 0x05, 0x82])
    .map((bytes) => ({ id: '7E8', bytes }));
  const vals = decodeMultiPid(assembleIsoTp(frames));
  assert.equal(vals.get(0x0c), 780);
  assert.equal(vals.get(0x07), 0);
  assert.equal(vals.get(0x05), 90);
});

test('supported PID bitmap', () => {
  assert.deepEqual(decodeSupported(0, [0x80, 0, 0, 0x01]), [0x01, 0x20]);
});

test('DTC decoding from two ECUs', () => {
  assert.equal(decodeDtc(0x03, 0x03), 'P0303');
  assert.equal(decodeDtc(0xc1, 0x00), 'U0100');
  const { messages } = parseResponse('7E8 06 43 02 03 03 01 71\r7E9 02 43 00\r');
  assert.deepEqual(parseDtcs(messages, 0x43), [
    { ecu: '7E8', codes: ['P0303', 'P0171'] },
    { ecu: '7E9', codes: [] },
  ]);
});

test('mode 06 misfire records', () => {
  const data = [0x46, 0xa4, 0x0b, 0x24, 0, 20, 0, 0, 0xff, 0xff, 0xa4, 0x0c, 0x24, 0, 37, 0, 0, 0xff, 0xff];
  const frames = toIsoTpFrames(data).map((bytes) => ({ id: '7E8', bytes }));
  const counts = misfireCounts(parseMode06(assembleIsoTp(frames)));
  assert.deepEqual(counts[0xa4], { ewma: 20, current: 37 });
});

test('assessment flags a single bad cylinder and lean trims', () => {
  const notes = assessInjector({
    misfires: { 0xa2: { current: 1 }, 0xa3: { current: 0 }, 0xa4: { current: 40 }, 0xa5: { current: 2 } },
    stft: 6, ltft: 9, dtcs: ['P0203'],
  });
  assert.match(notes[0].text, /Cylinder 3/);
  assert.equal(notes[0].level, 'critical');
  assert.ok(notes.some((n) => /lean/.test(n.text)));
  assert.ok(notes.some((n) => /P0203/.test(n.text)));
});

test('PID 6D commanded vs actual rail pressure', async () => {
  const { decodeRail6D } = await import('../js/obd.js');
  // supports A commanded + actual; 300.0 bar commanded (3000 ×10 kPa), 295.5 bar actual
  assert.deepEqual(decodeRail6D([0x03, 0x0b, 0xb8, 0x0b, 0x8b, 0x50]), { commanded: 300, actual: 295.5 });
  assert.deepEqual(decodeRail6D([0x02, 0, 0, 0x0b, 0x8b, 0]), { commanded: null, actual: 295.5 });
});

test('freeze frame decode', async () => {
  const { decodeFreezeFrame } = await import('../js/obd.js');
  const { messages } = parseResponse('7E8 05 42 02 00 03 03 AA AA\r7E8 05 42 0C 00 0C 30 AA AA\r');
  assert.equal(decodeFreezeFrame(0x02, messages).dtc, 'P0303');
  assert.equal(decodeFreezeFrame(0x0c, messages).value, 780);
  assert.equal(decodeFreezeFrame(0x05, messages), null);
});

test('BLE picker options include the Veepeak FFF0 service and name filters', async () => {
  const { bleRequestOptions } = await import('../js/transport.js');
  const o = bleRequestOptions();
  assert.ok(o.filters.some((f) => f.services?.includes(0xfff0)));
  assert.ok(o.filters.some((f) => f.namePrefix === 'VEEPEAK'));
  assert.ok(o.optionalServices.includes(0xfff0));
  assert.equal(bleRequestOptions(true).acceptAllDevices, true);
});

test('clone that ignores ATS1 (spaces off, headers on)', async () => {
  const { messages } = parseResponse('7E8064100BE3FA813\r');
  assert.deepEqual(messages[0], { ecu: '7E8', data: [0x41, 0x00, 0xbe, 0x3f, 0xa8, 0x13] });
});

test('clone that ignores ATH1 (headers off) single and multi-frame', async () => {
  let r = parseResponse('41 0C 1A F8 \r\r>');
  assert.equal(decodePid(0x0c, r.messages).value, 0x1af8 / 4);
  r = parseResponse('410D32\r');
  assert.equal(decodePid(0x0d, r.messages).value, 0x32);
  r = parseResponse('014\r0: 49 02 01 57 56 57\r1: 5A 5A 5A 41 55 5A 48\r2: 57 31 32 33 34 35 36\r');
  assert.equal(String.fromCharCode(...r.messages[0].data.slice(3)), 'WVWZZZAUZHW123456');
});

test('adapter errors are reported, NO DATA is not an error', () => {
  assert.deepEqual(parseResponse('SEARCHING...\rCAN ERROR\r').errors, ['CAN ERROR']);
  assert.deepEqual(parseResponse('NO DATA\r').errors, []);
  assert.deepEqual(parseResponse('?\r').errors, ['?']);
});

test('decodeMultiPid uses the engine reply when the gearbox answers first', async () => {
  const { parseResponse, decodeMultiPid } = await import('../js/obd.js');
  const raw = '7E8 10 0B 41 0C 0C 30 05 7B\r7E9 05 41 0C 0C 30 AA AA\r7E8 21 23 01 F4 0D 00 AA AA';
  const vals = decodeMultiPid(parseResponse(raw).messages);
  assert.equal(vals.get(0x05), 0x7b - 40);
  assert.ok(vals.has(0x23) && vals.has(0x0d));
});
