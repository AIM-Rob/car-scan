import { SerialTransport, BleTransport } from './transport.js';
import { SimulatorTransport } from './simulator.js';
import { ReplayTransport } from './replay.js';
import { initSelfTest } from './selftest.js';
import { explainConnectError } from './connerr.js';
import { parseBuild, formatBuild, isNewer } from './version.js';
import { Elm327 } from './elm327.js';
import {
  PIDS, engineFirst, INJECTOR_PRESET, DIESEL_PRESET, FREEZE_PIDS, decodeFreezeFrame, hex, parseResponse, parseElmLines, decodePid, decodeMultiPid, decodeSupported,
  parseDtcs, describeDtc, parseMode06, misfireCounts, MISFIRE_MIDS, assessInjector,
} from './obd.js';
import { LineChart } from './chart.js';
import { initMeasuring } from './measuring.js';
import { RailReader } from './rail.js';
import { initBackLeak } from './backleak.js';
import { parseCsv, csvToSeries, markersFromCsv } from './csvview.js';
import { compareAfterClear, summariseMarkers } from './diagnose.js';
import { initDiagnose } from './diagnose-ui.js';
import { initModules } from './modules.js';
import { initFaultScan, readEngineVwDtcs } from './faultscan.js';

const $ = (id) => document.getElementById(id);
const ECU_NAMES = { '7E8': 'Engine', '7E9': 'Gearbox', '7EA': 'ECU 7EA', '7EB': 'ECU 7EB' };
const ecuName = (id) => (id == null ? 'ECU' : ECU_NAMES[id] ? `${ECU_NAMES[id]} (${id})` : id);

const savedEngine = localStorage.getItem('carscan.engine') || 'tdi';
const presetFor = (engine) => (engine === 'tdi' ? DIESEL_PRESET : INJECTOR_PRESET);

const state = {
  engine: savedEngine,
  elm: null,
  transport: null,
  connected: false,
  busy: false, // a monitor session owns the adapter
  supported: null, // Set of supported mode 01 PIDs
  selected: new Set(presetFor(savedEngine)),
  charts: new Map(),
  polling: false,
  rows: [], // live data rows {t, iso, [pid]: value}
  latest: {}, // latest value per pid
  rail: { enabled: savedEngine === 'tdi', reader: new RailReader(), chart: null },
  dtcCodes: [],
  misfires: {},
  traffic: [], // [ms since epoch, dir, text]
  can: { running: false, ids: new Map(), frames: [], start: 0 },
};

// ---------- utilities ----------

