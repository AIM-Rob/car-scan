// "Measuring values" tab: read manufacturer data (UDS 0x22) from the engine ECU,
// compare per-cylinder values, log to CSV, and scan for unknown DIDs.
import { hex, parseResponse } from './obd.js';
import {
  STANDARD_PROFILE, SIMULATOR_PROFILE, TYPES, normaliseDid, parseReadDid, decodeDid, guessDecodings, cylinderOutlier,
} from './uds.js';

const ECU_REQ = '7E0';
const ECU_RES = '7E8';
const STORE = 'carscan.udsProfile';
const $ = (id) => document.getElementById(id);

export function initMeasuring(ctx) {
  const st = {
    profile: load(),
    values: new Map(), // index -> {values?, text?, error?}
    logging: false,
    rows: [],
    scan: { running: false, found: new Map(), baseline: new Map() },
    testerTimer: null,
    session: 'default',
  };

  function load() {
    try {
      const p = JSON.parse(localStorage.getItem(STORE));
      if (Array.isArray(p) && p.length) return p;
    } catch {}
    return structuredClone(STANDARD_PROFILE);
  }
  function save() { localStorage.setItem(STORE, JSON.stringify(st.profile)); }

  const send = (cmd, timeout = 1500) => ctx.elm().send(cmd, timeout, ECU_REQ);

  // ---- session handling ----
  async function ensureSession() {
    const want = $('uds-ext').checked ? 'extended' : 'default';
    if (want === st.session) return;
    const r = parseResponse(await send(want === 'extended' ? '1003' : '1001', 3000));
    const ok = r.messages.some((m) => m.ecu === ECU_RES && m.data[0] === 0x50);
    if (!ok) throw new Error(`Engine ECU refused ${want} diagnostic session`);
    st.session = want;
    clearInterval(st.testerTimer);
    if (want === 'extended') {
      // Tester present keeps the extended session alive (it times out after ~5 s otherwise).
      st.testerTimer = setInterval(() => { if (ctx.connected()) send('3E00').catch(() => {}); }, 2000);
    }
  }

  // ---- profile table ----
  function describe(e) {
    if (!TYPES[e.type]) return e.type;
    const parts = [`${e.count > 1 ? `${e.count}×` : ''}${e.type}`];
    if (e.factor != null && e.factor !== 1) parts.push(`×${e.factor}`);
    if (e.offset) parts.push(`${e.offset > 0 ? '+' : ''}${e.offset}`);
    if (e.limit != null) parts.push(`limit ±${e.limit}`);
    return parts.join(' ');
  }
  function fmt(v) { return Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2); }
  function valueText(i) {
    const v = st.values.get(i);
    const e = st.profile[i];
    if (!v) return '–';
    if (v.error) return v.error;
    if (v.text != null) return v.text;
    return `${v.values.map(fmt).join(' · ')}${e.unit ? ` ${e.unit}` : ''}`;
  }

  function renderProfile() {
    const body = $('uds-body');
    body.innerHTML = '';
    if (!st.profile.length) body.innerHTML = '<tr><td colspan="6" class="muted">No measuring values. Add one below or from the scanner.</td></tr>';
    st.profile.forEach((e, i) => {
      const tr = document.createElement('tr');
      const cells = [e.name, e.did, describe(e) + (e.unit ? ` ${e.unit}` : ''),
        e.count > 1 ? `cyl 1–${e.count}` : e.cyl ? `cyl ${e.cyl}${e.group ? ` · ${e.group}` : ''}` : '', valueText(i)];
      cells.forEach((c, j) => {
        const td = document.createElement('td');
        td.textContent = c;
        if (j === 1) td.className = 'mono';
        if (j === 4) { td.className = 'num'; td.dataset.idx = i; if (st.values.get(i)?.error) td.classList.add('muted'); }
        tr.appendChild(td);
      });
      const td = document.createElement('td');
      const del = document.createElement('button');
      del.textContent = 'Remove';
      del.addEventListener('click', () => { st.profile.splice(i, 1); st.values.clear(); save(); renderProfile(); renderCylinders(); });
      td.appendChild(del);
      tr.appendChild(td);
      body.appendChild(tr);
    });
  }

  function updateValueCells() {
    for (const td of document.querySelectorAll('#uds-body td[data-idx]')) td.textContent = valueText(Number(td.dataset.idx));
  }

  // ---- per-cylinder comparison ----
  function cylinderGroups() {
    const groups = new Map();
    st.profile.forEach((e, i) => {
      const v = st.values.get(i);
      if (e.count > 1) {
        groups.set(e.group || e.name, { unit: e.unit, limit: e.limit, values: v?.values ?? Array(e.count).fill(NaN) });
      } else if (e.cyl) {
        const key = e.group || e.name.replace(/\s*(cyl(inder)?)\s*\d+\s*$/i, '') || 'Group';
        const g = groups.get(key) ?? { unit: e.unit, limit: e.limit, values: [] };
        if (e.limit != null) g.limit = e.limit;
        g.values[e.cyl - 1] = v?.values?.[0] ?? NaN;
        groups.set(key, g);
      }
    });
    return groups;
  }

  function renderCylinders() {
    const el = $('uds-cyl');
    const groups = cylinderGroups();
    el.innerHTML = '';
    if (!groups.size) {
      el.innerHTML = '<p class="muted">No per-cylinder values in the profile yet. Give an entry a cylinder number, or a count of 4 for a DID that holds all cylinders.</p>';
      return;
    }
    for (const [name, g] of groups) {
      const vals = Array.from({ length: g.values.length }, (_, i) => g.values[i]);
      const maxAbs = Math.max(1e-9, ...vals.filter(Number.isFinite).map(Math.abs));
      const out = cylinderOutlier(vals);
      const card = document.createElement('div');
      card.className = 'cyl-card';
      const h = document.createElement('h4');
      h.textContent = `${name}${g.unit ? ` (${g.unit})` : ''}`;
      card.appendChild(h);
      const row = document.createElement('div');
      row.className = 'cyl-row';
      vals.forEach((v, i) => {
        const cell = document.createElement('div');
        const over = g.limit != null && Number.isFinite(v) && Math.abs(v) > g.limit;
        cell.className = `cyl-cell${over ? ' hot' : out?.index === i ? ' odd' : ''}`;
        const pct = Number.isFinite(v) ? (Math.abs(v) / maxAbs) * 50 : 0;
        cell.innerHTML = `<span class="cyl-label">Cyl ${i + 1}</span><span class="cyl-val"></span>
          <div class="cyl-track"><div class="cyl-zero"></div><div class="cyl-bar"></div></div>`;
        cell.querySelector('.cyl-val').textContent = Number.isFinite(v) ? fmt(v) : '–';
        const bar = cell.querySelector('.cyl-bar');
        bar.style.width = `${pct}%`;
        bar.style[v < 0 ? 'right' : 'left'] = '50%';
        cell.title = `Cylinder ${i + 1}: ${Number.isFinite(v) ? fmt(v) : 'no data'} ${g.unit ?? ''}`;
        row.appendChild(cell);
      });
      card.appendChild(row);
      const overList = vals.map((v, i) => (g.limit != null && Number.isFinite(v) && Math.abs(v) > g.limit ? i + 1 : 0)).filter(Boolean);
      if (overList.length) {
        const p = document.createElement('p');
        p.className = 'cyl-note critical';
        p.textContent = `Cylinder ${overList.join(', ')} beyond your limit of ±${g.limit} ${g.unit ?? ''}.`;
        card.appendChild(p);
      }
      if (out && !overList.includes(out.index + 1)) {
        const p = document.createElement('p');
        p.className = 'cyl-note warning';
        p.textContent = `Cylinder ${out.index + 1} is furthest from the others (${out.deviation > 0 ? '+' : ''}${fmt(out.deviation)} ${g.unit ?? ''} vs median ${fmt(out.median)}).${g.limit == null ? ' Set a limit to judge whether that matters.' : ' Still within your limit.'}`;
        card.appendChild(p);
      }
      if (g.limit != null) {
        const p = document.createElement('p');
        p.className = 'muted cyl-limit';
        p.textContent = `Limit ±${g.limit} ${g.unit ?? ''}`;
        card.appendChild(p);
      }
      el.appendChild(card);
    }
  }

  // ---- reading & logging ----
  async function readAll() {
    await ensureSession();
    const row = { iso: new Date().toISOString(), t: performance.now() };
    for (let i = 0; i < st.profile.length; i++) {
      const e = st.profile[i];
      try {
        const r = parseReadDid(parseResponse(await send(`22${e.did}`)).messages, e.did, ECU_RES);
        if (!r) st.values.set(i, { error: 'no reply' });
        else if (!r.ok) st.values.set(i, { error: r.text });
        else {
          const d = decodeDid(r.data, e);
          st.values.set(i, d);
          row[i] = d.values ?? d.text;
        }
      } catch (err) {
        st.values.set(i, { error: err.message });
      }
    }
    st.rows.push(row);
    updateValueCells();
    renderCylinders();
  }

  async function toggleLogging() {
    if (st.logging) { st.logging = false; return; }
    st.logging = true;
    st.rows = [];
    $('uds-log').textContent = 'Stop logging';
    ctx.refresh();
    let n = 0;
    let t = performance.now();
    while (st.logging && ctx.connected()) {
      try { await readAll(); n++; } catch (e) { ctx.setStatus(e.message, 'err'); st.logging = false; }
      if (performance.now() - t > 2000) {
        $('uds-rate').textContent = `${((n * 1000) / (performance.now() - t)).toFixed(1)} reads/s · ${st.rows.length} rows`;
        n = 0; t = performance.now();
      }
    }
    st.logging = false;
    $('uds-log').textContent = 'Start logging';
    ctx.refresh();
  }

  function exportCsv() {
    const header = ['time_iso'];
    const cols = [];
    st.profile.forEach((e, i) => {
      if (TYPES[e.type] && e.count > 1) for (let c = 0; c < e.count; c++) { header.push(`${e.name} cyl ${c + 1}${e.unit ? ` (${e.unit})` : ''}`); cols.push([i, c]); }
      else { header.push(`${e.name}${e.cyl ? ` cyl ${e.cyl}` : ''}${e.unit ? ` (${e.unit})` : ''}`); cols.push([i, 0]); }
    });
    const rows = st.rows.map((r) => [r.iso, ...cols.map(([i, c]) => {
      const v = r[i];
      return v == null ? '' : Array.isArray(v) ? +(+v[c]).toFixed(4) : v;
    })]);
    ctx.downloadCsv('measuring-values', header, rows);
  }

  // ---- add / import / export profile ----
  function addEntry(e) {
    st.profile.push(e);
    save();
    renderProfile();
    renderCylinders();
  }

  function onAddSubmit(ev) {
    ev.preventDefault();
    try {
      const f = new FormData(ev.target);
      const num = (k, d) => (f.get(k) === '' || f.get(k) == null ? d : Number(f.get(k)));
      const e = {
        did: normaliseDid(f.get('did')),
        name: f.get('name').trim() || `DID ${f.get('did')}`,
        type: f.get('type'),
        count: num('count', 1),
        factor: num('factor', 1),
        offset: num('offset', 0),
        unit: f.get('unit').trim(),
        cyl: num('cyl', 0) || undefined,
        group: f.get('group').trim() || undefined,
        limit: f.get('limit') === '' ? undefined : Math.abs(Number(f.get('limit'))),
      };
      addEntry(e);
      ev.target.reset();
    } catch (err) {
      ctx.setStatus(err.message, 'err');
    }
  }

  function exportProfile() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(st.profile, null, 2)], { type: 'application/json' }));
    a.download = 'car-scan-profile.json';
    a.click();
  }

  async function importProfile(file) {
    try {
      let p = JSON.parse(await file.text());
      if (p && Array.isArray(p.entries)) p = p.entries;
      if (!Array.isArray(p)) throw new Error('Profile must be a JSON array (or an object with "entries")');
      st.profile = p.map((e) => ({ ...e, did: normaliseDid(e.did) }));
      st.values.clear();
      save();
      renderProfile();
      renderCylinders();
    } catch (e) { ctx.setStatus(`Import failed: ${e.message}`, 'err'); }
  }

  // ---- DID scanner ----
  function renderScan() {
    const body = $('scan-body');
    body.innerHTML = '';
    if (!st.scan.found.size) { body.innerHTML = '<tr><td colspan="5" class="muted">Nothing found yet.</td></tr>'; return; }
    for (const [did, f] of st.scan.found) {
      const base = st.scan.baseline.get(did);
      const changed = base != null && base !== f.hex;
      const tr = document.createElement('tr');
      if (changed) tr.className = 'changed';
      const cells = [did, String(f.data.length), f.hex, guessDecodings(f.data), changed ? `was ${base}` : ''];
      cells.forEach((c, j) => { const td = document.createElement('td'); td.textContent = c; if (j < 3) td.className = 'mono'; tr.appendChild(td); });
      const td = document.createElement('td');
      const add = document.createElement('button');
      add.textContent = 'Watch';
      add.addEventListener('click', () => {
        const n = f.data.length;
        const type = n === 1 ? 'u8' : n === 2 ? 'u16' : n % 2 === 0 && n <= 16 ? 's16' : 'hex';
        addEntry({ did, name: `DID ${did}`, type, count: type === 's16' ? n / 2 : 1, factor: 1, offset: 0, unit: '' });
        ctx.setStatus(`Added DID ${did} to the profile. Rename it and set scaling once you know what it is.`, 'ok');
      });
      td.appendChild(add);
      tr.appendChild(td);
      body.appendChild(tr);
    }
    const nChanged = [...st.scan.found.keys()].filter((d) => st.scan.baseline.has(d) && st.scan.baseline.get(d) !== st.scan.found.get(d).hex).length;
    $('scan-summary').textContent = `${st.scan.found.size} DIDs answered${st.scan.baseline.size ? ` · ${nChanged} changed since baseline` : ''}`;
  }

  async function readDidRaw(did) {
    const r = parseReadDid(parseResponse(await send(`22${did}`, 1000)).messages, did, ECU_RES);
    return r;
  }

  async function toggleScan() {
    if (st.scan.running) { st.scan.running = false; return; }
    let from; let to;
    try { from = parseInt(normaliseDid($('scan-from').value), 16); to = parseInt(normaliseDid($('scan-to').value), 16); } catch (e) { ctx.setStatus(e.message, 'err'); return; }
    if (to < from) [from, to] = [to, from];
    await ensureSession();
    st.scan.running = true;
    $('scan-start').textContent = 'Stop scan';
    ctx.refresh();
    const t0 = performance.now();
    let timeouts = 0;
    for (let d = from; d <= to && st.scan.running && ctx.connected(); d++) {
      const did = hex(d, 4);
      try {
        const r = await readDidRaw(did);
        if (r?.ok) {
          st.scan.found.set(did, { data: r.data, hex: r.data.map((b) => hex(b)).join(' ') });
          renderScan();
        } else if (r && (r.nrc === 0x11 || r.nrc === 0x7f)) {
          ctx.setStatus(`Engine ECU says ReadDataByIdentifier is not supported in this session (${r.text}). Try ticking "Extended session".`, 'err');
          break;
        }
        timeouts = 0;
      } catch {
        if (++timeouts > 10) { ctx.setStatus('Engine ECU stopped answering. Scan aborted.', 'err'); break; }
      }
      if ((d - from) % 8 === 0) {
        const done = d - from + 1;
        const rate = done / ((performance.now() - t0) / 1000);
        const left = (to - d) / Math.max(rate, 0.01);
        $('scan-progress').textContent = `${did} · ${done}/${to - from + 1} · ${rate.toFixed(0)}/s · ~${left > 90 ? `${Math.round(left / 60)} min` : `${Math.round(left)} s`} left`;
      }
    }
    st.scan.running = false;
    $('scan-start').textContent = 'Start scan';
    $('scan-progress').textContent += ' · done';
    renderScan();
    ctx.refresh();
  }

  async function compareScan() {
    if (!st.scan.found.size) { ctx.setStatus('Scan first, then compare.', 'err'); return; }
    if (!st.scan.baseline.size) for (const [did, f] of st.scan.found) st.scan.baseline.set(did, f.hex);
    await ensureSession();
    for (const did of st.scan.found.keys()) {
      try {
        const r = await readDidRaw(did);
        if (r?.ok) st.scan.found.set(did, { data: r.data, hex: r.data.map((b) => hex(b)).join(' ') });
      } catch {}
    }
    renderScan();
  }

  function setBaseline() {
    st.scan.baseline = new Map([...st.scan.found].map(([d, f]) => [d, f.hex]));
    renderScan();
  }

  function exportScan() {
    ctx.downloadCsv('did-scan', ['did', 'length', 'data_hex', 'baseline_hex', 'guesses'],
      [...st.scan.found].map(([did, f]) => [did, f.data.length, f.hex, st.scan.baseline.get(did) ?? '', guessDecodings(f.data)]));
  }

  // ---- wiring ----
  $('uds-read').addEventListener('click', () => readAll().catch((e) => ctx.setStatus(e.message, 'err')));
  $('uds-log').addEventListener('click', toggleLogging);
  $('uds-export').addEventListener('click', exportCsv);
  $('uds-add').addEventListener('submit', onAddSubmit);
  $('uds-load-std').addEventListener('click', () => { st.profile = structuredClone(STANDARD_PROFILE); st.values.clear(); save(); renderProfile(); renderCylinders(); });
  $('uds-load-sim').addEventListener('click', () => { st.profile = structuredClone(SIMULATOR_PROFILE); st.values.clear(); save(); renderProfile(); renderCylinders(); });
  $('uds-load-tdi').addEventListener('click', async () => {
    try {
      const res = await fetch('profiles/golf-mk7-tdi.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const p = await res.json();
      st.profile = p.entries.map((e) => ({ ...e, did: normaliseDid(e.did) }));
      st.values.clear();
      save();
      renderProfile();
      renderCylinders();
      ctx.setStatus(`Loaded "${p.name}". Source: OBDb (CC BY-SA 4.0). These are candidates; press Read once to see which your ECU answers.`, 'ok');
    } catch (e) { ctx.setStatus(`Could not load profile: ${e.message}`, 'err'); }
  });
  $('uds-export-profile').addEventListener('click', exportProfile);
  $('uds-import-profile').addEventListener('change', (e) => { if (e.target.files[0]) importProfile(e.target.files[0]); e.target.value = ''; });
  $('uds-ext').addEventListener('change', () => { if (ctx.connected()) ensureSession().catch((e) => ctx.setStatus(e.message, 'err')); });
  $('scan-start').addEventListener('click', () => toggleScan().catch((e) => ctx.setStatus(e.message, 'err')));
  $('scan-compare').addEventListener('click', () => compareScan().catch((e) => ctx.setStatus(e.message, 'err')));
  $('scan-baseline').addEventListener('click', setBaseline);
  $('scan-export').addEventListener('click', exportScan);

  renderProfile();
  renderCylinders();
  renderScan();

  return {
    setEnabled(idle) {
      for (const id of ['uds-read', 'scan-compare']) $(id).disabled = !idle || st.logging || st.scan.running;
      $('uds-log').disabled = !idle || st.scan.running;
      $('scan-start').disabled = !idle || st.logging;
      $('uds-ext').disabled = !idle;
      $('uds-export').disabled = !st.rows.length;
      $('scan-export').disabled = !st.scan.found.size;
    },
    get active() { return st.logging || st.scan.running; },
    onDisconnect() {
      st.logging = false;
      st.scan.running = false;
      clearInterval(st.testerTimer);
      st.session = 'default';
    },
  };
}
