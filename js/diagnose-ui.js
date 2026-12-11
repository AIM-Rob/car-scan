// "Diagnose" tab: a guided injector check that gathers evidence step by step and produces a report.
import { hex, parseResponse, decodePid } from './obd.js';
import { parseReadDid, decodeDid, normaliseDid } from './uds.js';
import { RailReader } from './rail.js';
import { cylinderStats, railStats, checkConditions, diagnose } from './diagnose.js';
import { assessBackLeak } from './backleak.js';

const REPORTS = 'carscan.reports';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function initDiagnose(ctx) {
  const $ = (id) => document.getElementById(id);
  let running = false;
  let cancelled = false;
  let skipWarmup = false;
  let lastReport = null;

  // ---- step list ----
  const STEPS = [
    ['codes', 'Fault codes & freeze frame'],
    ['conditions', 'Engine warm, steady idle'],
    ['cyl', 'Per-cylinder injection deviation'],
    ['rail', 'Rail pressure: specified vs actual'],
    ['backleak', 'Back-leak test result'],
  ];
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

  async function sampleCylinders(seconds, rpmOut) {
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
      if (rpm != null) rpmOut.push(rpm);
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
    running = true; cancelled = false; skipWarmup = false;
    $('dx-run').textContent = 'Cancel';
    $('dx-report').hidden = true;
    renderSteps();
    ctx.refresh();
    const ev = { engine: 'tdi', when: Date.now() };
    const seconds = Number($('dx-seconds').value) || 30;
    try {
      // 1. codes
      step('codes', 'running', 'Reading…');
      ev.dtcList = (await ctx.fetchDtcs()).filter((d) => !d.error);
      ev.dtcs = ev.dtcList.map(({ code, type }) => ({ code, type }));
      ev.freeze = ev.dtcList.some((d) => d.type === 'Stored') ? await ctx.fetchFreezeFrame().catch(() => null) : null;
      step('codes', ev.dtcs.length ? 'warn' : 'done', ev.dtcs.length ? [...new Set(ev.dtcList.map((d) => d.code))].join(', ') : 'No codes');

      // 2. conditions (wait for warm-up unless skipped)
      check();
      let coolant = await readPid(0x05);
      const waitStart = performance.now();
      while (coolant != null && coolant < 80 && !skipWarmup && (performance.now() - waitStart) < 20 * 60e3) {
        check();
        step('conditions', 'action', `Waiting for warm-up: ${coolant.toFixed(0)} °C of 80 °C. Let it idle.`);
        $('dx-skip').hidden = false;
        await sleep(2000);
        coolant = await readPid(0x05);
      }
      $('dx-skip').hidden = true;
      const rpm = [];
      for (let i = 0; i < 5; i++) { check(); const v = await readPid(0x0c).catch(() => null); if (v != null) rpm.push(v); await sleep(200); }

      // 3. per-cylinder
      step('cyl', 'running', 'Starting…');
      ev.cyl = await sampleCylinders(seconds, rpm);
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
      lastReport = ev;
      saveReport(ev);
      renderReport(ev);
    } catch (e) {
      ctx.setStatus(e.message, 'err');
      for (const [id] of STEPS) if ($(`dx-step-${id}`)?.className === 'running' || $(`dx-step-${id}`)?.className === 'action') step(id, 'skipped', e.message);
    } finally {
      running = false;
      $('dx-run').textContent = 'Run injector check';
      $('dx-skip').hidden = true;
      ctx.refresh();
    }
  }

  // ---- report ----
  function el(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }

  function renderReport(ev) {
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
      t.innerHTML = '<thead><tr><th>Cylinder</th><th>Average</th><th>Min</th><th>Max</th><th>Evidence</th></tr></thead>';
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

    const actions = el('div', null, 'toolbar dx-actions');
    const print = el('button', 'Print / save as PDF');
    print.addEventListener('click', () => window.print());
    const json = el('button', 'Download report (JSON)');
    json.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(ev, null, 2)], { type: 'application/json' }));
      a.download = `injector-check-${new Date(ev.when).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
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
    renderHistory();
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
      const means = ev.cyl?.available ? ev.cyl.stats.map((s) => (s ? s.mean.toFixed(2) : '–')).join(' / ') : '–';
      [new Date(ev.when).toLocaleString(), ev.result.headline, means].forEach((c) => tr.append(el('td', c)));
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
  renderSteps();
  renderHistory();

  return {
    setEnabled(idle) { $('dx-run').disabled = !running && !idle; },
    onDisconnect() { cancelled = true; },
    get report() { return lastReport; },
  };
}
