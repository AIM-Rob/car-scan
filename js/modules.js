// Read-only VW module list + coding backup (UDS 0x22 only). Pure helpers + UI.
import { parseResponse } from './obd.js';
import { parseReadDid, decodeDid } from './uds.js';

/**
 * Candidate MQB (Golf Mk7) diagnostic addresses, 11-bit CAN. Request → response IDs.
 * Confirmed by OBDb Golf captures (◐): 01, 03, 08, 09, 17, 19, 75. The rest are commonly
 * reported pairs; the scan simply skips any that don't answer, and each module that does answer
 * reports its own name (DID F197), so a wrong label here never shows for a real module.
 */
export const MODULES = [
  { addr: '01', name: 'Engine electronics', req: '7E0', res: '7E8' },
  { addr: '02', name: 'Transmission electronics', req: '7E1', res: '7E9' },
  { addr: '03', name: 'Brakes 1 (ABS/ESP)', req: '713', res: '77D' },
  { addr: '08', name: 'Air conditioning', req: '746', res: '7B0' },
  { addr: '09', name: 'Central electrics (BCM)', req: '70E', res: '778' },
  { addr: '10', name: 'Park/steer assist', req: '76A', res: '7D4' },
  { addr: '13', name: 'Distance regulation (ACC)', req: '757', res: '7C1' },
  { addr: '15', name: 'Airbags', req: '715', res: '77F' },
  { addr: '16', name: 'Steering column electronics', req: '70C', res: '776' },
  { addr: '17', name: 'Dashboard (instruments)', req: '714', res: '77E' },
  { addr: '19', name: 'Gateway', req: '710', res: '77A' },
  { addr: '42', name: 'Door electronics, driver', req: '74A', res: '7B4' },
  { addr: '44', name: 'Steering assist', req: '712', res: '77C' },
  { addr: '52', name: 'Door electronics, passenger', req: '74B', res: '7B5' },
  { addr: '5F', name: 'Information electronics (radio/nav)', req: '773', res: '7DD' },
  { addr: '75', name: 'Telematics / eCall', req: '767', res: '7D1' },
];

/** Identification DIDs (ISO 14229 / VW). 0600 is VW's long coding value. ◐ */
export const ID_DIDS = [
  { did: 'F187', key: 'partNumber', label: 'Part number', type: 'ascii' },
  { did: 'F189', key: 'software', label: 'Software version', type: 'ascii' },
  { did: 'F191', key: 'hardwarePart', label: 'Hardware part number', type: 'ascii' },
  { did: 'F1A3', key: 'hardwareVersion', label: 'Hardware version', type: 'ascii' },
  { did: 'F197', key: 'systemName', label: 'System name', type: 'ascii' },
  { did: 'F18C', key: 'serial', label: 'Serial number', type: 'ascii' },
  { did: '0600', key: 'coding', label: 'Long coding', type: 'hex' },
];

/** Compare two backups. Returns [{ addr, field, before, after }] for every difference. */
export function diffBackups(before, after) {
  const out = [];
  const idx = (b) => new Map(b.modules.map((m) => [m.addr, m]));
  const a = idx(before);
  const b = idx(after);
  for (const addr of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(addr);
    const y = b.get(addr);
    if (!x) { out.push({ addr, field: 'module', before: '(absent)', after: y.systemName || 'present' }); continue; }
    if (!y) { out.push({ addr, field: 'module', before: x.systemName || 'present', after: '(no answer)' }); continue; }
    for (const { key } of ID_DIDS) {
      if ((x[key] ?? '') !== (y[key] ?? '')) out.push({ addr, field: key, before: x[key] ?? '', after: y[key] ?? '' });
    }
  }
  return out;
}

/** Byte positions that differ between two hex coding strings ("01 02 ..."), 0-based. */
export function codingByteDiff(a = '', b = '') {
  const x = a.split(' ').filter(Boolean);
  const y = b.split(' ').filter(Boolean);
  const diffs = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) diffs.push({ byte: i, before: x[i] ?? '--', after: y[i] ?? '--' });
  return diffs;
}

