import { SerialTransport, BleTransport } from './transport.js';
import { SimulatorTransport } from './simulator.js';
import { Elm327 } from './elm327.js';
import {
  PIDS, INJECTOR_PRESET, DIESEL_PRESET, hex, parseResponse, parseElmLines, decodePid, decodeMultiPid, decodeSupported,
  parseDtcs, describeDtc, parseMode06, misfireCounts, MISFIRE_MIDS, assessInjector,
} from './obd.js';
import { LineChart } from './chart.js';
import { initMeasuring } from './measuring.js';

const $ = (id) => document.getElementById(id);
const ECU_NAMES = { '7E8': 'Engine', '7E9': 'Gearbox', '7EA': 'ECU 7EA', '7EB': 'ECU 7EB' };
const ecuName = (id) => ECU_NAMES[id] ? `${ECU_NAMES[id]} (${id})` : id;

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
    .map(([t, d, l]) => `${new Date(t).toISOString().slice(11, 23)} ${d === 'tx' ? '→' : d === 'mon' ? '·' : '←'} ${l}`)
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
  $('can-start').disabled = !c || state.polling;
  $('term-in').disabled = !idle || state.polling;
  $('term-send').disabled = !idle || state.polling;
  $('live-export').disabled = !state.rows.length;
  $('can-export').disabled = !state.can.frames.length;
  $('connect-btn').textContent = c ? 'Disconnect' : 'Connect';
  $('connect-btn').classList.toggle('primary', !c);
  $('transport').disabled = c;
  measuring?.setEnabled(idle);
  $('baud').disabled = c;
}

/** OBD-II request on the functional (broadcast) address. */
const obd = (cmd, timeout) => state.elm.send(cmd, timeout, '7DF');

// ---------- compatibility ----------

function checkCompat() {
  const msgs = [];
  if (!window.isSecureContext) msgs.push('This page must be served over https:// or http://localhost for USB/Bluetooth access.');
  if (!SerialTransport.supported()) msgs.push('Web Serial (USB) is not available in this browser. Use desktop Chrome or Edge.');
  if (!BleTransport.supported()) msgs.push('Web Bluetooth is not available in this browser. Use Chrome or Edge (desktop or Android). Classic-Bluetooth (non-BLE) ELM327 adapters cannot be reached from a browser.');
  if (msgs.length) {
    $('compat').hidden = false;
    $('compat').innerHTML = `${msgs.map((m) => `<div>${m}</div>`).join('')}<div class="muted">The Simulator works everywhere.</div>`;
  }
}

// ---------- connection ----------

async function connect() {
  const kind = $('transport').value;
  const t = kind === 'serial' ? new SerialTransport(Number($('baud').value))
    : kind === 'ble' ? new BleTransport()
      : new SimulatorTransport();
  setStatus('Connecting…');
  try {
    await t.connect();
    state.transport = t;
    state.elm = new Elm327(t, { onTraffic });
    t.onClose(() => { if (state.connected) disconnect('Adapter disconnected.'); });
    const info = await state.elm.init((m) => setStatus(m));
    state.connected = true;
    setEnabled();
    setStatus(`${info.version} · ${t.label} · battery ${info.voltage || '?'} · probing ECU…`, 'ok');
    await probeSupported();
    const vin = await readVin();
    setStatus(`${info.version} · ${t.label} · battery ${info.voltage || '?'}${vin ? ` · VIN ${vin}` : ''}`, 'ok');
  } catch (e) {
    console.error(e);
    setStatus(`Connection failed: ${e.message}`, 'err');
    try { await t.disconnect(); } catch {}
    state.connected = false;
    setEnabled();
  }
}

async function disconnect(msg = 'Disconnected.') {
  state.polling = false;
  state.can.running = false;
  state.connected = false;
  state.busy = false;
  try { await state.transport?.disconnect(); } catch {}
  state.elm = null;
  measuring?.onDisconnect();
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
      const m = messages.find((x) => x.data[0] === 0x41 && x.data[1] === base);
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
  state.rows.push(row);
  LineChart.redrawAll();
}

