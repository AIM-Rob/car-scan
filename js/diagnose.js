// Injector diagnosis engine: combines fault codes, per-cylinder deviation samples, rail pressure
// and back-leak results into ranked findings. Pure functions only. Unit tested in tests/.

/** Classify a DTC. Returns { kind, cylinder? } where kind is one of the keys of DTC_KINDS. */
export function classifyDtc(code) {
  // DTC numbers run in decimal order (…P0269, P0270…), so compare the digits as a decimal number.
  if (!/^P[02]\d{3}$/.test(code)) return { kind: 'other' };
  const n = Number(code.slice(1));
  const cylOf = (base) => n - base + 1;
  if (n >= 201 && n <= 204) return { kind: 'injectorCircuit', cylinder: cylOf(201) };
  if (n >= 261 && n <= 272) {
    const idx = n - 261; // groups of 3 per cylinder: low, high, contribution/balance
    return { kind: idx % 3 === 2 ? 'contribution' : 'injectorCircuit', cylinder: Math.floor(idx / 3) + 1 };
  }
  if (n === 300) return { kind: 'misfireRandom' };
  if (n >= 301 && n <= 304) return { kind: 'misfire', cylinder: cylOf(301) };
  if ((n >= 87 && n <= 93) || (n >= 190 && n <= 194)) return { kind: 'railPressure' };
  if (n >= 2146 && n <= 2157) return { kind: 'injectorSupply' };
  if (n >= 671 && n <= 674) return { kind: 'glowPlug', cylinder: cylOf(671) };
  if ([670, 380, 381, 683].includes(n)) return { kind: 'glowPlugCommon' };
  if (n >= 170 && n <= 175) return { kind: 'mixture' };
  if (n >= 351 && n <= 354) return { kind: 'ignitionCoil', cylinder: cylOf(351) };
  return { kind: 'other' };
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };

/** samples: array of arrays (one array of values per cylinder). Returns per-cylinder stats. */
export function cylinderStats(samples) {
  return samples.map((vals) => {
    const v = vals.filter(Number.isFinite);
    if (!v.length) return null;
    return { mean: mean(v), min: Math.min(...v), max: Math.max(...v), sd: sd(v), n: v.length };
  });
}

/** pairs: [{commanded, actual}] in bar. Returns rail pressure stats or null. */
export function railStats(pairs) {
  const p = pairs.filter((x) => Number.isFinite(x.commanded) && Number.isFinite(x.actual) && x.commanded > 0);
  if (p.length < 3) return null;
  const gaps = p.map((x) => x.actual - x.commanded); // negative = actual below specified
  const rel = p.map((x) => (x.actual - x.commanded) / x.commanded);
  return {
    n: p.length,
    meanGap: mean(gaps),
    worstSag: Math.min(...gaps),
    worstSagRel: Math.min(...rel),
    meanRel: mean(rel),
    peakCommanded: Math.max(...p.map((x) => x.commanded)),
  };
}

/** Are the conditions right for reading idle corrections? */
export function checkConditions({ coolant, rpm = [] }) {
  const issues = [];
  if (coolant == null) issues.push('Coolant temperature unknown.');
  else if (coolant < 80) issues.push(`Engine not fully warm (${coolant.toFixed(0)} °C; want 80 °C+). Idle corrections are only meaningful warm.`);
  const r = rpm.filter(Number.isFinite).sort((a, b) => a - b);
  if (r.length >= 3) {
    // Median and the spread of the middle 80% so one throttle blip doesn't fail the check.
    const med = r[Math.floor(r.length / 2)];
    const trim = Math.floor(r.length * 0.1);
    const core = r.slice(trim, r.length - trim);
    if (med > 1100) issues.push(`Engine not at idle (${med.toFixed(0)} rpm).`);
    else if (sd(core) > 80) issues.push(`Idle not steady (±${sd(core).toFixed(0)} rpm). Switch off A/C, lights and fans, and don't touch the throttle.`);
  }
  return { ok: issues.length === 0, issues };
}

const LEVEL_RANK = { critical: 3, warning: 2, info: 1, good: 0 };

/**
 * Main entry. evidence = {
 *   engine: 'tdi'|'tsi',
 *   dtcs: [{ code, type: 'Stored'|'Pending'|'Permanent' }],
 *   conditions: { ok, issues },
 *   cyl: { stats: [ {mean,min,max,sd}|null x4 ], unit, limit } | null,
 *   rail: railStats() | null, railScaleSuspect: bool,
 *   backleak: { values: [ml x4], flagged: [cyl...] , date } | null,
 * }
 * Returns { level, headline, suspects: [{cylinder, score, reasons}], findings: [{level, text}], nextSteps: [text] }
 */
