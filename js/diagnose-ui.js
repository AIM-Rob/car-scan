// "Diagnose" tab: a guided injector check that gathers evidence step by step and produces a report.
import { hex, parseResponse, decodePid } from './obd.js';
import { parseReadDid, decodeDid, normaliseDid } from './uds.js';
import { RailReader } from './rail.js';
import { cylinderStats, railStats, checkConditions, diagnose, idleQuality, analyseColdStart, diagnoseCold, summariseMarkers } from './diagnose.js';
import { LineChart } from './chart.js';
import { assessBackLeak } from './backleak.js';
import { toEvidence } from './vwdtc.js';

const REPORTS = 'carscan.reports';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function initDiagnose(ctx) {
  const $ = (id) => document.getElementById(id);
  let running = false;
  let cancelled = false;
  let skipWarmup = false;
  let lastReport = null;

  // ---- step list ----
  const HOT_STEPS = [
    ['codes', 'Fault codes & freeze frame'],
    ['conditions', 'Engine warm, steady idle'],
    ['cyl', 'Per-cylinder injection deviation'],
    ['rail', 'Rail pressure: specified vs actual'],
    ['backleak', 'Back-leak test result'],
  ];
  const COLD_STEPS = [
    ['codes', 'Fault codes & freeze frame'],
    ['cold', 'Engine cold, sensors plausible'],
    ['start', 'Start the engine'],
    ['log', 'Log cold running'],
    ['analysis', 'Analyse idle and cylinders'],
  ];
  let STEPS = HOT_STEPS;
  function renderSteps() {
    const ol = $('dx-steps');
    ol.innerHTML = '';
    for (const [id, label] of STEPS) {
      const li = document.createElement('li');
      li.id = `dx-step-${id}`;
      li.className = 'pending';
      li.innerHTML = '<span class="dx-icon" aria-hidden="true"></span><span class="dx-label"></span><span class="dx-detail muted"></span>';
      li.querySelector('.dx-label').textContent = label;
      ol.appendChild(li);
    }
  }
  function step(id, status, detail = '') {
    const li = $(`dx-step-${id}`);
    if (!li) return;
    li.className = status;
    li.querySelector('.dx-detail').textContent = detail;
  }
  const check = () => { if (cancelled || !ctx.connected()) throw new Error(cancelled ? 'Check cancelled.' : 'Adapter disconnected.'); };

  async function readPid(pid) {
    const r = parseResponse(await ctx.obd(`01${hex(pid)}`));
    return decodePid(pid, r.messages)?.value ?? null;
  }

  // ---- which DIDs to sample for per-cylinder deviation ----
  async function cylinderEntries() {
    // Prefer the user's own profile if it has 4 cylinder entries in a "deviation" group.
    try {
      const own = JSON.parse(localStorage.getItem('carscan.udsProfile')) ?? [];
      const dev = own.filter((e) => e.cyl >= 1 && e.cyl <= 4 && /deviation/i.test(`${e.group} ${e.name}`) && !/alt/i.test(`${e.group}`));
      if (new Set(dev.map((e) => e.cyl)).size === 4) return { entries: dev, source: 'your measuring-values profile' };
    } catch {}
    const p = await (await fetch('profiles/golf-mk7-tdi.json')).json();
    const entries = p.entries.filter((e) => e.group === 'Injection quantity deviation');
    return { entries, source: 'Golf Mk7 TDI profile (OBDb)' };
  }

  async function sampleCylinders(seconds, rpmOut, rpmPts = []) {
    const { entries, source } = await cylinderEntries();
    const limit = entries.find((e) => e.limit != null)?.limit ?? 1.5;
    const unit = entries[0]?.unit ?? '';
    const samples = [[], [], [], []];
    const t0 = performance.now();
    let rounds = 0;
    while ((performance.now() - t0) / 1000 < seconds) {
      check();
      let answered = 0;
      for (const e of entries) {
        const did = normaliseDid(e.did);
        try {
          const r = parseReadDid(parseResponse(await ctx.elm().send(`22${did}`, 1500, '7E0')).messages, did, '7E8');
          if (r?.ok) { samples[e.cyl - 1].push(decodeDid(r.data, e).values[0]); answered++; }
        } catch {}
      }
      if (rounds === 0 && !answered) return { available: false, source };
      const rpm = await readPid(0x0c).catch(() => null);
      if (rpm != null) { rpmOut.push(rpm); rpmPts.push([(performance.now() - t0) / 1000, rpm]); }
      rounds++;
      const left = Math.max(0, seconds - (performance.now() - t0) / 1000);
      step('cyl', 'running', `Sampling (${rounds} rounds, ${left.toFixed(0)} s left). Keep the engine idling.`);
    }
    return { available: true, source, stats: cylinderStats(samples), unit, limit, rounds };
  }

  async function sampleRail(seconds, revTest) {
    const reader = new RailReader();
    const pairs = [];
    let warning = null;
    const t0 = performance.now();
    while ((performance.now() - t0) / 1000 < seconds) {
      check();
      const r = await reader.read(ctx.elm(), ctx.supported());
      if (r.warning) warning = r.warning;
      if (r.commanded != null && r.actual != null) pairs.push({ commanded: r.commanded, actual: r.actual });
      step('rail', 'running', `Idle: ${pairs.length} samples${r.actual != null ? `, ${r.actual.toFixed(0)} bar` : ''}`);
      if (r.commanded == null && pairs.length === 0 && (performance.now() - t0) > 3000) break; // no specified value available
    }
    if (revTest && pairs.length) {
      step('rail', 'action', 'Now hold about 2500 rpm (parked, neutral, handbrake on) until the countdown ends…');
      const tr = performance.now();
      let revved = 0;
      while ((performance.now() - tr) / 1000 < 25 && revved < 10) {
        check();
        const rpm = await readPid(0x0c).catch(() => null);
        const r = await reader.read(ctx.elm(), ctx.supported());
        if (r.commanded != null && r.actual != null) pairs.push({ commanded: r.commanded, actual: r.actual });
        if (rpm > 1800) revved++;
        step('rail', 'action', `Hold ~2500 rpm: ${rpm?.toFixed(0) ?? '?'} rpm · ${Math.max(0, 10 - revved)} samples to go`);
      }
      if (revved < 10) step('rail', 'running', 'Rev test not completed; using idle data only.');
    }
    return { stats: railStats(pairs), warning, n: pairs.length, source: pairs.length ? 'specified vs actual' : 'not available' };
  }

  function latestBackleak() {
    try {
      const h = JSON.parse(localStorage.getItem('carscan.backleak')) ?? [];
      const last = h[0];
      if (!last || Date.now() - last.date > 30 * 864e5) return null;
      return { values: last.values, flagged: assessBackLeak(last.values).flagged, date: last.date };
    } catch { return null; }
  }

  // ---- the run ----
  async function run() {
    if (running) { cancelled = true; return; }
    if (ctx.engine() !== 'tdi') {
      ctx.setStatus('The guided check is built for the TDI. For a petrol engine use the Misfires tab and fuel trims.', 'err');
      return;
    }
    if (mode() === 'cold') return runCold();
    return runHot();
  }

  const mode = () => document.querySelector('input[name="dx-mode"]:checked')?.value ?? 'hot';

  function latestReport(m, maxDays = 14) {
    try {
      const h = JSON.parse(localStorage.getItem(REPORTS)) ?? [];
      return h.find((r) => (r.mode ?? 'hot') === m && Date.now() - r.when < maxDays * 864e5) ?? null;
    } catch { return null; }
  }

  async function readCylOnce(entries) {
    const vals = [NaN, NaN, NaN, NaN];
    let answered = 0;
    for (const e of entries) {
      const did = normaliseDid(e.did);
      try {
        const r = parseReadDid(parseResponse(await ctx.elm().send(`22${did}`, 1500, '7E0')).messages, did, '7E8');
        if (r?.ok) { vals[e.cyl - 1] = decodeDid(r.data, e).values[0]; answered++; }
      } catch {}
    }
    return answered ? vals : null;
  }

  function begin(steps) {
    running = true; cancelled = false; skipWarmup = false;
    STEPS = steps;
    $('dx-run').textContent = 'Cancel';
    $('dx-report').hidden = true;
    renderSteps();
    ctx.refresh();
  }

  function end() {
    running = false;
    $('dx-run').textContent = 'Run check';
    $('dx-skip').hidden = true;
    $('dx-stop').hidden = true;
    ctx.refresh();
  }

  async function readCodes(ev) {
    step('codes', 'running', 'Reading…');
    ev.dtcList = (await ctx.fetchDtcs()).filter((d) => !d.error);
    ev.dtcs = ev.dtcList.map(({ code, type }) => ({ code, type }));
    // VW fault memory of the engine ECU: manufacturer codes + active/intermittent status.
    try {
      const vw = await ctx.fetchVwEngineDtcs?.();
      if (vw?.ok) {
        ev.vwDtcs = vw.dtcs;
        for (const d of vw.dtcs) ev.dtcList.push({ ecu: '7E8', type: `${d.state} (VW)`, code: d.full, desc: d.desc, vw: true });
        ev.dtcs.push(...toEvidence(vw.dtcs));
      }
    } catch { /* ECU or adapter doesn't support it: OBD codes still count */ }
    ev.freeze = ev.dtcList.some((d) => d.type === 'Stored') ? await ctx.fetchFreezeFrame().catch(() => null) : null;
    const shown = [...new Set(ev.dtcs.map((d) => d.code))];
    step('codes', shown.length ? 'warn' : 'done', shown.length ? `${shown.join(', ')}${ev.vwDtcs ? ' (incl. VW fault memory)' : ''}` : 'No codes');
  }

  // ---- cold start test ----
  let stopLogging = false;
  let markTarget = null; // { log, now } while the cold test is logging
  function markSymptom() {
    if (!markTarget) return;
    const t = markTarget.now();
    const label = `Symptom ${markTarget.log.markers.length + 1}`;
    markTarget.log.markers.push({ t, label });
    LineChart.markAll(t, label);
    $('dx-mark').textContent = `Mark symptom now (${markTarget.log.markers.length})`;
  }

  async function runCold() {
    begin(COLD_STEPS);
    const ev = { mode: 'cold', engine: 'tdi', when: Date.now() };
    const duration = $('dx-cold-duration').value; // seconds or 'warm'
    const maxSeconds = duration === 'warm' ? 20 * 60 : Number(duration);
    stopLogging = false;
    try {
      await readCodes(ev);

      // Cold check
      check();
      const coolant = await readPid(0x05).catch(() => null);
      const iat = await readPid(0x0f).catch(() => null);
      const coldOk = coolant != null && coolant <= 45;
      step('cold', coldOk ? 'done' : 'warn', `Coolant ${coolant?.toFixed(0) ?? '?'} °C, intake air ${iat?.toFixed(0) ?? '?'} °C${coldOk ? '' : '. Not a true cold start (best after sitting 6+ hours), continuing anyway.'}`);

      // Start
      const log = { samples: [], crankT: null, startT: null, markers: [] };
      const t0 = performance.now();
      const now = () => (performance.now() - t0) / 1000;
      log.samples.push({ t: 0, rpm: await readPid(0x0c).catch(() => null), coolant, iat });
      if (log.samples[0].rpm > 300) {
        step('start', 'warn', 'Engine was already running, so the start itself was not captured.');
      } else {
        step('start', 'action', 'Start the engine now. Keep your foot OFF the accelerator.');
        const waitEnd = performance.now() + 90e3;
        while (performance.now() < waitEnd) {
          check();
          const rpm = await readPid(0x0c).catch(() => null);
          const t = now();
          log.samples.push({ t, rpm });
          if (rpm > 0 && log.crankT == null) log.crankT = t;
          if (rpm > 600) { log.startT = t; break; }
        }
        if (log.startT == null) throw new Error('The engine did not start within 90 s.');
        step('start', 'done', `Caught after ${log.crankT != null ? (log.startT - log.crankT).toFixed(1) : '?'} s of cranking`);
      }

      // Log
      const { entries, source } = await cylinderEntries();
      const limit = entries.find((e) => e.limit != null)?.limit ?? 1.5;
      const unit = entries[0]?.unit ?? '';
      let cylAvailable = null;
      const reader = new RailReader();
      const live = $('dx-live');
      live.hidden = false;
      live.innerHTML = '';
      const rpmChart = new LineChart(live, { title: 'Engine RPM', unit: 'rpm', windowSec: 120, min: 0, format: (v) => v.toFixed(0) });
      const devChart = new LineChart(live, { title: 'Injection deviation: highest vs lowest cylinder', unit, windowSec: 120, series: ['Highest', 'Lowest'], format: (v) => v.toFixed(2) });
      $('dx-stop').hidden = false;
      markTarget = { log, now };
      $('dx-mark').hidden = false;
      $('dx-mark').textContent = 'Mark symptom now';
      let i = 0;
      let lastCoolant = coolant;
      const logStart = now();
      while (!stopLogging && now() - logStart < maxSeconds) {
        check();
        const t = now();
        const smp = { t, rpm: await readPid(0x0c).catch(() => null) };
        if (i % 5 === 0) { smp.coolant = await readPid(0x05).catch(() => null); smp.iat = await readPid(0x0f).catch(() => null); if (smp.coolant != null) lastCoolant = smp.coolant; }
        if (cylAvailable !== false) {
          const v = await readCylOnce(entries);
          if (cylAvailable == null) cylAvailable = !!v;
          if (v) { smp.dev = v; const f = v.filter(Number.isFinite); if (f.length) { devChart.push(t, Math.max(...f), 0); devChart.push(t, Math.min(...f), 1); } }
        }
        if (i % 3 === 0) {
          const r = await reader.read(ctx.elm(), ctx.supported()).catch(() => null);
          if (r?.commanded != null) smp.railSpec = r.commanded;
          if (r?.actual != null) smp.railAct = r.actual;
        }
        log.samples.push(smp);
        if (smp.rpm != null) rpmChart.push(t, smp.rpm);
        LineChart.redrawAll();
        const left = duration === 'warm' ? `until 80 °C (now ${lastCoolant?.toFixed(0) ?? '?'} °C)` : `${Math.max(0, maxSeconds - (t - logStart)).toFixed(0)} s left`;
        step('log', 'action', `Logging: ${smp.rpm?.toFixed(0) ?? '?'} rpm, ${lastCoolant?.toFixed(0) ?? '?'} °C · ${left}. Hands and feet off.`);
        if (duration === 'warm' && lastCoolant >= 80) break;
        i++;
      }
      markTarget = null;
      $('dx-mark').hidden = true;
      step('log', 'done', `${log.markers.length ? `${log.markers.length} symptom marker(s) · ` : ''}${log.samples.length} samples over ${(now() - logStart).toFixed(0)} s, ${coolant?.toFixed(0)} → ${lastCoolant?.toFixed(0)} °C${cylAvailable === false ? ` (per-cylinder DIDs not answered by this ECU; from ${source})` : ''}`);

      // Analyse
      step('analysis', 'running', 'Analysing…');
      ev.log = log;
      ev.analysis = analyseColdStart(log);
      ev.cylUnit = unit;
      ev.cylLimit = limit;
      ev.cylSource = cylAvailable ? source : null;
      const hot = latestReport('hot');
      ev.result = diagnoseCold(ev.analysis, { dtcs: ev.dtcs, limit, unit, hot });
      ev.markers = summariseMarkers(log.samples, log.markers);
      if (ev.markers.length) {
        const cyl = ev.markers.map((m) => m.cylinderMovedMost).filter(Boolean);
        const top = [1, 2, 3, 4].map((c) => [c, cyl.filter((x) => x === c).length]).sort((a, b) => b[1] - a[1])[0];
        if (top[1] >= Math.max(1, Math.ceil(ev.markers.length / 2))) {
          ev.result.findings.unshift({ level: 'critical', text: `At ${top[1]} of your ${ev.markers.length} marked moment(s), cylinder ${top[0]}'s fuel correction moved more than any other. The ECU was fighting that cylinder when the revs went wrong.` });
        }
        const rises = ev.markers.filter((m) => m.rpmMax != null && m.rpmTypical != null && m.rpmMax - m.rpmTypical > 200).length;
        if (rises) ev.result.findings.push({ level: 'info', text: `At ${rises} marked moment(s) the revs were more than 200 rpm above the typical idle, so the logged data captured the symptom.` });
        else ev.result.findings.push({ level: 'info', text: 'At your marked moments the logged revs were close to typical. The symptom may be quicker than the sampling, or felt rather than seen in rpm.' });
      }
      if (hot) ev.comparedWith = hot.when;
      step('analysis', 'done', ev.result.headline);
      lastReport = ev;
      saveReport(ev);
      renderReport(ev);
    } catch (e) {
      ctx.setStatus(e.message, 'err');
      for (const [id] of STEPS) if (['running', 'action'].includes($(`dx-step-${id}`)?.className)) step(id, 'skipped', e.message);
    } finally {
      markTarget = null;
      $('dx-mark').hidden = true;
      end();
    }
  }

  async function runHot() {
    begin(HOT_STEPS);
    const ev = { mode: 'hot', engine: 'tdi', when: Date.now() };
    const seconds = Number($('dx-seconds').value) || 30;
    try {
      // 1. codes
      await readCodes(ev);

      // 2. conditions (wait for warm-up unless skipped)
      check();
      let coolant = await readPid(0x05).catch(() => null);
      const waitStart = performance.now();
      while (coolant != null && coolant < 80 && !skipWarmup && (performance.now() - waitStart) < 20 * 60e3) {
        check();
        step('conditions', 'action', `Waiting for warm-up: ${coolant.toFixed(0)} °C of 80 °C. Let it idle.`);
        $('dx-skip').hidden = false;
        await sleep(2000);
        coolant = await readPid(0x05).catch(() => coolant); // one slow reply shouldn't end a 20-minute wait
      }
      $('dx-skip').hidden = true;
      const rpm = [];
      for (let i = 0; i < 5; i++) { check(); const v = await readPid(0x0c).catch(() => null); if (v != null) rpm.push(v); await sleep(200); }

      // 3. per-cylinder
      step('cyl', 'running', 'Starting…');
      const rpmPts = [];
      ev.cyl = await sampleCylinders(seconds, rpm, rpmPts);
      ev.idle = idleQuality(rpmPts);
      ev.conditions = checkConditions({ coolant, rpm });
      step('conditions', ev.conditions.ok ? 'done' : 'warn', ev.conditions.ok ? `${coolant?.toFixed(0)} °C, steady idle` : ev.conditions.issues.join(' '));
      if (ev.cyl.available) {
        const means = ev.cyl.stats.map((s) => (s ? s.mean.toFixed(2) : '–')).join(' / ');
        step('cyl', 'done', `${means} ${ev.cyl.unit} (from ${ev.cyl.source})`);
      } else {
        step('cyl', 'warn', `This ECU didn't answer the ${ev.cyl.source} DIDs. Use the DID scanner on the Per-cylinder tab.`);
      }

      // 4. rail
      step('rail', 'running', 'Starting…');
      const rail = await sampleRail(Math.min(seconds, 20), $('dx-rev').checked);
      ev.rail = rail.stats;
      ev.railScaleSuspect = !!rail.warning;
      step('rail', rail.stats ? 'done' : 'skipped', rail.stats ? `worst gap ${rail.stats.worstSag.toFixed(0)} bar over ${rail.stats.n} samples` : 'Specified value not available on this ECU');

      // 5. back-leak
      ev.backleak = latestBackleak();
      step('backleak', ev.backleak ? 'done' : 'skipped', ev.backleak ? `from ${new Date(ev.backleak.date).toLocaleDateString()}: ${ev.backleak.values.join(' / ')} ml` : 'None saved in the last 30 days (optional, see Per-cylinder tab)');

      // verdict
      ev.result = diagnose(ev);
      const cold = latestReport('cold');
      if (cold && ev.cyl?.available) {
        for (const sus of cold.result.suspects) {
          const s = ev.cyl.stats[sus.cylinder - 1];
          if (s && Math.abs(s.mean) <= ev.cyl.limit) {
            ev.result.findings.unshift({ level: 'warning', text: `The cold start test (${new Date(cold.when).toLocaleDateString()}) flagged cylinder ${sus.cylinder}, but it's normal hot (${s.mean.toFixed(2)} ${ev.cyl.unit}). A cold-only fault: check glow plug ${sus.cylinder}, then injector ${sus.cylinder} (sticking/dribbling cold).` });
          } else if (s) {
            ev.result.findings.unshift({ level: 'critical', text: `Cylinder ${sus.cylinder} was also flagged in the cold start test (${new Date(cold.when).toLocaleDateString()}): bad both cold and hot.` });
          }
        }
        ev.comparedWith = cold.when;
      }
      lastReport = ev;
      saveReport(ev);
      renderReport(ev);
    } catch (e) {
      ctx.setStatus(e.message, 'err');
      for (const [id] of STEPS) if ($(`dx-step-${id}`)?.className === 'running' || $(`dx-step-${id}`)?.className === 'action') step(id, 'skipped', e.message);
    } finally {
      end();
    }
  }

  // ---- report ----
  function el(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }

  function renderReport(ev) {
    if (ev.mode === 'cold') return renderColdReport(ev);
    const r = ev.result;
    const box = $('dx-report');
    box.hidden = false;
    box.innerHTML = '';
    const head = el('div', null, `dx-verdict ${r.level}`);
    head.append(el('div', 'Verdict', 'dx-kicker'), el('div', r.headline, 'dx-headline'));
    head.append(el('div', `Car Scan injector check · ${new Date(ev.when).toLocaleString()} · 1.6 TDI`, 'muted'));
    box.append(head);

    if (ev.cyl?.available) {
      box.append(el('h3', `Per-cylinder injection deviation (${ev.cyl.unit})`));
      const t = el('table', null, 'data dx-cyl');
      t.innerHTML = '<thead><tr><th>Cylinder</th><th class="num">Average</th><th class="num">Min</th><th class="num">Max</th><th>Evidence</th></tr></thead>';
      const tb = el('tbody');
      ev.cyl.stats.forEach((s, i) => {
        const sus = r.suspects.find((x) => x.cylinder === i + 1);
        const tr = el('tr', null, sus ? 'suspect' : '');
        [`${i + 1}`, s ? s.mean.toFixed(2) : '–', s ? s.min.toFixed(2) : '–', s ? s.max.toFixed(2) : '–',
          sus ? sus.reasons.join('; ') : ''].forEach((c, j) => tr.append(el('td', c, j && j < 4 ? 'num' : '')));
        tb.append(tr);
      });
      t.append(tb);
      box.append(t, el('p', `Limit used: ±${ev.cyl.limit} ${ev.cyl.unit} (community guidance, not a VW spec). Source: ${ev.cyl.source}.`, 'muted'));
    } else if (r.suspects.length) {
      box.append(el('h3', 'Suspect cylinders'));
      const ul = el('ul');
      for (const s of r.suspects) ul.append(el('li', `Cylinder ${s.cylinder}: ${s.reasons.join('; ')}`));
      box.append(ul);
    }

    box.append(el('h3', 'Findings'));
    const ul = el('ul', null, 'notes');
    for (const f of r.findings) ul.append(el('li', f.text, f.level === 'info' ? '' : f.level));
    box.append(ul);

    if (r.nextSteps.length) {
      box.append(el('h3', 'What to do next'));
      const ol = el('ol', null, 'dx-next');
      for (const s of r.nextSteps) ol.append(el('li', s));
      box.append(ol);
    }

    box.append(el('h3', 'Fault codes at the time of the test'));
    if (ev.dtcList.length) {
      const t = el('table', null, 'data');
      t.innerHTML = '<thead><tr><th>Code</th><th>Type</th><th>Meaning</th></tr></thead>';
      const tb = el('tbody');
      for (const d of ev.dtcList) { const tr = el('tr'); [d.code, d.type, d.desc || '–'].forEach((c) => tr.append(el('td', c))); tb.append(tr); }
      t.append(tb);
      box.append(t);
    } else box.append(el('p', 'None.'));
    if (ev.freeze?.dtc) {
      box.append(el('p', `Freeze frame (${ev.freeze.dtc}): ${ev.freeze.items.map((i) => `${i.name} ${i.value}`).join(' · ')}`, 'muted'));
    }
    if (ev.rail) box.append(el('p', `Rail pressure: worst gap ${ev.rail.worstSag.toFixed(0)} bar, average gap ${ev.rail.meanGap.toFixed(0)} bar, peak specified ${ev.rail.peakCommanded.toFixed(0)} bar (${ev.rail.n} samples).`, 'muted'));

    appendActions(box, ev);
    renderHistory();
  }

  function renderColdReport(ev) {
    const r = ev.result;
    const a = ev.analysis;
    const box = $('dx-report');
    box.hidden = false;
    box.innerHTML = '';
    const head = el('div', null, `dx-verdict ${r.level}`);
    head.append(el('div', 'Cold start verdict', 'dx-kicker'), el('div', r.headline, 'dx-headline'));
    head.append(el('div', `Car Scan cold start test · ${new Date(ev.when).toLocaleString()} · 1.6 TDI${ev.comparedWith ? ` · compared with hot test of ${new Date(ev.comparedWith).toLocaleDateString()}` : ''}`, 'muted'));
    box.append(head);

    // Charts of the whole log
    const charts = el('div', null, 'charts dx-charts');
    box.append(charts);
    const s = ev.log.samples;
    const dur = Math.max(1, s[s.length - 1].t);
    const common = { windowSec: dur, keepAll: true, labels: ['0 s', `${dur.toFixed(0)} s`] };
    const rc = new LineChart(charts, { ...common, title: 'Engine RPM from start', unit: 'rpm', min: 0, format: (v) => v.toFixed(0) });
    rc.series[0].points = s.filter((x) => Number.isFinite(x.rpm)).map((x) => [x.t, x.rpm]);
    const cc = new LineChart(charts, { ...common, title: 'Coolant temperature', unit: '°C', format: (v) => v.toFixed(0) });
    cc.series[0].points = s.filter((x) => Number.isFinite(x.coolant)).map((x) => [x.t, x.coolant]);
    for (const c of [rc, cc]) { c.valueEl.textContent = ''; c.markers = ev.log.markers ?? []; }
    LineChart.redrawAll();
    if (ev.markers?.length) {
      box.append(el('h3', 'Your symptom markers'));
      const mul = el('ul', null, 'notes');
      for (const m of ev.markers) mul.append(el('li', m.text, 'warning'));
      box.append(mul, el('p', 'Each summary covers the 5 s before your tap (when you noticed) to 2 s after, compared with the rest of the log.', 'muted'));
    }

    box.append(el('h3', 'Start and idle quality'));
    const facts = [];
    if (a.crankSeconds != null) facts.push(`Cranking ${a.crankSeconds.toFixed(1)} s`);
    if (a.flare != null) facts.push(`start flare ${a.flare.toFixed(0)} rpm`);
    facts.push(`coolant ${a.coolantStart?.toFixed(0) ?? '?'} → ${a.coolantEnd?.toFixed(0) ?? '?'} °C, intake air ${a.iatStart?.toFixed(0) ?? '?'} °C`);
    box.append(el('p', facts.join(' · '), 'muted'));
    const t = el('table', null, 'data');
    t.innerHTML = '<thead><tr><th>Phase</th><th class="num">Idle (median)</th><th class="num">Range p5–p95</th><th class="num">Surging ±</th><th class="num">Surges/min</th><th class="num">Logged</th></tr></thead>';
    const tb = el('tbody');
    const label = { cold: 'Cold (< 40 °C)', warming: 'Warming (40–70 °C)', warm: 'Warm (70 °C +)' };
    for (const b of a.bands) {
      const tr = el('tr', null, b.idle && (b.idle.huntSd > 35 || b.idle.swing > 200) ? 'suspect' : '');
      const q = b.idle;
      [label[b.name], q ? `${q.median.toFixed(0)} rpm` : '–', q ? `${q.p5.toFixed(0)}–${q.p95.toFixed(0)}` : '–', q ? `${q.huntSd.toFixed(0)} rpm` : '–', q ? q.huntsPerMin.toFixed(1) : '–', `${b.seconds.toFixed(0)} s`]
        .forEach((c, j) => tr.append(el('td', c, j ? 'num' : '')));
      tb.append(tr);
    }
    t.append(tb);
    box.append(t);
    t.classList.add('dx-cyl');

    if (a.bands.some((b) => b.cyl)) {
      box.append(el('h3', `Per-cylinder injection deviation by phase (${ev.cylUnit})`));
      const ct = el('table', null, 'data dx-cyl');
      ct.innerHTML = '<thead><tr><th>Phase</th><th class="num">Cyl 1</th><th class="num">Cyl 2</th><th class="num">Cyl 3</th><th class="num">Cyl 4</th></tr></thead>';
      const cb = el('tbody');
      for (const b of a.bands) {
        if (!b.cyl) continue;
        const tr = el('tr');
        tr.append(el('td', label[b.name]));
        b.cyl.forEach((c, i) => {
          const sus = r.suspects.some((x) => x.cylinder === i + 1);
          tr.append(el('td', c ? c.mean.toFixed(2) : '–', `num${sus ? ' dx-hot' : ''}`));
        });
        cb.append(tr);
      }
      ct.append(cb);
      box.append(ct, el('p', `Values usually run higher when cold; the check looks for the cylinder that differs from the others. Source: ${ev.cylSource ?? 'n/a'}.`, 'muted'));
    } else {
      box.append(el('p', 'Per-cylinder deviation was not available from this ECU during the test.', 'muted'));
    }

    box.append(el('h3', 'Findings'));
    const ul = el('ul', null, 'notes');
    for (const f of r.findings) ul.append(el('li', f.text, f.level === 'info' ? '' : f.level));
    box.append(ul);
    if (r.nextSteps.length) {
      box.append(el('h3', 'What to do next'));
      const ol = el('ol', null, 'dx-next');
      for (const st of r.nextSteps) ol.append(el('li', st));
      box.append(ol);
    }
    box.append(el('h3', 'Fault codes at the time of the test'));
    box.append(el('p', ev.dtcList.length ? ev.dtcList.map((d) => `${d.code} (${d.type.toLowerCase()}) ${d.desc}`).join(' · ') : 'None.'));
    appendActions(box, ev);
    renderHistory();
  }

  function appendActions(box, ev) {
    const actions = el('div', null, 'toolbar dx-actions');
    const print = el('button', 'Print / save as PDF');
    print.addEventListener('click', () => window.print());
    const json = el('button', 'Download report (JSON)');
    json.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(ev, null, 2)], { type: 'application/json' }));
      a.download = `${ev.mode ?? 'hot'}-check-${new Date(ev.when).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
      a.click();
    });
    actions.append(print, json);
    if (ev.dtcList.some((d) => d.type !== 'Permanent')) {
      const clr = el('button', 'Clear codes & re-check…', 'danger');
      clr.addEventListener('click', async () => {
        clr.disabled = true;
        const res = await ctx.clearDtcs().catch((e) => { ctx.setStatus(e.message, 'err'); return null; });
        clr.disabled = false;
        if (!res) return;
        const p = el('p', null, `cyl-note ${res.returned.length ? 'critical' : 'good'}`);
        p.textContent = res.returned.length
          ? `After clearing, ${res.returned.join(', ')} came straight back: the fault is active. Clearing alone won't fix it.`
          : `Codes cleared and none came straight back. Drive normally and re-run this check. If ${ev.dtcList.map((d) => d.code).join(', ')} returns, the fault is real.`;
        box.append(p);
      });
      actions.append(clr);
    }
    box.append(actions);
  }

  function saveReport(ev) {
    let h = [];
    try { h = JSON.parse(localStorage.getItem(REPORTS)) ?? []; } catch {}
    h.unshift(ev);
    localStorage.setItem(REPORTS, JSON.stringify(h.slice(0, 20)));
  }

  function renderHistory() {
    const body = $('dx-history');
    let h = [];
    try { h = JSON.parse(localStorage.getItem(REPORTS)) ?? []; } catch {}
    body.innerHTML = '';
    if (!h.length) { body.innerHTML = '<tr><td colspan="4" class="muted">No checks run yet.</td></tr>'; return; }
    h.forEach((ev, idx) => {
      const tr = el('tr');
      const coldCyl = ev.analysis?.bands?.find((b) => b.cyl)?.cyl;
      const means = ev.cyl?.available ? ev.cyl.stats.map((s) => (s ? s.mean.toFixed(2) : '–')).join(' / ')
        : coldCyl ? `${coldCyl.map((c) => (c ? c.mean.toFixed(2) : '–')).join(' / ')} (cold)` : '–';
      [new Date(ev.when).toLocaleString(), (ev.mode ?? 'hot') === 'cold' ? 'Cold start' : 'Hot', ev.result.headline, means].forEach((c) => tr.append(el('td', c)));
      const td = el('td');
      const view = el('button', 'View');
      view.addEventListener('click', () => { lastReport = ev; renderReport(ev); $('dx-report').scrollIntoView({ behavior: 'smooth' }); });
      const del = el('button', 'Delete');
      del.addEventListener('click', () => { h.splice(idx, 1); localStorage.setItem(REPORTS, JSON.stringify(h)); renderHistory(); });
      td.append(view, del);
      tr.append(td);
      body.append(tr);
    });
  }

  $('dx-run').addEventListener('click', run);
  $('dx-skip').addEventListener('click', () => { skipWarmup = true; });
  $('dx-stop').addEventListener('click', () => { stopLogging = true; });
  $('dx-mark').addEventListener('click', markSymptom);
  const syncMode = () => {
    const cold = mode() === 'cold';
    document.querySelectorAll('.dx-hot-opt').forEach((e) => { e.hidden = cold; });
    document.querySelectorAll('.dx-cold-opt').forEach((e) => { e.hidden = !cold; });
    if (!running) { STEPS = cold ? COLD_STEPS : HOT_STEPS; renderSteps(); }
  };
  document.querySelectorAll('input[name="dx-mode"]').forEach((r) => r.addEventListener('change', syncMode));
  syncMode();
  renderSteps();
  renderHistory();

  return {
    setEnabled(idle) { $('dx-run').disabled = !running && !idle; },
    onDisconnect() { cancelled = true; },
    get report() { return lastReport; },
    get running() { return running; },
  };
}