function setStatus(text, cls = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${cls}`;
}

function downloadCsv(name, header, rows) {
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const csv = [header, ...rows].map((r) => r.map(esc).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const MAX_TRAFFIC = 500000;
let logDirty = false;
function onTraffic(dir, text) {
  const now = Date.now();
  for (const line of text.split(/[\r\n]+/)) {
    if (!line.trim()) continue;
    state.traffic.push([now, dir, line.trim()]);
  }
  if (state.traffic.length > MAX_TRAFFIC) state.traffic.splice(0, state.traffic.length - MAX_TRAFFIC);
  logDirty = true;
}

function renderLog() {
  if (!logDirty) return;
  logDirty = false;
  $('log-count').textContent = `${state.traffic.length.toLocaleString()} lines`;
  if ($('tab-log').hidden) return;
  const tail = state.traffic.slice(-300);
  $('log-out').textContent = tail
    .map(([t, d, l]) => `${new Date(t).toISOString().slice(11, 23)} ${d === 'tx' ? '→' : d === 'mon' ? '·' : d === 'ble' ? '⚙' : '←'} ${l}`)
    .join('\n');
  $('log-out').scrollTop = $('log-out').scrollHeight;
}
setInterval(renderLog, 500);

function setEnabled() {
  const c = state.connected;
  const idle = c && !state.busy;
  $('live-start').disabled = !c || state.busy;
  $('dtc-read').disabled = !idle || state.polling;
  $('dtc-clear').disabled = !idle || state.polling;
  $('mf-read').disabled = !idle;
  // Another feature holding the adapter (module/fault scan, self-test) must finish before ATMA.
  $('can-start').disabled = !c || state.polling || (state.busy && !state.can.running);
  $('term-in').disabled = !idle || state.polling;
  $('term-send').disabled = !idle || state.polling;
  $('live-export').disabled = !state.rows.length;
  $('can-export').disabled = !state.can.frames.length;
  $('connect-btn').textContent = c ? 'Disconnect' : 'Connect';
  $('connect-btn').classList.toggle('primary', !c);
  $('transport').disabled = c;
  document.body.classList.toggle('connected', c);
  measuring?.setEnabled(idle);
  diagnoseUi?.setEnabled(idle);
  // These retarget the adapter (ATSH/ATCRA to one module), so nothing else may be talking to the car.
  const exclusive = idle && !state.polling && !diagnoseUi?.running && !measuring?.active;
  modulesUi?.setEnabled(exclusive);
  faultScanUi?.setEnabled(exclusive);
  selfTestUi?.setEnabled(exclusive);
  $('baud').disabled = c;
  $('ble-all').disabled = c;
}

/** OBD-II request on the functional (broadcast) address. */
const obd = (cmd, timeout) => state.elm.send(cmd, timeout, '7DF');

// ---------- compatibility ----------

function checkCompat() {
  const msgs = [];
  if (!window.isSecureContext) msgs.push('This page must be served over https:// or http://localhost for USB/Bluetooth access.');
  if (!SerialTransport.supported()) msgs.push('Web Serial (USB) is not available in this browser. Use desktop Chrome or Edge.');
  if (!BleTransport.supported()) msgs.push('Web Bluetooth is not available in this browser. Use Chrome or Edge (desktop or Android). Classic-Bluetooth (non-BLE) ELM327 adapters cannot be reached from a browser.');
  if (msgs.length && !sessionStorage.getItem('carscan.compatDismissed')) {
    $('compat').hidden = false;
    $('compat').innerHTML = `<button class="dismiss" aria-label="Dismiss">×</button>${msgs.map((m) => `<div>${m}</div>`).join('')}<div class="muted">The Simulator works everywhere.</div>`;
    $('compat').querySelector('.dismiss').addEventListener('click', () => {
      $('compat').hidden = true;
      sessionStorage.setItem('carscan.compatDismissed', '1');
    });
  }
  // On phones, start the long explanations collapsed.
  if (window.matchMedia('(max-width: 700px)').matches) document.querySelectorAll('details.about, details.pid-picker').forEach((d) => { d.open = false; });
}

// ---------- connection ----------

let connecting = false;

async function connect() {
  if (connecting) return; // a second tap while Bluetooth is still connecting would start a parallel session
  connecting = true;
  $('connect-btn').disabled = true;
  try { await doConnect(); } finally {
    connecting = false;
    $('connect-btn').disabled = false;
  }
}

async function doConnect() {
  const kind = $('transport').value;
  const t = kind === 'serial' ? new SerialTransport(Number($('baud').value))
    : kind === 'ble' ? new BleTransport({ showAll: $('ble-all').checked, log: (line) => onTraffic('ble', line) })
      : kind === 'replay' ? new ReplayTransport()
        : new SimulatorTransport();
  setStatus('Connecting…');
  $('conn-help').hidden = true;
  let stage = 'connect';
  try {
    await t.connect();
    stage = 'init';
    state.transport = t;
    state.elm = new Elm327(t, { onTraffic, onEvent: onAdapterEvent });
    t.onClose(() => { if (state.connected) disconnect('Adapter disconnected (Bluetooth link closed or adapter unplugged).'); });
    const info = await state.elm.init((m) => setStatus(m), { soft: kind === 'ble' });
    state.connected = true;
    state.rail.reader.reset();
    setEnabled();
    setStatus(`${info.version} · ${t.label} · battery ${info.voltage || '?'} · probing ECU…`, 'ok');
    await probeSupported();
    const vin = await readVin();
    state.vin = vin;
    setStatus(`${info.version} · ${t.label} · battery ${info.voltage || '?'}${vin ? ` · VIN ${vin}` : ''}`, 'ok');
  } catch (e) {
    console.error(e);
    const where = t.stage && t.stage !== 'init' ? t.stage : stage;
    onTraffic('ble', `Connection failed at step "${where}": ${e.name}: ${e.message}`);
    showConnectHelp(explainConnectError(e, where, kind));
    try { await t.disconnect(); } catch {}
    state.connected = false;
    setEnabled();
  }
}

/** Replace the one-line error with a short explanation and concrete fixes. */
function showConnectHelp({ title, steps, raw }) {
  setStatus(`Connection failed: ${title}`, 'err');
  const box = $('conn-help');
  box.hidden = false;
  box.innerHTML = '';
  const h = document.createElement('strong');
  h.textContent = title;
  const ol = document.createElement('ol');
  for (const s of steps) { const li = document.createElement('li'); li.textContent = s; ol.appendChild(li); }
  const r = document.createElement('div');
  r.className = 'muted mono';
  r.textContent = `Technical detail: ${raw}`;
  const actions = document.createElement('div');
  actions.className = 'toolbar';
  const retry = document.createElement('button');
  retry.className = 'primary';
  retry.textContent = 'Try again';
  retry.addEventListener('click', () => { box.hidden = true; connect(); });
  const bundle = document.createElement('button');
  bundle.textContent = 'Download debug bundle';
  bundle.addEventListener('click', downloadDebugBundle);
  const close = document.createElement('button');
  close.textContent = 'Dismiss';
  close.addEventListener('click', () => { box.hidden = true; });
  actions.append(retry, bundle, close);
  box.append(h, ol, r, actions);
}

function onAdapterEvent(type, detail) {
  if (type === 'reset') setStatus('The adapter reset itself (often a voltage dip while cranking). Settings re-applied automatically.', 'ok');
  if (type === 'stall') setStatus(`The adapter has stopped answering (${detail} timeouts in a row). Bluetooth may have dropped or the ignition is off. Check it, or Disconnect and Connect again.`, 'err');
  if (type === 'recovered') setStatus('Adapter answering again.', 'ok');
  if (type === 'retry') onTraffic('rx', `(retrying after "${detail}")`);
}

async function disconnect(msg = 'Disconnected.') {
  state.polling = false;
  state.can.running = false;
  state.connected = false;
  state.busy = false;
  try { await state.transport?.disconnect(); } catch {}
  state.elm = null;
  measuring?.onDisconnect();
  diagnoseUi?.onDisconnect();
  setStatus(msg);
  $('live-start').textContent = 'Start logging';
  $('can-start').textContent = 'Start monitor';
  setEnabled();
}

async function probeSupported() {
  const sup = new Set();
  for (const base of [0x00, 0x20, 0x40, 0x60]) {
    try {
      const { messages } = parseResponse(await obd(`01${hex(base)}`, 6000));
      const m = engineFirst(messages.filter((x) => x.data[0] === 0x41 && x.data[1] === base))[0];
      if (!m) break;
      decodeSupported(base, m.data.slice(2)).forEach((p) => sup.add(p));
      if (!sup.has(base + 0x20)) break;
    } catch { break; }
  }
  state.supported = sup.size ? sup : null;
  renderPidList();
}

async function readVin() {
  try {
    const { messages } = parseResponse(await obd('0902', 6000));
    const m = messages.find((x) => x.data[0] === 0x49 && x.data[1] === 0x02);
    if (!m) return '';
    return String.fromCharCode(...m.data.slice(3).filter((b) => b >= 0x20 && b < 0x7f)).trim();
  } catch { return ''; }
}

// ---------- live data ----------

function renderPidList() {
  const list = $('pid-list');
  list.innerHTML = '';
  for (const [k, def] of Object.entries(PIDS)) {
    const pid = Number(k);
    const supported = !state.supported || state.supported.has(pid);
    const label = document.createElement('label');
    label.className = `check${supported ? '' : ' unsupported'}`;
    label.title = supported ? `PID 01 ${hex(pid)}` : 'Not reported as supported by this ECU';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selected.has(pid);
    cb.addEventListener('change', () => {
      cb.checked ? state.selected.add(pid) : state.selected.delete(pid);
      buildCharts();
    });
    label.append(cb, ` ${def.name}`);
    list.appendChild(label);
  }
  $('pid-count').textContent = `(${state.selected.size} selected)`;
}

function activePids() {
  return [...state.selected].filter((p) => !state.supported || state.supported.has(p));
}

function buildCharts() {
  $('pid-count').textContent = `(${state.selected.size} selected)`;
  const windowSec = Number($('live-window').value);
  for (const [pid, c] of state.charts) if (!state.selected.has(pid)) { c.destroy(); state.charts.delete(pid); }
  for (const pid of state.selected) {
    const def = PIDS[pid];
    if (state.charts.has(pid) || def.noChart) continue;
    state.charts.set(pid, new LineChart($('charts'), {
      title: def.name, unit: def.unit, min: def.min, max: def.max, zero: def.zero, windowSec,
      format: def.format ?? ((v) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2))),
    }));
  }
  // Text-only PIDs (fuel system status) get a simple readout card.
  for (const pid of state.selected) {
    const def = PIDS[pid];
    if (!def.noChart || state.charts.has(pid)) continue;
    const el = document.createElement('figure');
    el.className = 'chart readout';
    el.innerHTML = '<figcaption><span class="chart-title"></span><span class="chart-value">–</span></figcaption>';
    el.querySelector('.chart-title').textContent = def.name;
    $('charts').prepend(el);
    const valueEl = el.querySelector('.chart-value');
    state.charts.set(pid, { push: (_t, v) => { valueEl.textContent = def.format(v); }, destroy: () => el.remove(), clear: () => {}, draw: () => {} });
  }
}

function buildRailChart() {
  const wrap = $('rail-wrap');
  wrap.hidden = !state.rail.enabled;
  if (state.rail.chart && (!state.rail.enabled || state.rail.chart.windowSec !== Number($('live-window').value))) {
    state.rail.chart.destroy();
    state.rail.chart = null;
  }
  if (state.rail.enabled && !state.rail.chart) {
    state.rail.chart = new LineChart($('rail-chart'), {
      title: 'Rail pressure: specified vs actual', unit: 'bar', min: 0, windowSec: Number($('live-window').value),
      series: ['Specified', 'Actual'], format: (v) => v.toFixed(0),
    });
  }
}

async function pollRail(t, row) {
  const r = await state.rail.reader.read(state.elm, state.supported);
  if (r.commanded != null) { state.rail.chart?.push(t, r.commanded, 0); row.railSpec = r.commanded; }
  if (r.actual != null) { state.rail.chart?.push(t, r.actual, 1); row.railAct = r.actual; }
  const note = $('rail-note');
  note.textContent = r.warning ?? `${r.source}${r.commanded != null && r.actual != null ? ` · gap ${(r.actual - r.commanded).toFixed(0)} bar` : ''}`;
  note.className = r.warning ? 'rail-note warn-text' : 'rail-note muted';
}

async function pollOnce(t0, batch) {
  const pids = activePids();
  const t = (performance.now() - t0) / 1000;
  const row = { t, iso: new Date().toISOString() };
  const got = new Map();
  if (batch) {
    for (let i = 0; i < pids.length; i += 6) {
      const group = pids.slice(i, i + 6);
      const r = parseResponse(await obd(`01${group.map((p) => hex(p)).join('')}`));
      const vals = decodeMultiPid(r.messages);
      if (!vals) throw Object.assign(new Error('batch failed'), { batchFailed: true });
      vals.forEach((v, k) => got.set(k, v));
    }
  } else {
    for (const pid of pids) {
      const r = parseResponse(await obd(`01${hex(pid)}`));
      const d = decodePid(pid, r.messages);
      if (d) got.set(pid, d.value);
    }
  }
  for (const [pid, v] of got) {
    row[pid] = v;
    state.latest[pid] = v;
    state.charts.get(pid)?.push(t, v);
  }
  if (state.rail.enabled) await pollRail(t, row);
  state.rows.push(row);
  LineChart.redrawAll();
}

// ---------- review an exported CSV ----------

let reviewCharts = [];

function closeReview() {
  for (const c of reviewCharts) c.destroy();
  reviewCharts = [];
  $('review').hidden = true;
  $('tab-live').classList.remove('reviewing');
  LineChart.redrawAll();
}

function pidDefByTitle(title) {
  return Object.values(PIDS).find((d) => d.name === title);
}

async function openCsv(file) {
  let parsed;
  let csvRows;
  try { csvRows = parseCsv(await file.text()); parsed = csvToSeries(csvRows); } catch (e) { setStatus(`Can't open ${file.name}: ${e.message}`, 'err'); return; }
  const fileMarkers = markersFromCsv(csvRows);
  closeReview();
  const { duration, columns } = parsed;
  const host = $('review-charts');
  const common = { windowSec: duration, keepAll: true, labels: ['0 s', `${duration.toFixed(0)} s`] };
  const fmt = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
  const range = (pts) => { let lo = Infinity; let hi = -Infinity; for (const [, v] of pts) { lo = Math.min(lo, v); hi = Math.max(hi, v); } return [lo, hi]; };
  const spec = columns.find((c) => /^Rail pressure specified/.test(c.name));
  const act = columns.find((c) => /^Rail pressure actual/.test(c.name));
  if (spec && act) {
    const c = new LineChart(host, { ...common, title: 'Rail pressure: specified vs actual', unit: 'bar', min: 0, series: ['Specified', 'Actual'], format: (v) => v.toFixed(0) });
    c.series[0].points = spec.points;
    c.series[1].points = act.points;
    c.valueEl.textContent = '';
    reviewCharts.push(c);
  }
  for (const col of columns) {
    if (spec && act && (col === spec || col === act)) continue;
    const def = pidDefByTitle(col.title);
    if (def?.noChart) continue;
    const c = new LineChart(host, { ...common, title: col.title, unit: col.unit, min: def?.min, max: def?.max, zero: def?.zero ?? col.points.some(([, v]) => v < 0), format: fmt });
    c.series[0].points = col.points;
    const [lo, hi] = range(col.points);
    c.valueEl.textContent = `${fmt(lo)} … ${fmt(hi)}${col.unit ? ` ${col.unit}` : ''}`;
    reviewCharts.push(c);
  }
  const rowsN = Math.max(...columns.map((c) => c.points.length));
  $('review-title').textContent = `${file.name} · ${rowsN.toLocaleString()} rows · ${duration.toFixed(0)} s · ${reviewCharts.length} charts`;
  $('review').hidden = false;
  $('tab-live').classList.add('reviewing');
  for (const c of reviewCharts) c.markers = fileMarkers;
  if (fileMarkers.length) {
    const col = (re) => columns.find((c) => re.test(c.name));
    const byT = new Map();
    const put = (c, key) => { for (const [t, v] of c?.points ?? []) { const o = byT.get(t) ?? { t }; o[key] = v; byT.set(t, o); } };
    put(col(/^Engine RPM/), 'rpm'); put(col(/^Coolant temp/), 'coolant');
    put(col(/^Rail pressure specified/), 'railSpec'); put(col(/^Rail pressure actual/), 'railAct');
    const samples = [...byT.values()].sort((a, b) => a.t - b.t);
    renderLiveMarkers(summariseMarkers(samples, fileMarkers));
  } else $('live-markers').innerHTML = '';
  LineChart.redrawAll();
}

