import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDtc, cylinderStats, railStats, checkConditions, diagnose, compareAfterClear } from '../js/diagnose.js';

const stats = (means) => means.map((m) => (m == null ? null : { mean: m, min: m, max: m, sd: 0.05, n: 10 }));

test('DTC classification', () => {
  assert.deepEqual(classifyDtc('P0203'), { kind: 'injectorCircuit', cylinder: 3 });
  assert.deepEqual(classifyDtc('P0262'), { kind: 'injectorCircuit', cylinder: 1 });
  assert.deepEqual(classifyDtc('P0269'), { kind: 'contribution', cylinder: 3 });
  assert.deepEqual(classifyDtc('P0272'), { kind: 'contribution', cylinder: 4 });
  assert.deepEqual(classifyDtc('P0302'), { kind: 'misfire', cylinder: 2 });
  assert.deepEqual(classifyDtc('P0673'), { kind: 'glowPlug', cylinder: 3 });
  assert.equal(classifyDtc('P0087').kind, 'railPressure');
  assert.equal(classifyDtc('P2147').kind, 'injectorSupply');
  assert.equal(classifyDtc('U0100').kind, 'other');
});

test('stats helpers', () => {
  const [a, b] = cylinderStats([[1, 2, 3], []]);
  assert.equal(a.mean, 2);
  assert.equal(b, null);
  const r = railStats([{ commanded: 300, actual: 290 }, { commanded: 300, actual: 300 }, { commanded: 800, actual: 600 }]);
  assert.equal(r.worstSag, -200);
  assert.equal(railStats([{ commanded: 1, actual: 1 }]), null);
});

test('conditions', () => {
  assert.equal(checkConditions({ coolant: 85, rpm: [800, 810, 790] }).ok, true);
  assert.match(checkConditions({ coolant: 50, rpm: [800] }).issues[0], /not fully warm/);
  assert.match(checkConditions({ coolant: 85, rpm: [700, 1000, 650, 950, 600, 1050, 700, 990, 640, 1000] }).issues[0], /not steady/);
  // one throttle blip among steady idle samples is tolerated
  assert.equal(checkConditions({ coolant: 85, rpm: [800, 805, 795, 2600, 800, 810, 790, 800, 805, 798] }).ok, true);
});

test('one cylinder with deviation + code + back-leak = strong suspect', () => {
  const r = diagnose({
    dtcs: [{ code: 'P0269', type: 'Stored' }],
    conditions: { ok: true, issues: [] },
    cyl: { stats: stats([-0.2, 0.3, 2.4, -0.4]), unit: 'mg/str', limit: 1.5 },
    backleak: { values: [4, 4.5, 14, 4.2], flagged: [3] },
  });
  assert.equal(r.level, 'critical');
  assert.match(r.headline, /Injector 3 is the strong suspect/);
  assert.equal(r.suspects[0].cylinder, 3);
});

test('deviation alone = possible, asks for confirmation', () => {
  const r = diagnose({ dtcs: [], conditions: { ok: true, issues: [] }, cyl: { stats: stats([-0.2, 0.3, 2.4, -0.4]), unit: 'mg/str', limit: 1.5 } });
  assert.equal(r.level, 'warning');
  assert.match(r.headline, /possible suspect/);
  assert.match(r.nextSteps[0], /Confirm cylinder 3/);
});

test('circuit code steers to wiring first', () => {
  const r = diagnose({ dtcs: [{ code: 'P0202', type: 'Stored' }], cyl: null });
  assert.ok(r.findings.some((f) => /connector/.test(f.text)));
  assert.equal(r.suspects[0].cylinder, 2);
});

test('all cylinders shifted = shared cause, no single suspect', () => {
  const r = diagnose({ dtcs: [], conditions: { ok: true, issues: [] }, cyl: { stats: stats([1.2, 1.3, 1.1, 1.25]), unit: 'mg/str', limit: 1.5 } });
  assert.equal(r.suspects.length, 0);
  assert.ok(r.findings.some((f) => /shared cause/.test(f.text)));
});

test('healthy engine', () => {
  const r = diagnose({
    dtcs: [], conditions: { ok: true, issues: [] },
    cyl: { stats: stats([0.1, -0.2, 0.15, -0.05]), unit: 'mg/str', limit: 1.5 },
    rail: railStats([{ commanded: 300, actual: 298 }, { commanded: 300, actual: 302 }, { commanded: 900, actual: 880 }]),
  });
  assert.equal(r.level, 'good');
  assert.ok(r.findings.some((f) => /tracked/.test(f.text)));
});

test('rail sag flagged', () => {
  const r = diagnose({ dtcs: [{ code: 'P0087', type: 'Stored' }], rail: railStats([{ commanded: 300, actual: 290 }, { commanded: 900, actual: 700 }, { commanded: 900, actual: 720 }]) });
  assert.ok(r.findings.some((f) => /fell 200 bar/.test(f.text)));
});

test('cold, unsteady test is caveated', () => {
  const r = diagnose({ dtcs: [], conditions: checkConditions({ coolant: 45, rpm: [800, 800, 800] }), cyl: { stats: stats([0, 0, 0, 0]), unit: '', limit: 1.5 } });
  assert.match(r.nextSteps[0], /fully warm/);
});

test('compare after clear', () => {
  const r = compareAfterClear([{ code: 'P0269' }, { code: 'P0303' }], [{ code: 'P0269' }, { code: 'P0101' }]);
  assert.deepEqual(r, { returned: ['P0269'], cleared: ['P0303'], new: ['P0101'] });
});

test('a code stored and pending is counted once', () => {
  const r = diagnose({ dtcs: [{ code: 'P0269', type: 'Stored' }, { code: 'P0269', type: 'Pending' }], cyl: null });
  assert.equal(r.suspects[0].reasons.length, 1);
  assert.equal(r.suspects[0].score, 3);
});

test('warm hunting is a finding, not just a condition', () => {
  const r = diagnose({
    dtcs: [], conditions: { ok: false, issues: ['Idle not steady (±120 rpm). Switch off A/C, lights and fans, and don\'t touch the throttle.'] },
    idle: { median: 900, p5: 750, p95: 1060, swing: 310, huntSd: 90, huntsPerMin: 20 },
    cyl: { stats: [0.1, -0.2, 0.15, -0.05].map((m) => ({ mean: m, sd: 0.05 })), unit: '', limit: 1.5 },
  });
  assert.ok(r.findings.some((f) => /Idle hunts while warm/.test(f.text)));
  assert.ok(!r.findings.some((f) => /Test conditions: Idle not steady/.test(f.text)));
});