// ---------------- adapter targeting (shared with the fault scan) ----------------

/** Point the adapter at one module: header, receive filter and flow-control header. */
export async function targetModule(elm, m) {
  await elm.send(`ATSH${m.req}`);
  await elm.send(`ATCRA${m.res}`);
  // Flow control must go to the module's request ID, or multi-frame replies stall.
  // Old clones answer '?' to these; they then fall back to their default flow control.
  await elm.send(`ATFCSH${m.req}`);
  await elm.send('ATFCSD300000');
  await elm.send('ATFCSM1');
}

/** Back to normal OBD-II operation. */
export async function restoreDefault(elm) {
  if (!elm) return;
  for (const c of ['ATFCSM0', 'ATCRA', 'ATSH7DF']) { try { await elm.send(c); } catch {} }
}

// ---------------- UI ----------------

const STORE = 'carscan.codingBackups';

export function initModules(ctx) {
  const $ = (id) => document.getElementById(id);
  let scan = null; // last scan { when, vin, modules: [...] }
  let running = false;
  const load = () => { try { return JSON.parse(localStorage.getItem(STORE)) ?? []; } catch { return []; } };

  const target = (m) => targetModule(ctx.elm(), m);
  const restore = () => restoreDefault(ctx.elm());

  async function readModule(m) {
    const elm = ctx.elm();
    const out = { addr: m.addr, listName: m.name, req: m.req, res: m.res };
    for (const d of ID_DIDS) {
      try {
        const r = parseReadDid(parseResponse(await elm.send(`22${d.did}`, 1500, m.req)).messages, d.did, m.res);
        if (r?.ok) out[d.key] = decodeDid(r.data, { type: d.type }).text;
        else if (r && !r.ok && d.did === 'F187') return null; // answered, but not even an ID: treat as absent
        else if (!r && d.did === 'F187') return null; // no answer at all: module not fitted
      } catch {
        if (d.did === 'F187') return null;
      }
    }
    return out;
  }

  function render() {
    const body = $('mod-body');
    body.innerHTML = '';
    if (!scan) { body.innerHTML = '<tr><td colspan="6" class="muted">Not scanned yet.</td></tr>'; return; }
    if (!scan.modules.length) { body.innerHTML = '<tr><td colspan="6" class="muted">No modules answered.</td></tr>'; return; }
    for (const m of scan.modules) {
      const tr = document.createElement('tr');
      const coding = m.coding ? m.coding : '–';
      [m.addr, m.systemName ? `${m.systemName} (${m.listName})` : m.listName, m.partNumber ?? '–', m.software ?? '–', m.hardwarePart ?? '–', coding].forEach((c, i) => {
        const td = document.createElement('td');
        td.textContent = c;
        if (i === 0 || i >= 2) td.className = 'mono';
        if (i === 5) td.classList.add('coding');
        tr.appendChild(td);
      });
      body.appendChild(tr);
    }
  }

  function renderBackups() {
    const body = $('mod-backups');
    const list = load();
    body.innerHTML = '';
    if (!list.length) { body.innerHTML = '<tr><td colspan="3" class="muted">No backups saved in this browser yet.</td></tr>'; return; }
    list.forEach((b, idx) => {
      const tr = document.createElement('tr');
      [new Date(b.when).toLocaleString(), `${b.modules.length} modules${b.vin ? ` · VIN ${b.vin}` : ''}`].forEach((c) => {
        const td = document.createElement('td'); td.textContent = c; tr.appendChild(td);
      });
      const td = document.createElement('td');
      const cmp = document.createElement('button');
      cmp.textContent = 'Compare with current scan';
      cmp.disabled = !scan;
      cmp.addEventListener('click', () => showDiff(b));
      const dl = document.createElement('button');
      dl.textContent = 'Download';
      dl.addEventListener('click', () => download(b));
      const del = document.createElement('button');
      del.textContent = 'Delete';
      del.addEventListener('click', () => {
        if (!confirm('Delete this saved backup from the browser? (Downloaded copies are not affected.)')) return;
        list.splice(idx, 1); localStorage.setItem(STORE, JSON.stringify(list)); renderBackups();
      });
      td.append(cmp, dl, del);
      tr.appendChild(td);
      body.appendChild(tr);
    });
  }

  function showDiff(b) {
    const box = $('mod-diff');
    box.hidden = false;
    box.innerHTML = '';
    const d = diffBackups(b, scan);
    const h = document.createElement('h3');
    h.textContent = `Changes since the backup of ${new Date(b.when).toLocaleString()}`;
    box.appendChild(h);
    if (!d.length) {
      const p = document.createElement('p'); p.className = 'cyl-note good'; p.textContent = 'No differences: every module\'s identification and coding match the backup.';
      box.appendChild(p);
      return;
    }
    const t = document.createElement('table');
    t.className = 'data mono';
    t.innerHTML = '<thead><tr><th>Module</th><th>What</th><th>In backup</th><th>Now</th></tr></thead>';
    const tb = document.createElement('tbody');
    for (const x of d) {
      const tr = document.createElement('tr');
      let before = x.before; let after = x.after;
      if (x.field === 'coding') {
        const bytes = codingByteDiff(x.before, x.after);
        before = bytes.map((y) => `byte ${y.byte}: ${y.before}`).join(', ');
        after = bytes.map((y) => `byte ${y.byte}: ${y.after}`).join(', ');
      }
      [x.addr, ID_DIDS.find((i) => i.key === x.field)?.label ?? x.field, before, after].forEach((c) => { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); });
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    box.appendChild(t);
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'To undo a coding change, enter the "In backup" value in your coding tool (OBDeleven/VCDS). Car Scan does not write to the car.';
    box.appendChild(p);
  }

  function download(b) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }));
    a.download = `coding-backup-${new Date(b.when).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
    a.click();
  }

  async function runScan() {
    if (running) return;
    running = true;
    ctx.setBusy(true);
    $('mod-scan').disabled = true;
    $('mod-diff').hidden = true;
    const found = [];
    try {
      for (const [i, m] of MODULES.entries()) {
        if (!ctx.connected()) throw new Error('Adapter disconnected.');
        $('mod-progress').textContent = `Asking ${m.addr} ${m.name}… (${i + 1}/${MODULES.length})`;
        await target(m);
        const r = await readModule(m);
        if (r) { found.push(r); scan = { when: Date.now(), vin: ctx.vin(), modules: [...found] }; render(); }
      }
      scan = { when: Date.now(), vin: ctx.vin(), modules: found };
      $('mod-progress').textContent = `${found.length} module${found.length === 1 ? '' : 's'} answered.`;
    } catch (e) {
      ctx.setStatus(`Module scan: ${e.message}`, 'err');
    } finally {
      await restore();
      running = false;
      ctx.setBusy(false);
      $('mod-scan').disabled = false;
      $('mod-save').disabled = !scan?.modules.length;
      render();
      renderBackups();
    }
  }

  function saveBackup() {
    if (!scan) return;
    const list = load();
    list.unshift(scan);
    localStorage.setItem(STORE, JSON.stringify(list.slice(0, 20)));
    renderBackups();
    download(scan);
    ctx.setStatus('Backup saved in this browser and downloaded as a JSON file. Keep the file somewhere safe.', 'ok');
  }

  async function importBackup(file) {
    try {
      const b = JSON.parse(await file.text());
      if (!Array.isArray(b.modules)) throw new Error('Not a Car Scan coding backup');
      const list = load();
      list.unshift(b);
      localStorage.setItem(STORE, JSON.stringify(list.slice(0, 20)));
      renderBackups();
    } catch (e) { ctx.setStatus(`Import failed: ${e.message}`, 'err'); }
  }

  $('mod-scan').addEventListener('click', runScan);
  $('mod-save').addEventListener('click', saveBackup);
  $('mod-import').addEventListener('change', (e) => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ''; });
  render();
  renderBackups();

  return {
    setEnabled(idle) { $('mod-scan').disabled = running || !idle; },
  };
}
