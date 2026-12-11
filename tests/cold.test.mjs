import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idleQuality, analyseColdStart, diagnoseCold } from '../js/diagnose.js';

// 1 sample per 0.5 s
const series = (secs, f) => Array.from({ length: secs * 2 }, (_, i) => f(i / 2));

test('idle quality: steady vs hunting', () => {
  const steady = idleQuality(series(60, (t) => [t, 850 + Math.sin(t * 7) * 10]));
  assert.ok(steady.huntSd < 15 && steady.swing < 40);
  const hunting = idleQuality(series(60, (t) => [t, 950 + Math.sin(t * 1.5) * 180]));
  assert.ok(hunting.huntSd > 35, `huntSd ${hunting.huntSd}`);
  assert.ok(hunting.swing > 300);
  assert.ok(hunting.huntsPerMin > 5);
});

function coldLog({ huntCold = true, cyl3Cold = 4.5, coolantStart = 8, iat = 9 } = {}) {
  const samples = [];
  for (let t = 0; t < 2; t += 0.5) samples.push({ t, rpm: 0, coolant: coolantStart, iat });
  for (let t = 2; t < 4; t += 0.25) samples.push({ t, rpm: 250 });
  for (let t = 4; t < 300; t += 0.5) {
    const coolant = coolantStart + (t - 4) * 0.3;
    const cold = coolant < 40;
    const rpm = t < 6 ? 1400 : 950 + (cold && huntCold ? Math.sin(t * 1.5) * 170 : Math.sin(t * 9) * 10);
    const d3 = cold ? cyl3Cold : 0.3;
    samples.push({ t, rpm, coolant, iat, dev: [0.2, -0.3, d3, 0.1], railSpec: 300, railAct: 296 });
  }
  return { crankT: 2, startT: 4, samples };
}

test('cold start analysis bands and crank time', () => {
  const a = analyseColdStart(coldLog());
  assert.equal(a.crankSeconds, 2);
  assert.equal(a.flare, 1400);
  assert.deepEqual(a.bands.map((b) => b.name), ['cold', 'warming', 'warm']);
  assert.ok(a.bands[0].idle.huntSd > 35);
  assert.ok(a.bands[2].idle.huntSd < 20);
  assert.ok(Math.abs(a.bands[0].cyl[2].mean - 4.5) < 1e-9);
});

test('cold-only cylinder fault is found and compared with hot test', () => {
  const a = analyseColdStart(coldLog());
  const hot = { cyl: { available: true, limit: 1.5, stats: [0.2, -0.3, 0.3, 0.1].map((m) => ({ mean: m })) } };
  const r = diagnoseCold(a, { unit: 'mg/str', hot });
  assert.equal(r.suspects[0].cylinder, 3);
  assert.match(r.headline, /cylinder 3 stands out/);
  assert.ok(r.findings.some((f) => /hunts while cold/.test(f.text)));
  assert.ok(r.findings.some((f) => /settled once warm/.test(f.text)));
  assert.ok(r.findings.some((f) => /Cylinder 3 is out of line cold but normal hot/.test(f.text)));
  assert.ok(r.findings.some((f) => /Started quickly/.test(f.text)));
});

test('hunting without a cylinder suspect, glow plug code, bad coolant sensor', () => {
  const a = analyseColdStart(coldLog({ cyl3Cold: 0.3, coolantStart: -5, iat: 10 }));
  const r = diagnoseCold(a, { dtcs: [{ code: 'P0670', type: 'Stored' }] });
  assert.match(r.headline, /hunts, but no single cylinder/);
  assert.ok(r.findings.some((f) => /coolant temp sensor reading too cold/i.test(f.text)));
  assert.ok(r.findings.some((f) => /glow plug system/.test(f.text)));
});

test('steady normal cold start', () => {
  const r = diagnoseCold(analyseColdStart(coldLog({ huntCold: false, cyl3Cold: 0.3 })));
  assert.equal(r.level, 'good');
  assert.match(r.headline, /looked normal/);
});
