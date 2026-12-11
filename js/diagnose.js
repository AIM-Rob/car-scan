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

  // --- idle quality while warm (hunting is a symptom, not just a test condition) ---
  const idle = evidence.idle;
  const huntingWarm = idle && idle.median < 1100 && (idle.huntSd > 35 || idle.swing > 200);
  if (huntingWarm) {
    findings.push({ level: 'critical', text: `Idle hunts while warm: ${idle.p5.toFixed(0)}–${idle.p95.toFixed(0)} rpm (±${idle.huntSd.toFixed(0)} rpm surging). With one cylinder's deviation out of line, that cylinder is the likely cause; if all are even, look at shared causes (air leak, EGR, rail pressure).` });
  }

  // --- conditions ---
  if (conditions && !conditions.ok) {
    for (const i of conditions.issues) {
      if (huntingWarm && /Idle not steady/.test(i)) continue; // reported above as a finding
      findings.push({ level: 'info', text: `Test conditions: ${i}` });
    }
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
  if (conditions && !conditions.ok && conditions.issues.some((i) => !/Idle not steady/.test(i) || !huntingWarm)) {
    steps.unshift('Repeat the test fully warm for reliable per-cylinder numbers. If the engine can\'t hold a steady idle, use the cold start test, which measures the hunting itself.');
  }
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

// ---------- cold start ----------

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))];

/**
 * Idle quality over a set of [t, rpm] samples (seconds, rpm) with no throttle.
 * swing = p95 − p5 (rpm). huntSd = SD of rpm around a ~4 s moving average (slow surging shows here).
 */
export function idleQuality(points) {
  const p = points.filter(([, r]) => Number.isFinite(r) && r > 300);
  if (p.length < 5) return null;
  const rpm = p.map(([, r]) => r).sort((a, b) => a - b);
  const resid = p.map(([t, r]) => {
    const win = p.filter(([u]) => Math.abs(u - t) <= 2).map(([, x]) => x);
    return r - mean(win);
  });
  // How often the residual swings through ±40 rpm (one "hunt" = up then down).
  let crossings = 0; let side = 0;
  for (const x of resid) {
    const s = x > 40 ? 1 : x < -40 ? -1 : 0;
    if (s && s !== side) { if (side) crossings++; side = s; }
  }
  const minutes = Math.max((p[p.length - 1][0] - p[0][0]) / 60, 1 / 60);
  return { median: pct(rpm, 0.5), p5: pct(rpm, 0.05), p95: pct(rpm, 0.95), swing: pct(rpm, 0.95) - pct(rpm, 0.05), huntSd: sd(resid), huntsPerMin: crossings / 2 / minutes, n: p.length };
}

/**
 * Analyse a cold-start log.
 * log = { startT (s, engine caught; null if already running), crankT (s, first rpm > 0),
 *         samples: [{ t, rpm, coolant?, iat?, dev?: [4], railSpec?, railAct? }] }
 */
export function analyseColdStart(log) {
  const s = log.samples;
  const firstTemp = s.find((x) => Number.isFinite(x.coolant));
  const firstIat = s.find((x) => Number.isFinite(x.iat));
  const out = {
    coolantStart: firstTemp?.coolant ?? null,
    iatStart: firstIat?.iat ?? null,
    coolantEnd: [...s].reverse().find((x) => Number.isFinite(x.coolant))?.coolant ?? null,
    crankSeconds: log.startT != null && log.crankT != null ? log.startT - log.crankT : null,
    flare: null,
    bands: [],
  };
  if (log.startT != null) {
    const first5 = s.filter((x) => x.t >= log.startT && x.t <= log.startT + 5 && Number.isFinite(x.rpm)).map((x) => x.rpm);
    if (first5.length) out.flare = Math.max(...first5);
  }
  // Idle quality per coolant band, skipping the first 10 s after start (flare) and anything over 1600 rpm (throttle).
  const from = (log.startT ?? s[0]?.t ?? 0) + 10;
  const bands = [['cold', -50, 40], ['warming', 40, 70], ['warm', 70, 200]];
  let lastCoolant = out.coolantStart;
  const tagged = s.map((x) => { if (Number.isFinite(x.coolant)) lastCoolant = x.coolant; return { ...x, band: bands.find(([, lo, hi]) => lastCoolant >= lo && lastCoolant < hi)?.[0] ?? 'cold' }; });
  for (const [name] of bands) {
    const rows = tagged.filter((x) => x.band === name && x.t >= from && x.rpm < 1600);
    if (rows.length < 5) continue;
    const dev = [0, 1, 2, 3].map((i) => rows.map((x) => x.dev?.[i]).filter(Number.isFinite));
    const rail = railStats(rows.filter((x) => Number.isFinite(x.railSpec) && Number.isFinite(x.railAct)).map((x) => ({ commanded: x.railSpec, actual: x.railAct })));
    out.bands.push({ name, idle: idleQuality(rows.map((x) => [x.t, x.rpm])), cyl: dev.some((d) => d.length) ? cylinderStats(dev) : null, rail, seconds: rows[rows.length - 1].t - rows[0].t });
  }
  return out;
}