async function startPolling() {
  if (state.polling) { state.polling = false; return; }
  closeReview();
  if (!activePids().length && !state.rail.enabled) { setStatus('Select at least one supported PID.', 'err'); return; }
  state.polling = true;
  state.rows = [];
  state.markers = [];
  $('live-markers').innerHTML = '';
  for (const c of state.charts.values()) c.clear();
  state.rail.chart?.clear();
  $('live-start').textContent = 'Stop logging';
  $('live-mark').hidden = false;
  setEnabled();
  const t0 = performance.now();
  state.pollT0 = t0;
  let batch = $('live-batch').checked;
  let cycles = 0;
  let rateT = performance.now();
  while (state.polling && state.connected) {
    try {
      await pollOnce(t0, batch);
      cycles++;
    } catch (e) {
      if (e.batchFailed && batch) {
        batch = false;
        $('live-batch').checked = false;
        setStatus('ECU did not accept batched PID requests; switched to one PID per request.', 'ok');
        continue;
      }
      console.warn(e);
      setStatus(`Polling error: ${e.message}`, 'err');
      await new Promise((r) => setTimeout(r, 500));
    }
    const now = performance.now();
    if (now - rateT > 2000) {
      $('live-rate').textContent = `${((cycles * 1000) / (now - rateT)).toFixed(1)} samples/s · ${state.rows.length} rows`;
      cycles = 0;
      rateT = now;
      $('live-export').disabled = false;
    }
  }
  state.polling = false;
  $('live-start').textContent = 'Start logging';
  $('live-mark').hidden = true;
  setEnabled();
  renderLiveMarkers();
}