async function startPolling() {
  if (state.polling) { state.polling = false; return; }
  if (!activePids().length) { setStatus('Select at least one supported PID.', 'err'); return; }
  state.polling = true;
  state.rows = [];
  for (const c of state.charts.values()) c.clear();
  $('live-start').textContent = 'Stop logging';
  setEnabled();
  const t0 = performance.now();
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
  setEnabled();
}

function exportLive() {
  const pids = [...new Set(state.rows.flatMap((r) => Object.keys(r).filter((k) => /^\d+$/.test(k)).map(Number)))];
  const header = ['time_iso', 't_s', ...pids.map((p) => `${PIDS[p].name}${PIDS[p].unit ? ` (${PIDS[p].unit})` : ''}`)];
  const rows = state.rows.map((r) => [r.iso, r.t.toFixed(3), ...pids.map((p) => (r[p] == null ? '' : +r[p].toFixed(4)))]);
  downloadCsv('live-data', header, rows);
}

// ---------- DTCs ----------

async function readDtcs() {
  const body = $('dtc-body');
  body.innerHTML = '<tr><td colspan="4" class="muted">Reading…</td></tr>';
  const rows = [];
  state.dtcCodes = [];
  for (const [mode, sid, type] of [['03', 0x43, 'Stored'], ['07', 0x47, 'Pending'], ['0A', 0x4a, 'Permanent']]) {
    try {
      const r = parseResponse(await obd(mode, 8000));
      for (const { ecu, codes } of parseDtcs(r.messages, sid)) {
        for (const code of codes) { rows.push([ecuName(ecu), type, code, describeDtc(code)]); state.dtcCodes.push(code); }
      }
    } catch (e) { rows.push(['–', type, 'error', e.message]); }
  }
  body.innerHTML = '';
  if (!rows.length) body.innerHTML = '<tr><td colspan="4">No fault codes reported.</td></tr>';
  for (const r of rows) {
    const tr = document.createElement('tr');
    r.forEach((c, i) => { const td = document.createElement('td'); td.textContent = c || (i === 3 ? 'Look up this code for VW' : ''); tr.appendChild(td); });
    body.appendChild(tr);
  }
  renderAssessment();
}

async function clearDtcs() {
  if (!confirm('Clear all fault codes and readiness monitors?\n\nThis also erases freeze-frame data and the misfire counters. Note the codes first. The engine must be OFF with ignition ON.')) return;
  const r = await obd('04', 8000);
  setStatus(/44/.test(r) ? 'Fault codes cleared.' : `Clear request answered: ${r.trim()}`, /44/.test(r) ? 'ok' : 'err');
  await readDtcs();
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
  $('transport').addEventListener('change', () => { $('baud-wrap').hidden = $('transport').value !== 'serial'; });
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
    applyEngine();
  });
  $('preset-none').addEventListener('click', () => { state.selected.clear(); renderPidList(); buildCharts(); });
  $('live-window').addEventListener('change', () => {
    for (const c of state.charts.values()) c.destroy();
    state.charts.clear();
    buildCharts();
  });
  $('live-export').addEventListener('click', exportLive);
  $('dtc-read').addEventListener('click', () => readDtcs().catch((e) => setStatus(e.message, 'err')));
  $('dtc-clear').addEventListener('click', () => clearDtcs().catch((e) => setStatus(e.message, 'err')));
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
checkCompat();
wire();
applyEngine();
measuring = initMeasuring({
  elm: () => state.elm,
  connected: () => state.connected,
  setStatus,
  downloadCsv,
  refresh: () => setEnabled(),
});
renderPidList();
buildCharts();
renderBars($('mf-current'), 'current');
renderBars($('mf-ewma'), 'ewma');
setEnabled();
window.carScan = state; // handy for debugging in DevTools