/**
 * Findings for a cold-start analysis. `hot` is an optional earlier warm-test evidence object
 * (from diagnose()) for comparison. Returns the same shape as diagnose().
 */
export function diagnoseCold(a, { dtcs = [], limit = 1.5, unit = '', hot = null } = {}) {
  const findings = [];
  const steps = [];
  const score = [0, 0, 0, 0];
  const reasons = [[], [], [], []];
  const add = (c, pts, why) => { score[c - 1] += pts; reasons[c - 1].push(why); };

  // Was it actually a cold start? Is the coolant sensor plausible?
  if (a.coolantStart != null && a.iatStart != null) {
    const diff = a.coolantStart - a.iatStart;
    if (a.coolantStart > 45) findings.push({ level: 'info', text: `Engine wasn't cold at the start (coolant ${a.coolantStart.toFixed(0)} °C). For a true cold-start test, let the car sit 6+ hours.` });
    else if (diff < -8) {
      findings.push({ level: 'warning', text: `Coolant sensor read ${a.coolantStart.toFixed(0)} °C but intake air was ${a.iatStart.toFixed(0)} °C after sitting. A coolant temp sensor reading too cold makes the ECU hold a high idle and over-fuel. Check sensor G62.` });
      steps.push('Check the coolant temperature sensor (G62) and its connector. Compare its reading with intake air temp after the car has sat overnight.');
    } else if (diff > 12) findings.push({ level: 'info', text: `Coolant (${a.coolantStart.toFixed(0)} °C) was well above intake air (${a.iatStart.toFixed(0)} °C), so the engine probably hadn't fully cooled.` });
    else findings.push({ level: 'good', text: `Coolant (${a.coolantStart.toFixed(0)} °C) and intake air (${a.iatStart.toFixed(0)} °C) agree after sitting: the temperature sensor looks plausible.` });
  }
  if (a.crankSeconds != null) {
    if (a.crankSeconds > 2.5) {
      findings.push({ level: 'warning', text: `Long crank: ${a.crankSeconds.toFixed(1)} s before it caught. Common causes on a TDI: glow plugs, rail pressure slow to build (a leaking injector bleeds it off), or fuel draining back overnight.` });
      steps.push('Back-leak test the injectors and check the glow plugs (resistance, or watch for glow-plug codes).');
    } else findings.push({ level: 'good', text: `Started quickly (${a.crankSeconds.toFixed(1)} s cranking).` });
  }
  if (a.flare != null && a.flare > 1600) findings.push({ level: 'info', text: `Start-up flare to ${a.flare.toFixed(0)} rpm. Some flare is normal; a big or repeated flare can come from over-fuelling at start.` });

  const cold = a.bands.find((b) => b.name === 'cold') ?? a.bands[0];
  const warm = a.bands.find((b) => b.name === 'warm');
  if (cold?.idle) {
    const q = cold.idle;
    const hunting = q.huntSd > 35 || q.swing > 200;
    if (hunting) {
      findings.push({ level: 'critical', text: `Idle hunts while cold: swinging ${q.p5.toFixed(0)}–${q.p95.toFixed(0)} rpm (±${q.huntSd.toFixed(0)} rpm surging, about ${q.huntsPerMin.toFixed(0)} surges/min) with no throttle. This is the "unreliable revs" symptom, now measured.` });
    } else findings.push({ level: 'good', text: `Cold idle was steady (${q.p5.toFixed(0)}–${q.p95.toFixed(0)} rpm).` });
    if (q.median > 1150) {
      findings.push({ level: 'warning', text: `Cold idle sat high at ${q.median.toFixed(0)} rpm. The ECU raises idle when cold, but this is on the high side. Check the coolant temp reading and for air leaks.` });
    }
    if (warm?.idle && hunting) {
      const better = warm.idle.huntSd < q.huntSd / 2 && warm.idle.swing < 150;
      findings.push({ level: 'info', text: better ? 'The hunting settled once warm. A cold-only fault: injector sticking/leaking cold, a glow plug, or the EGR valve.' : 'The hunting continued after warming up: not just a cold-start issue.' });
    }
  }

  // Per-cylinder deviation while cold: look for the odd one out (absolute values run higher cold).
  for (const band of [cold, warm]) {
    if (!band?.cyl) continue;
    const means = band.cyl.map((c) => c?.mean ?? NaN);
    const v = means.filter(Number.isFinite);
    if (v.length < 3) continue;
    const med = [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)];
    means.forEach((m, i) => {
      if (!Number.isFinite(m)) return;
      const others = means.filter((x, j) => j !== i && Number.isFinite(x)).map((x) => Math.abs(x - med));
      const typical = others.length ? mean(others) : 0;
      const dev = m - med;
      if (Math.abs(dev) > limit && Math.abs(dev) > 3 * typical) add(i + 1, band === cold ? 3 : 2, `${band.name}: deviation ${m.toFixed(2)} ${unit} vs others' median ${med.toFixed(2)}`);
    });
  }
  if (cold?.rail && cold.rail.worstSag < -Math.max(50, 0.1 * cold.rail.peakCommanded)) {
    findings.push({ level: 'warning', text: `Rail pressure sagged ${Math.abs(cold.rail.worstSag).toFixed(0)} bar below specified while cold. Points to internal leakage (injector back-leak) or the pump.` });
  }

  // Cold vs hot comparison.
  if (hot?.cyl?.available) {
    hot.cyl.stats.forEach((s, i) => {
      const coldFlag = reasons[i].some((r) => r.startsWith('cold'));
      if (coldFlag && s && Math.abs(s.mean) <= (hot.cyl.limit ?? limit)) {
        reasons[i].push(`fine when hot (${s.mean.toFixed(2)} ${unit} in the warm test)`);
        findings.push({ level: 'warning', text: `Cylinder ${i + 1} is out of line cold but normal hot. Typical of an injector that sticks or dribbles when cold, or that cylinder's glow plug. Check glow plug ${i + 1} first (cheap), then the injector.` });
      }
    });
  }

  // Codes that matter for cold running.
  const kinds = new Map(dtcs.map((d) => [d.code, classifyDtc(d.code)]));
  for (const [code, k] of kinds) {
    if (k.kind === 'glowPlug') { add(k.cylinder, 2, `${code}: glow plug ${k.cylinder} fault`); findings.push({ level: 'warning', text: `${code}: glow plug ${k.cylinder} fault. A dead glow plug makes that cylinder misfire cold, which feels exactly like hunting cold revs.` }); }
    if (k.kind === 'glowPlugCommon') findings.push({ level: 'warning', text: `${code}: glow plug system fault. Check before blaming injectors for cold running.` });
    if (k.kind === 'contribution' || k.kind === 'injectorCircuit') add(k.cylinder, 3, `${code}`);
    if (k.kind === 'misfire') add(k.cylinder, 2, `${code}`);
  }

  const suspects = score.map((sc, i) => ({ cylinder: i + 1, score: sc, reasons: reasons[i] })).filter((x) => x.score >= 3).sort((x, y) => y.score - x.score);
  let level = findings.some((f) => f.level === 'critical') ? 'critical' : findings.some((f) => f.level === 'warning') ? 'warning' : 'good';
  let headline;
  if (suspects.length === 1 || (suspects.length > 1 && suspects[0].score >= suspects[1].score + 3)) {
    level = 'critical';
    headline = `Cold start: cylinder ${suspects[0].cylinder} stands out (${suspects[0].reasons.length} sign${suspects[0].reasons.length > 1 ? 's' : ''}).`;
    steps.push(`Check glow plug ${suspects[0].cylinder} (resistance about 1 Ω or less is typical, open circuit = dead), then back-leak test injector ${suspects[0].cylinder}.`);
  } else if (findings.some((f) => /hunts while cold/.test(f.text))) {
    headline = 'Cold idle hunts, but no single cylinder stands out yet.';
    steps.push('Run the hot test after a drive and compare. Per-cylinder deviation is most reliable warm.');
    steps.push('Common shared causes of cold hunting on a TDI: glow plugs (check all four), EGR valve sticking, an air leak after the MAF, or the coolant temp sensor.');
  } else {
    headline = level === 'good' ? 'Cold start looked normal in this test.' : 'Cold start: some warnings below.';
  }
  findings.sort((x, y) => LEVEL_RANK[y.level] - LEVEL_RANK[x.level]);
  return { level, headline, suspects, findings, nextSteps: [...new Set(steps)] };
}