/** Samples in the shape summariseMarkers expects, from live rows. */
const rowsToSamples = (rows) => rows.map((r) => ({ t: r.t, rpm: r[0x0c], coolant: r[0x05], railSpec: r.railSpec, railAct: r.railAct }));

function markSymptom() {
  if (!state.polling) return;
  const t = (performance.now() - state.pollT0) / 1000;
  const label = `Symptom ${state.markers.length + 1}`;
  state.markers.push({ t, label });
  LineChart.markAll(t, label);
  $('live-mark').textContent = `Mark symptom now (${state.markers.length})`;
  setStatus(`${label} marked at ${t.toFixed(0)} s. Keep logging; the summary appears when you stop.`, 'ok');
}

function renderLiveMarkers(list = null) {
  const ul = $('live-markers');
  ul.innerHTML = '';
  const sums = list ?? summariseMarkers(rowsToSamples(state.rows), state.markers ?? []);
  for (const m of sums) { const li = document.createElement('li'); li.className = 'warning'; li.textContent = m.text; ul.appendChild(li); }
  $('live-mark').textContent = 'Mark symptom now';
}

function exportLive() {
  const pids = [...new Set(state.rows.flatMap((r) => Object.keys(r).filter((k) => /^\d+$/.test(k)).map(Number)))];
  const rail = state.rows.some((r) => r.railSpec != null || r.railAct != null);
  const header = ['time_iso', 't_s', ...pids.map((p) => `${PIDS[p].name}${PIDS[p].unit ? ` (${PIDS[p].unit})` : ''}`),
    ...(rail ? ['Rail pressure specified (bar)', 'Rail pressure actual (bar)'] : [])];
  const num = (v) => (v == null ? '' : +v.toFixed(4));
  // Each marker goes on the row closest to the moment it was tapped.
  const markerAt = new Map();
  for (const m of state.markers ?? []) {
    let best = 0;
    state.rows.forEach((r, i) => { if (Math.abs(r.t - m.t) < Math.abs(state.rows[best].t - m.t)) best = i; });
    if (state.rows.length) markerAt.set(best, [markerAt.get(best), m.label].filter(Boolean).join('; '));
  }
  header.push('marker');
  const rows = state.rows.map((r, i) => [r.iso, r.t.toFixed(3), ...pids.map((p) => num(r[p])),
    ...(rail ? [num(r.railSpec), num(r.railAct)] : []), markerAt.get(i) ?? '']);
  downloadCsv('live-data', header, rows);
}