export function diagnose(evidence) {
  const { engine = 'tdi', dtcs = [], conditions, cyl, rail, railScaleSuspect, backleak } = evidence;
  const findings = [];
  const steps = [];
  const score = [0, 0, 0, 0];
  const reasons = [[], [], [], []];
  const add = (c, pts, why) => { if (c >= 1 && c <= 4) { score[c - 1] += pts; reasons[c - 1].push(why); } };

  // --- fault codes (each code counted once, keeping its most definite type) ---
  const TYPE_RANK = { Stored: 3, Permanent: 2, Pending: 1 };
  const byCode = new Map();
  for (const d of dtcs) {
    const cur = byCode.get(d.code);
    if (!cur || (TYPE_RANK[d.type] ?? 0) > (TYPE_RANK[cur.type] ?? 0)) byCode.set(d.code, d);
  }
  const classified = [...byCode.values()].map((d) => ({ ...d, ...classifyDtc(d.code) }));
  const kinds = new Set(classified.map((d) => d.kind));
  for (const d of classified) {
    const tag = `${d.code}${d.type && d.type !== 'Stored' ? ` (${d.type.toLowerCase()})` : ''}`;
    if (d.kind === 'injectorCircuit') add(d.cylinder, 3, `${tag}: injector circuit fault`);
    if (d.kind === 'contribution') add(d.cylinder, 3, `${tag}: cylinder contribution/balance`);
    if (d.kind === 'misfire') add(d.cylinder, 2, `${tag}: misfire detected`);
    if (d.kind === 'glowPlug') reasons[d.cylinder - 1].push(`${tag}: glow plug fault on this cylinder (can mimic an injector problem on cold starts)`);
  }
  if (kinds.has('injectorCircuit')) {
    findings.push({ level: 'critical', text: 'Injector circuit code(s) stored. The ECU sees an electrical fault (open/short), not a fuelling problem. Check that injector\'s connector, pins and wiring, and measure its resistance, before buying an injector.' });
    steps.push('Unplug the flagged injector connector, inspect for corrosion or bent pins, check the loom for chafing. Re-test after reconnecting.');
  }
  if (kinds.has('injectorSupply')) {
    findings.push({ level: 'critical', text: 'Injector supply/bank circuit code (P2146–P2157): a shared power feed to several injectors. Usually wiring or the ECU output, not a single injector.' });
  }
  if (kinds.has('railPressure')) {
    findings.push({ level: 'warning', text: 'Rail pressure code stored. Low rail pressure can come from leaking injectors (too much back-leak), the high-pressure pump, the regulator, a blocked filter or the rail pressure sensor.' });
    steps.push('Do a back-leak test (Per-cylinder tab) to see whether one injector is dumping fuel back to the tank.');
  }
  if (kinds.has('misfireRandom')) findings.push({ level: 'warning', text: 'Random/multiple misfire (P0300): points more to a shared cause (fuel supply, air, timing) than one injector.' });
  if (kinds.has('glowPlug') || kinds.has('glowPlugCommon')) findings.push({ level: 'info', text: 'Glow plug code(s) present. A dead glow plug causes rough, smoky cold starts that feel like an injector fault but clear when warm.' });
  if (kinds.has('mixture') && engine === 'tsi') findings.push({ level: 'warning', text: 'Mixture code (lean/rich) stored: check fuel trims in Live data.' });

  // --- per-cylinder deviation ---
  if (cyl?.stats?.some(Boolean)) {
    const means = cyl.stats.map((s) => s?.mean ?? NaN);
    const valid = means.filter(Number.isFinite);
    const limit = cyl.limit ?? 1.5;
    const sorted = [...valid].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    means.forEach((m, i) => {
      if (!Number.isFinite(m)) return;
      const dev = m - median;
      const others = means.filter((x, j) => j !== i && Number.isFinite(x)).map((x) => Math.abs(x - median));
      const typical = others.length ? mean(others) : 0;
      if (Math.abs(m) > limit) add(i + 1, 3, `deviation ${m.toFixed(2)} ${cyl.unit} is beyond ±${limit}`);
      else if (Math.abs(dev) > limit / 2 && Math.abs(dev) > 3 * typical) {
        add(i + 1, 1, `deviation ${m.toFixed(2)} ${cyl.unit} stands out from the others (median ${median.toFixed(2)})`);
      }
      const s = cyl.stats[i];
      if (s && s.sd > limit / 2) add(i + 1, 1, `deviation unstable (±${s.sd.toFixed(2)} ${cyl.unit} while sampling)`);
    });
    const allHigh = valid.length >= 3 && valid.every((m) => m > limit * 0.66);
    const allLow = valid.length >= 3 && valid.every((m) => m < -limit * 0.66);
    if (allHigh || allLow) {
      findings.push({ level: 'warning', text: `All cylinders are corrected the same way (${allHigh ? 'adding' : 'removing'} fuel). That points to a shared cause (fuel quality, rail pressure sensor, air mass/boost, a wrong injector coding) rather than one bad injector.` });
    }
    if (!valid.length) findings.push({ level: 'info', text: 'Per-cylinder deviation values were not available from this ECU. Use the DID scanner on the Per-cylinder tab to find them.' });
  } else {
    findings.push({ level: 'info', text: 'No per-cylinder deviation data in this test. The ECU did not answer the profile DIDs, or the step was skipped.' });
    steps.push('Cross-check the per-cylinder values in the OBDeleven/VCDS app (Engine → live data → "injection quantity deviation"), or run the DID scanner here.');
  }

  // --- rail pressure ---
  if (rail) {
    const sag = rail.worstSag;
    const big = sag < -Math.max(50, 0.1 * rail.peakCommanded);
    if (railScaleSuspect) {
      findings.push({ level: 'info', text: 'Specified rail pressure scaling looked wrong for this ECU, so the specified-vs-actual comparison was not judged. Compare the chart shapes by eye.' });
    } else if (big) {
      findings.push({ level: 'warning', text: `Actual rail pressure fell ${Math.abs(sag).toFixed(0)} bar below specified (${(rail.worstSagRel * 100).toFixed(0)}%). The pump can't keep up: suspect injector leak-off, the pump or its regulator.` });
      steps.push('Back-leak test the injectors. If all four return little, look at the fuel filter, low-pressure supply and high-pressure pump.');
    } else {
      findings.push({ level: 'good', text: `Rail pressure tracked the specified value (worst gap ${sag.toFixed(0)} bar).` });
    }
  }

  // --- back-leak ---
  if (backleak?.values?.length === 4) {
    for (const c of backleak.flagged ?? []) add(c, 3, `back-leak ${backleak.values[c - 1]} ml vs others ${backleak.values.filter((_, j) => j !== c - 1).join('/')} ml`);
    if (!backleak.flagged?.length) findings.push({ level: 'good', text: 'Back-leak test: returns were even.' });
  }

  // --- conditions ---
  if (conditions && !conditions.ok) {
    for (const i of conditions.issues) findings.push({ level: 'info', text: `Test conditions: ${i}` });
  }

  // --- verdict ---
  const suspects = score
    .map((s, i) => ({ cylinder: i + 1, score: s, reasons: reasons[i] }))
    .filter((x) => x.score >= 3)
    .sort((a, b) => b.score - a.score);
  let level = 'good';
  let headline = 'No evidence of an injector fault in this test.';
  if (suspects.length === 1 || (suspects.length > 1 && suspects[0].score >= suspects[1].score + 3)) {
    const s = suspects[0];
    const sources = new Set(s.reasons.map((r) => (/^P\d/.test(r) ? 'codes' : /back-leak/.test(r) ? 'backleak' : 'deviation')));
    const confidence = sources.size >= 3 ? 'strong' : sources.size === 2 ? 'likely' : 'possible';
    level = sources.size >= 2 ? 'critical' : 'warning';
    headline = `Injector ${s.cylinder} is the ${confidence} suspect (${sources.size} independent sign${sources.size > 1 ? 's' : ''}).`;
    if (sources.size < 2) steps.unshift(`Confirm cylinder ${s.cylinder} with a second test (back-leak test, or repeat this check warm) before replacing anything.`);
    steps.push(`If confirmed: have injector ${s.cylinder} tested/replaced. A new injector's IMA/quantity-adjustment code must then be coded into the ECU (VCDS/OBDeleven). This app doesn't write to the ECU.`);
  } else if (suspects.length > 1) {
    level = 'warning';
    headline = `Several cylinders show problems (${suspects.map((s) => s.cylinder).join(', ')}). Look for a shared cause before blaming individual injectors.`;
  } else if (findings.some((f) => f.level === 'critical' || f.level === 'warning')) {
    level = 'warning';
    headline = 'No single injector stands out, but there are fuel-system warnings below.';
  }
  if (level === 'good') {
    steps.push('If the symptom is intermittent (cold start, under load), log a drive on Live data and review it with Open CSV. Repeat this check when the symptom is present.');
  }
  if (conditions && !conditions.ok) steps.unshift('Repeat the test fully warm at a steady idle for reliable per-cylinder numbers.');
  findings.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level]);
  return { level, headline, suspects, findings, nextSteps: [...new Set(steps)] };
}

/** After clearing codes and re-reading: which came back straight away (still active)? */
export function compareAfterClear(before, after) {
  const was = new Set(before.map((d) => d.code));
  const now = new Set(after.map((d) => d.code));
  return {
    returned: [...was].filter((c) => now.has(c)),
    cleared: [...was].filter((c) => !now.has(c)),
    new: [...now].filter((c) => !was.has(c)),
  };
}
