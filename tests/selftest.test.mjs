import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReplayIndex, parseRecording } from '../js/replay.js';
import { summariseSelfTest, reportText } from '../js/selftest.js';

test('replay index groups replies per command in order', () => {
  const t = [[0, 'tx', 'ATZ'], [1, 'rx', 'ELM327 v2.2'], [2, 'tx', '010C'], [3, 'rx', '7E8 04 41 0C 0C 30'],
    [4, 'tx', '010C'], [5, 'rx', '7E8 04 41 0C 0D 00'], [6, 'tx', '0902'], [7, 'rx', '7E8 10 14 49 02 01 57 56 57'], [8, 'rx', '7E8 21 5A 5A 5A 41 55 5A 48'],
    [9, 'mon', '280 49 0E 00 00 00 00 00 00']];
  const { replies, monitor } = buildReplayIndex(t);
  assert.deepEqual(replies.get('010C'), ['7E8 04 41 0C 0C 30', '7E8 04 41 0C 0D 00']);
  assert.equal(replies.get('0902')[0].split('\r').length, 2);
  assert.equal(monitor.length, 1);
});

test('recordings: debug bundle JSON and traffic CSV', () => {
  assert.equal(parseRecording(JSON.stringify({ traffic: [[0, 'tx', 'ATI']] })).length, 1);
  const csv = 'time_iso,direction,text\n2026-12-11T10:00:00.000Z,tx,010C\n2026-12-11T10:00:00.050Z,rx,7E8 04 41 0C 0C 30\n';
  assert.deepEqual(parseRecording(csv)[1].slice(1), ['rx', '7E8 04 41 0C 0C 30']);
  assert.throws(() => parseRecording('a,b\n1,2'), /traffic log/);
});

test('self-test summary', () => {
  const all = Object.fromEntries(['obd', 'vwdtc', 'modules', 'injdids', 'rail', 'speed'].map((k) => [k, { status: 'pass', detail: '' }]));
  assert.match(summariseSelfTest(all).verdict, /Everything/);
  assert.ok(summariseSelfTest(all).lines.every((l) => l.works));
  const partial = { ...all, injdids: { status: 'fail', detail: 'none' } };
  const s = summariseSelfTest(partial);
  assert.equal(s.lines.find((l) => /Per-cylinder/.test(l.what)).works, false);
  assert.match(s.verdict, /1 check\(s\) failed/);
  assert.match(summariseSelfTest({ obd: { status: 'fail' } }).verdict, /could not talk/);
  assert.match(reportText({ when: 0, adapter: 'X', transport: 'Y' }, partial, [['injdids', 'Per-cyl']]), /✗ Per-cyl: none/);
});