// ---------- DTCs ----------

/** Read stored, pending and permanent codes from every ECU. Returns [{ecu, type, code, desc}] (+ errors). */
async function fetchDtcs() {
  const out = [];
  for (const [mode, sid, type] of [['03', 0x43, 'Stored'], ['07', 0x47, 'Pending'], ['0A', 0x4a, 'Permanent']]) {
    try {
      const r = parseResponse(await obd(mode, 8000));
      for (const { ecu, codes } of parseDtcs(r.messages, sid)) {
        for (const code of codes) out.push({ ecu, type, code, desc: describeDtc(code) });
      }
    } catch (e) { out.push({ ecu: '–', type, code: 'error', desc: e.message, error: true }); }
  }
  return out;
}

async function readDtcs() {
  const body = $('dtc-body');
  body.innerHTML = '<tr><td colspan="4" class="muted">Reading…</td></tr>';
  const list = await fetchDtcs();
  state.dtcList = list.filter((d) => !d.error);
  state.dtcCodes = state.dtcList.map((d) => d.code);
  body.innerHTML = '';
  if (!list.length) body.innerHTML = '<tr><td colspan="4">No fault codes reported.</td></tr>';
  for (const d of list) {
    const tr = document.createElement('tr');
    [ecuName(d.ecu), d.type, d.code, d.desc || 'Look up this code for VW'].forEach((c) => { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); });
    body.appendChild(tr);
  }
  renderAssessment();
  if (list.some((d) => d.type === 'Stored' && !d.error)) {
    try { await readFreezeFrame(); } catch (e) { $('ff-title').textContent = `Freeze frame: ${e.message}`; }
  } else {
    $('ff-title').textContent = 'No stored codes, so no freeze frame.';
    $('ff-body').innerHTML = '';
  }
  return list;
}

/** Read freeze frame 0. Returns { dtc, ecu, items: [{name, value}] } or { dtc: null }. */
async function fetchFreezeFrame() {
  const head = decodeFreezeFrame(0x02, parseResponse(await obd('020200', 6000)).messages);
  if (!head?.dtc) return { dtc: null, items: [] };
  let supported = null;
  try {
    const m = parseResponse(await obd('020000', 6000)).messages.find((x) => x.data[0] === 0x42 && x.data[1] === 0x00);
    if (m) supported = new Set(decodeSupported(0x00, m.data.slice(3)));
  } catch {}
  const items = [];
  for (const pid of FREEZE_PIDS) {
    if (supported && !supported.has(pid)) continue;
    let d = null;
    try { d = decodeFreezeFrame(pid, parseResponse(await obd(`02${hex(pid)}00`)).messages); } catch {}
    if (!d) continue;
    const def = PIDS[pid];
    items.push({ pid, name: def.name, raw: d.value, value: def.format ? def.format(d.value) : `${+d.value.toFixed(2)}${def.unit ? ` ${def.unit}` : ''}` });
  }
  return { dtc: head.dtc, ecu: head.ecu, items };
}

async function readFreezeFrame() {
  const body = $('ff-body');
  const title = $('ff-title');
  body.innerHTML = '<tr><td colspan="2" class="muted">Reading…</td></tr>';
  const ff = await fetchFreezeFrame();
  state.freeze = ff;
  if (!ff.dtc) { title.textContent = 'No freeze frame stored.'; body.innerHTML = ''; return ff; }
  title.textContent = `Engine conditions at the moment ${ff.dtc}${describeDtc(ff.dtc) ? ` (${describeDtc(ff.dtc)})` : ''} was stored (frame 0, ${ecuName(ff.ecu)}):`;
  body.innerHTML = '';
  for (const it of ff.items) {
    const tr = document.createElement('tr');
    [it.name, it.value].forEach((c, i) => { const td = document.createElement('td'); td.textContent = c; if (i) td.className = 'num'; tr.appendChild(td); });
    body.appendChild(tr);
  }
  if (!ff.items.length) body.innerHTML = '<tr><td colspan="2" class="muted">The ECU stored a freeze frame but returned no parameters.</td></tr>';
  return ff;
}

const CLEAR_LOG = 'carscan.clearLog';
const loadClearLog = () => { try { return JSON.parse(localStorage.getItem(CLEAR_LOG)) ?? []; } catch { return []; } };

function addClearLog(entry) {
  const log = loadClearLog();
  log.unshift(entry);
  localStorage.setItem(CLEAR_LOG, JSON.stringify(log.slice(0, 20)));
  renderClearLog();
}

function renderClearLog() {
  const body = $('clear-log');
  const log = loadClearLog();
  body.innerHTML = '';
  if (!log.length) { body.innerHTML = '<tr><td colspan="3" class="muted">No codes cleared from this browser yet.</td></tr>'; return; }
  for (const e of log) {
    const tr = document.createElement('tr');
    [new Date(e.date).toLocaleString(),
      `${e.module ? `module ${e.module}: ` : ''}${e.codes.map((c) => (e.module ? c.code : `${c.code} (${c.type.toLowerCase()})`)).join(', ') || 'none'}`,
      e.result ? `came back: ${e.result.returned.join(', ') || 'none'}` : ''].forEach((c) => { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); });
    body.appendChild(tr);
  }
}

/**
 * Clear codes safely: snapshot codes + freeze frame first, send mode 04, wait, re-read and
 * report which codes came straight back (= fault still active).
 */
