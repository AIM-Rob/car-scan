import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summariseMarkers } from '../js/diagnose.js';
import { parseCsv, markersFromCsv } from '../js/csvview.js';

test('marker summary: revs flare and cylinder 3 moves', () => {
  const samples = [];
  for (let t = 0; t < 60; t += 0.5) {
    const flare = t > 28 && t < 31;
    samples.push({ t, rpm: flare ? 1400 : 950, coolant: 10 + t * 0.2, railSpec: 300, railAct: flare ? 250 : 298, dev: [0.1, -0.2, flare ? 4.0 : 1.0, 0.0] });
  }
  const [m] = summariseMarkers(samples, [{ t: 31, label: 'revs high' }]);
  assert.equal(m.rpmMax, 1400);
  assert.equal(m.rpmTypical, 950);
  assert.equal(m.railWorstGap, -50);
  assert.equal(m.cylinderMovedMost, 3);
  assert.match(m.text, /Marker 1 at 31 s \(16 °C\)/);
  assert.match(m.text, /\+450/);
  assert.match(m.text, /cylinder 3 moved most/);
});

test('no markers, no output', () => {
  assert.deepEqual(summariseMarkers([{ t: 0, rpm: 800 }], []), []);
});

test('markers round-trip through CSV', () => {
  const rows = parseCsv('time_iso,t_s,Engine RPM (rpm),marker\n2026-12-11T10:00:00Z,0,800,\n2026-12-11T10:00:01Z,1.5,1300,symptom 1\n');
  assert.deepEqual(markersFromCsv(rows), [{ t: 1.5, label: 'symptom 1' }]);
});