// ---------- symptom markers ----------

/**
 * Describe what the engine was doing around each symptom marker.
 * samples: [{ t, rpm?, coolant?, railSpec?, railAct?, dev?: [4] }]; markers: [{ t, label? }].
 * Looks from `before` s before the tap (the owner taps after noticing) to `after` s after it,
 * and compares with everything outside the marker windows.
 */
export function summariseMarkers(samples, markers, { before = 5, after = 2 } = {}) {
  if (!markers?.length) return [];
  const inWin = (t, m) => t >= m.t - before && t <= m.t + after;
  const base = samples.filter((x) => !markers.some((m) => inWin(x.t, m)));
  const med = (a) => { const v = a.filter(Number.isFinite).sort((p, q) => p - q); return v.length ? v[Math.floor(v.length / 2)] : null; };
  const baseRpm = med(base.map((x) => x.rpm).filter((r) => r > 300));
  const baseDev = [0, 1, 2, 3].map((i) => med(base.map((x) => x.dev?.[i])));
  return markers.map((m, n) => {
    const w = samples.filter((x) => inWin(x.t, m));
    const rpm = w.map((x) => x.rpm).filter(Number.isFinite);
    let coolant = null;
    for (const x of samples) { if (x.t > m.t) break; if (Number.isFinite(x.coolant)) coolant = x.coolant; }
    const gaps = w.filter((x) => Number.isFinite(x.railSpec) && Number.isFinite(x.railAct)).map((x) => x.railAct - x.railSpec);
    const dev = [0, 1, 2, 3].map((i) => { const v = w.map((x) => x.dev?.[i]).filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; });
    const out = {
      n: n + 1, t: m.t, label: m.label ?? '', coolant,
      rpmMax: rpm.length ? Math.max(...rpm) : null, rpmMin: rpm.length ? Math.min(...rpm) : null, rpmTypical: baseRpm,
      railWorstGap: gaps.length ? Math.min(...gaps) : null, dev, samples: w.length,
    };
    const parts = [`Marker ${out.n} at ${m.t.toFixed(0)} s${coolant != null ? ` (${coolant.toFixed(0)} °C)` : ''}`];
    if (out.rpmMax != null) {
      const rise = baseRpm != null ? out.rpmMax - baseRpm : null;
      parts.push(`revs ${out.rpmMin.toFixed(0)}–${out.rpmMax.toFixed(0)} rpm${rise != null ? ` (typical ${baseRpm.toFixed(0)}, ${rise >= 0 ? '+' : ''}${rise.toFixed(0)})` : ''}`);
    }
    if (out.railWorstGap != null) parts.push(`rail pressure ${out.railWorstGap >= 0 ? '+' : ''}${out.railWorstGap.toFixed(0)} bar vs specified`);
    if (dev.some((d) => d != null)) {
      // Which cylinder moved most compared with its own typical value?
      const shift = dev.map((d, i) => (d != null && baseDev[i] != null ? d - baseDev[i] : d != null ? d : null));
      const idx = shift.reduce((best, v, i) => (v != null && (best < 0 || Math.abs(v) > Math.abs(shift[best])) ? i : best), -1);
      parts.push(`deviation ${dev.map((d, i) => `c${i + 1} ${d != null ? d.toFixed(2) : '–'}`).join(' ')}`);
      if (idx >= 0 && Math.abs(shift[idx]) >= 0.5) parts.push(`cylinder ${idx + 1} moved most (${shift[idx] >= 0 ? '+' : ''}${shift[idx].toFixed(2)} vs its typical)`);
      out.cylinderMovedMost = idx >= 0 && Math.abs(shift[idx]) >= 0.5 ? idx + 1 : null;
    }
    out.text = parts.join(' · ');
    return out;
  });
}