async function clearDtcs({ skipConfirm = false } = {}) {
  const out = $('clear-result');
  out.hidden = false;
  out.className = 'banner info';
  out.textContent = 'Saving a snapshot of the current codes…';
  const before = (await fetchDtcs()).filter((d) => !d.error);
  const ff = before.some((d) => d.type === 'Stored') ? await fetchFreezeFrame().catch(() => null) : null;
  const clearable = before.filter((d) => d.type !== 'Permanent');
  const unique = [...new Map(clearable.map((d) => [d.code, d])).values()];
  if (!skipConfirm && !confirm(`Clear ${unique.length} fault code(s)?\n\n${unique.map((d) => `${d.code} ${d.desc}`).join('\n') || '(none stored)'}\n\n`
    + 'A snapshot (codes + freeze frame) is saved in this browser first. Clearing also resets readiness monitors, so an MOT/emissions test straight after will fail until you have driven a while.\n\nEngine OFF, ignition ON.')) {
    out.hidden = true;
    return null;
  }
  const entry = { date: Date.now(), codes: before.map(({ code, type, desc, ecu }) => ({ code, type, desc, ecu })), freeze: ff };
  const log = loadClearLog();
  log.unshift(entry);
  localStorage.setItem(CLEAR_LOG, JSON.stringify(log.slice(0, 20)));

  out.textContent = 'Clearing…';
  const r = parseResponse(await obd('04', 8000));
  const ok = r.messages.some((m) => m.data[0] === 0x44);
  const neg = r.messages.find((m) => m.data[0] === 0x7f && m.data[1] === 0x04);
  if (!ok) {
    out.className = 'banner warn';
    out.textContent = neg?.data[2] === 0x22
      ? 'The engine ECU refused to clear: conditions not correct. Switch the engine OFF (ignition ON) and try again.'
      : `The ECU did not confirm the clear (${r.notes.join(' ') || 'no reply'}).`;
    renderClearLog();
    return null;
  }
  out.textContent = 'Cleared. Waiting 3 s, then re-reading to see what comes back…';
  await new Promise((res) => setTimeout(res, 3000));
  const after = (await readDtcs()).filter((d) => !d.error);
  const res = compareAfterClear(clearable, after.filter((d) => d.type !== 'Permanent'));
  entry.result = res;
  log[0] = entry;
  localStorage.setItem(CLEAR_LOG, JSON.stringify(log.slice(0, 20)));
  renderClearLog();
  const perm = after.filter((d) => d.type === 'Permanent').map((d) => d.code);
  const lines = [];
  if (res.cleared.length) lines.push(`Cleared: ${res.cleared.join(', ')}.`);
  if (res.returned.length) lines.push(`Came straight back: ${res.returned.join(', ')}. The fault is still active, so clearing won't fix it.`);
  if (res.new.length) lines.push(`New since clearing: ${res.new.join(', ')}.`);
  if (perm.length) lines.push(`Permanent code(s) ${perm.join(', ')} can't be cleared by any scan tool. They clear themselves once the ECU's own self-test passes on later drives.`);
  if (!res.returned.length) lines.push('Some faults only come back once the engine has run or after a drive. Re-read after your next drive.');
  out.className = res.returned.length ? 'banner warn' : 'banner info';
  out.textContent = lines.join(' ');
  return { before, after, ...res };
}

// ---------- misfires ----------

function renderBars(el, key) {
  const cyl = [0xa2, 0xa3, 0xa4, 0xa5];
  const vals = cyl.map((m) => state.misfires[m]?.[key] ?? null);
  const max = Math.max(1, ...vals.map((v) => v ?? 0));
  const avg = vals.reduce((s, v) => s + (v ?? 0), 0) / cyl.length;
  el.innerHTML = '';
  cyl.forEach((mid, i) => {
    const v = vals[i];
    const bar = document.createElement('div');
    bar.className = 'bar';
    if (v != null && v >= 5 && v > avg * 2) bar.classList.add('hot');
    bar.title = `${MISFIRE_MIDS[mid]}: ${v ?? 'no data'}`;
    bar.innerHTML = `<span class="bar-val"></span><div class="bar-fill"></div><span class="bar-label"></span>`;
    bar.querySelector('.bar-val').textContent = v ?? '–';
    bar.querySelector('.bar-fill').style.height = `${((v ?? 0) / max) * 80}%`;
    bar.querySelector('.bar-label').textContent = MISFIRE_MIDS[mid];
    el.appendChild(bar);
  });
}

async function readMisfires() {
  const records = [];
  for (const mid of Object.keys(MISFIRE_MIDS).map(Number)) {
    try {
      const r = parseResponse(await obd(`06${hex(mid)}`, 6000));
      records.push(...parseMode06(r.messages));
    } catch (e) { console.warn(e); }
  }
  state.misfires = misfireCounts(records);
  if (!records.length) setStatus('No mode 06 misfire data returned. Diesel engine, or the ECU does not support it.', 'err');
  renderBars($('mf-current'), 'current');
  renderBars($('mf-ewma'), 'ewma');
  renderAssessment();
}

function renderAssessment() {
  const notes = assessInjector({ misfires: state.misfires, stft: state.latest[0x06], ltft: state.latest[0x07], dtcs: state.dtcCodes });
  const ul = $('mf-notes');
  if (!notes.length) return;
  ul.innerHTML = '';
  for (const n of notes) {
    const li = document.createElement('li');
    li.className = n.level;
    li.textContent = n.text;
    ul.appendChild(li);
  }
  if (state.latest[0x06] == null) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'Tip: log live data with the Injector preset to include fuel trims in this assessment.';
    ul.appendChild(li);
  }
}

let mfTimer = null;
function toggleMfAuto() {
  clearInterval(mfTimer);
  if ($('mf-auto').checked) mfTimer = setInterval(() => { if (state.connected && !state.busy) readMisfires(); }, 5000);
}

// ---------- CAN monitor ----------

function renderCan() {
  const body = $('can-body');
  const now = performance.now();
  const ids = [...state.can.ids.entries()].sort(([a], [b]) => a.localeCompare(b));
  body.innerHTML = '';
  if (!ids.length) { body.innerHTML = '<tr><td colspan="4" class="muted">No frames yet.</td></tr>'; return; }
  for (const [id, s] of ids) {
    const tr = document.createElement('tr');
    const rate = s.count / Math.max(0.001, (now - s.first) / 1000);
    tr.innerHTML = `<td>${id}</td><td class="num">${s.count}</td><td class="num">${rate.toFixed(1)} Hz</td><td></td>`;
    const td = tr.lastChild;
    s.last.forEach((b, i) => {
      const span = document.createElement('span');
      span.textContent = `${hex(b)} `;
      if (s.prev && s.prev[i] !== b) span.className = 'byte-changed';
      td.appendChild(span);
    });
    body.appendChild(tr);
  }
  $('can-stats').textContent = `${state.can.frames.length.toLocaleString()} frames captured`;
}

async function toggleCan() {
  const elm = state.elm;
  if (state.can.running) {
    state.can.running = false;
    await elm.stopMonitor();
    return;
  }
  const filter = $('can-filter').value.trim().toUpperCase();
  if (filter && !/^[0-9A-F]{3}$/.test(filter)) { setStatus('Filter must be a 3-digit hex CAN ID, e.g. 7E8.', 'err'); return; }
  await elm.send('ATCAF0'); // show raw 8 data bytes
  await elm.send(filter ? `ATCRA${filter}` : 'ATCRA');
  state.can = { running: true, ids: new Map(), frames: [], start: performance.now() };
  state.busy = true;
  $('can-start').textContent = 'Stop monitor';
  setEnabled();
  const renderTimer = setInterval(renderCan, 500);
  const onEnd = async () => {
    clearInterval(renderTimer);
    state.can.running = false;
    state.busy = false;
    $('can-start').textContent = 'Start monitor';
    renderCan();
    if (state.connected) {
      try { await elm.send('ATCRA'); await elm.send('ATCAF1'); } catch {}
    }
    setEnabled();
  };
  await elm.startMonitor('ATMA', (line) => {
    const { frames, messages } = parseElmLines(line);
    const t = Date.now();
    for (const f of frames) {
      state.can.frames.push([t, f.id, f.bytes.map((b) => hex(b)).join(' ')]);
      const s = state.can.ids.get(f.id) ?? { count: 0, first: performance.now(), last: [], prev: null };
      s.prev = s.last;
      s.last = f.bytes;
      s.count++;
      state.can.ids.set(f.id, s);
    }
    for (const m of messages) if (/BUFFER FULL|CAN ERROR/i.test(m)) setStatus(`Adapter reported: ${m}`, 'err');
  }, onEnd);
}

function exportCan() {
  downloadCsv('can-frames', ['time_iso', 'id', 'data'], state.can.frames.map(([t, id, d]) => [new Date(t).toISOString(), id, d]));
}

// ---------- terminal ----------

function termPrint(text, cls = '') {
  const out = $('term-out');
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = `${text}\n`;
  out.appendChild(span);
  out.scrollTop = out.scrollHeight;
}

async function termSend(e) {
  e.preventDefault();
  const cmd = $('term-in').value.trim();
  if (!cmd || !state.elm) return;
  $('term-in').value = '';
  termPrint(`> ${cmd}`, 'tx');
  if (/^ATZ|^ATD$/i.test(cmd.replace(/\s/g, ''))) termPrint('Note: reset changes the app\'s adapter settings. Reconnect afterwards.', 'err');
  try {
    termPrint((await state.elm.send(cmd, 8000)).replace(/\r\n?/g, '\n').trim() || '(no reply)');
  } catch (err) {
    termPrint(err.message, 'err');
  }
}

// ---------- tabs & wiring ----------

function showTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${name}`;
  if (name === 'live') LineChart.redrawAll();
  if (name === 'log') { logDirty = true; renderLog(); }
}

function wire() {
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  const syncTransport = () => {
    $('baud-wrap').hidden = $('transport').value !== 'serial';
    $('ble-all-wrap').hidden = $('transport').value !== 'ble';
    if ($('transport').value !== 'replay') localStorage.setItem('carscan.transport', $('transport').value);
  };
  const savedTransport = localStorage.getItem('carscan.transport');
  if (savedTransport && [...$('transport').options].some((o) => o.value === savedTransport)) $('transport').value = savedTransport;
  $('transport').addEventListener('change', syncTransport);
  syncTransport();
  $('connect-btn').addEventListener('click', () => (state.connected ? disconnect() : connect()));
  $('live-start').addEventListener('click', startPolling);
  $('preset-injector').addEventListener('click', () => { state.selected = new Set(presetFor(state.engine)); renderPidList(); buildCharts(); });
  $('engine').value = state.engine;
  $('engine').addEventListener('change', () => {
    state.engine = $('engine').value;
    localStorage.setItem('carscan.engine', state.engine);
    state.selected = new Set(presetFor(state.engine));
    renderPidList();
    buildCharts();
    state.rail.enabled = state.engine === 'tdi';
    $('live-rail').checked = state.rail.enabled;
    buildRailChart();
    applyEngine();
  });
  $('preset-none').addEventListener('click', () => { state.selected.clear(); renderPidList(); buildCharts(); });
  $('live-window').addEventListener('change', () => {
    for (const c of state.charts.values()) c.destroy();
    state.charts.clear();
    buildCharts();
    buildRailChart();
  });
  $('live-rail').checked = state.rail.enabled;
  $('live-rail').addEventListener('change', () => { state.rail.enabled = $('live-rail').checked; buildRailChart(); });
  $('live-export').addEventListener('click', exportLive);
  $('live-mark').addEventListener('click', markSymptom);
  $('live-open').addEventListener('change', (e) => { if (e.target.files[0]) openCsv(e.target.files[0]); e.target.value = ''; });
  $('review-close').addEventListener('click', closeReview);
  $('dtc-read').addEventListener('click', () => readDtcs().catch((e) => setStatus(e.message, 'err')));
  $('dtc-clear').addEventListener('click', () => clearDtcs().catch((e) => setStatus(e.message, 'err')));
  renderClearLog();
  $('mf-read').addEventListener('click', () => readMisfires().catch((e) => setStatus(e.message, 'err')));
  $('mf-auto').addEventListener('change', toggleMfAuto);
  $('can-start').addEventListener('click', () => toggleCan().catch((e) => setStatus(e.message, 'err')));
  $('can-export').addEventListener('click', exportCan);
  $('term-form').addEventListener('submit', termSend);
  $('log-export').addEventListener('click', () => downloadCsv('traffic', ['time_iso', 'direction', 'text'],
    state.traffic.map(([t, d, l]) => [new Date(t).toISOString(), d, l])));
  $('log-clear').addEventListener('click', () => { state.traffic = []; logDirty = true; renderLog(); $('log-out').textContent = ''; });
}

function applyEngine() {
  $('mf-diesel').hidden = state.engine !== 'tdi';
  $('preset-injector').textContent = state.engine === 'tdi' ? 'Diesel injector preset' : 'Petrol injector preset';
}

let measuring = null;
let diagnoseUi = null;
let modulesUi = null;
let faultScanUi = null;
let selfTestUi = null;

/** Everything useful for reproducing a problem: report, settings, saved results, traffic log. */
const BUILD = parseBuild(document.querySelector('meta[name="build"]')?.content);

/** Show this page's version, and offer a reload if a newer build has been deployed since it loaded. */
async function checkForUpdate() {
  $('build').textContent = BUILD ? `Version ${formatBuild(BUILD)}` : formatBuild(null);
  if (!BUILD || !navigator.onLine) return;
  try {
    const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const v = await res.json();
    const latest = parseBuild(`${v.commit} ${v.built}`);
    if (isNewer(BUILD, latest)) {
      $('update-when').textContent = ` (${formatBuild(latest)})`;
      $('update-banner').hidden = false;
    }
  } catch { /* offline or no version.json: nothing to compare */ }
}

function buildDebugBundle() {
  const ls = {};
  for (const k of ['carscan.reports', 'carscan.udsProfile', 'carscan.backleak', 'carscan.clearLog', 'carscan.codingBackups', 'carscan.selftest']) {
    try { ls[k] = JSON.parse(localStorage.getItem(k)); } catch { ls[k] = null; }
  }
  return {
    app: 'car-scan',
    created: new Date().toISOString(),
    page: location.href,
    build: BUILD ?? 'development',
    userAgent: navigator.userAgent,
    status: $('status').textContent,
    settings: { engine: state.engine, transport: $('transport').value, batch: $('live-batch').checked },
    supportedPids: state.supported ? [...state.supported] : null,
    selfTest: state.lastSelfTest ?? ls['carscan.selftest'],
    saved: ls,
    traffic: state.traffic.slice(-50000),
  };
}

function downloadDebugBundle() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(buildDebugBundle())], { type: 'application/json' }));
  a.download = `car-scan-debug-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  a.click();
  setStatus('Debug bundle downloaded. It includes your VIN and fault history, so only share it with someone you trust.', 'ok');
}
checkCompat();
wire();
applyEngine();
initBackLeak($('backleak'));
selfTestUi = initSelfTest({
  elm: () => state.elm,
  supported: () => state.supported,
  setBusy: (b) => { state.busy = b; setEnabled(); },
  setStatus,
  transportLabel: () => state.transport?.label ?? '?',
  version: () => (BUILD ? `${BUILD.commit} ${BUILD.built}` : 'development'),
  saveSelfTest: (r) => { state.lastSelfTest = r; localStorage.setItem('carscan.selftest', JSON.stringify(r)); },
});
$('st-bundle').addEventListener('click', downloadDebugBundle);
$('log-bundle').addEventListener('click', downloadDebugBundle);
faultScanUi = initFaultScan({
  elm: () => state.elm,
  connected: () => state.connected,
  idle: () => state.connected && !state.busy && !state.polling && !diagnoseUi?.running && !measuring?.active,
  setBusy: (b) => { state.busy = b; setEnabled(); },
  setStatus,
  logClear: addClearLog,
});
modulesUi = initModules({
  elm: () => state.elm,
  connected: () => state.connected,
  vin: () => state.vin ?? '',
  setBusy: (b) => { state.busy = b; setEnabled(); },
  setStatus,
});
diagnoseUi = initDiagnose({
  obd: (cmd, t) => obd(cmd, t),
  elm: () => state.elm,
  connected: () => state.connected,
  engine: () => state.engine,
  supported: () => state.supported,
  fetchDtcs,
  fetchFreezeFrame,
  fetchVwEngineDtcs: () => readEngineVwDtcs(state.elm),
  clearDtcs: () => clearDtcs(),
  setStatus,
  refresh: () => setEnabled(),
});
measuring = initMeasuring({
  elm: () => state.elm,
  connected: () => state.connected,
  setStatus,
  downloadCsv,
  refresh: () => setEnabled(),
});
renderPidList();
buildCharts();
buildRailChart();
renderBars($('mf-current'), 'current');
renderBars($('mf-ewma'), 'ewma');
setEnabled();
window.carScan = state; // handy for debugging in DevTools

// ---------- installable / offline ----------
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered', e));
}
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install-btn').hidden = false;
});
$('install-btn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('install-btn').hidden = true;
});

// ---------- version / updates ----------
$('update-reload').addEventListener('click', async () => {
  if (state.connected && !confirm('Reloading disconnects the adapter. Reload now?')) return;
  try { const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); } catch {}
  location.reload();
});
checkForUpdate();
setInterval(checkForUpdate, 30 * 60e3);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
