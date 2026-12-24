// VW fault memory auto-scan across modules (UDS 0x19) with per-module clear (0x14) + re-check.
import { parseResponse } from './obd.js';
import { MODULES, targetModule, restoreDefault } from './modules.js';
import { READ_DTCS, CLEAR_DTCS, parseUdsDtcs, parseClear, dtcRecordRequest, parseDtcRecord } from './vwdtc.js';
import { hex } from './obd.js';
import { compareAfterClear } from './diagnose.js';

/** Engine ECU only (7E0 → 7E8). The adapter's default flow control already suits 7E0/7E8. */
export async function readEngineVwDtcs(elm) {
  return parseUdsDtcs(parseResponse(await elm.send(READ_DTCS, 4000, '7E0')).messages, '7E8');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function initFaultScan(ctx) {
  const $ = (id) => document.getElementById(id);
  let results = []; // [{ m, res: {ok, dtcs}|{ok:false,text}, note? }]
  let running = false;

  function el(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }

  function render() {
    const body = $('vw-body');
    body.innerHTML = '';
    if (!results.length) { body.innerHTML = '<tr><td colspan="5" class="muted">Not scanned yet.</td></tr>'; $('vw-clear-all').disabled = true; return; }
    let faults = 0; let active = 0;
    for (const r of results) {
      const name = `${r.m.addr} ${r.m.name}`;
      if (!r.res.ok) {
        const tr = el('tr'); tr.append(el('td', name), el('td', '–'), el('td', `Couldn't read: ${r.res.text}`, 'muted'), el('td', ''), el('td', ''));
        body.append(tr); continue;
      }
      if (!r.res.dtcs.length) {
        const tr = el('tr'); tr.append(el('td', name), el('td', '–'), el('td', 'No faults', 'muted'), el('td', ''), el('td', ''));
        if (r.note) tr.children[2].textContent = r.note;
        body.append(tr); continue;
      }
      r.res.dtcs.forEach((d, i) => {
        faults++; if (d.active) active++;
        const tr = el('tr', null, d.active ? 'vw-active' : '');
        tr.append(el('td', i === 0 ? name : ''), el('td', d.full, 'mono'), el('td', d.desc || 'Look this code up for VW (OBDeleven/VCDS show the full text)'), el('td', `${d.state}${d.warningLamp ? ' · warning lamp' : ''}`));
        const td = el('td');
        const det = el('button', 'Details');
        det.disabled = running || !ctx.idle();
        det.addEventListener('click', () => details(r, d));
        td.append(det);
        if (i === 0) {
          const b = el('button', 'Clear & re-check…', 'danger');
          b.disabled = running || !ctx.idle();
          b.addEventListener('click', () => clearModules([r]));
          td.append(b);
        }
        tr.append(td);
        body.append(tr);
        if (d.details) {
          const dr = el('tr', null, 'vw-details');
          const dtd = el('td', null, 'mono');
          dtd.colSpan = 5;
          dtd.append(el('div', `${d.full}: ${d.details.join(' · ')}`));
          dtd.append(el('div', 'Raw bytes as stored by the module. VW doesn\'t publish this record layout (it usually holds an occurrence counter, mileage and time), so Car Scan doesn\'t guess. Compare with VCDS/OBDeleven, or send them with a debug bundle.', 'muted'));
          dr.append(dtd);
          body.append(dr);
        }
      });
      if (r.note) { const tr = el('tr'); const td = el('td', r.note, 'cyl-note'); td.colSpan = 5; tr.append(td); body.append(tr); }
    }
    $('vw-summary').textContent = `${results.length} module${results.length === 1 ? '' : 's'} answered · ${faults} fault${faults === 1 ? '' : 's'}${faults ? ` (${active} active now)` : ''}`;
    $('vw-clear-all').disabled = running || !faults || !ctx.idle();
  }

  async function scan() {
    if (running) return;
    running = true;
    ctx.setBusy(true);
    results = [];
    render();
    try {
      for (const [i, m] of MODULES.entries()) {
        if (!ctx.connected()) throw new Error('Adapter disconnected.');
        $('vw-summary').textContent = `Reading ${m.addr} ${m.name}… (${i + 1}/${MODULES.length})`;
        await targetModule(ctx.elm(), m);
        let res = null;
        try { res = parseUdsDtcs(parseResponse(await ctx.elm().send(READ_DTCS, 3000, m.req)).messages, m.res); } catch {}
        if (res) { results.push({ m, res }); render(); }
      }
    } catch (e) {
      ctx.setStatus(`Fault scan: ${e.message}`, 'err');
    } finally {
      await restoreDefault(ctx.elm());
      running = false;
      ctx.setBusy(false);
      render();
    }
  }

  async function clearOne(r) {
    const elm = ctx.elm();
    await targetModule(elm, r.m);
    let c = parseClear(parseResponse(await elm.send(CLEAR_DTCS, 5000, r.m.req)).messages, r.m.res);
    if (c && !c.ok && [0x7f, 0x7e, 0x11].includes(c.nrc)) {
      // Some modules only accept a clear in the extended diagnostic session.
      await elm.send('1003', 3000, r.m.req);
      c = parseClear(parseResponse(await elm.send(CLEAR_DTCS, 5000, r.m.req)).messages, r.m.res);
      await elm.send('1001', 3000, r.m.req);
    }
    if (!c?.ok) { r.note = `Clear refused: ${c?.text ?? 'no reply'}`; return; }
    await sleep(3000);
    const after = parseUdsDtcs(parseResponse(await elm.send(READ_DTCS, 3000, r.m.req)).messages, r.m.res);
    const before = r.res.dtcs.map((d) => ({ code: d.full }));
    const now = after?.ok ? after.dtcs : [];
    const cmp = compareAfterClear(before, now.map((d) => ({ code: d.full })));
    r.res = after?.ok ? after : { ok: true, dtcs: [] };
    r.note = cmp.returned.length
      ? `Came straight back: ${cmp.returned.join(', ')}. The fault is still active, so clearing won't fix it.`
      : `Cleared ${cmp.cleared.length} code(s); none came straight back. Some only return after the engine has run or a drive.`;
    ctx.logClear({ date: Date.now(), codes: before.map((b) => ({ code: b.code, type: 'VW', desc: '', ecu: r.m.addr })), result: cmp, module: r.m.addr });
  }

  async function clearModules(list) {
    const withFaults = list.filter((r) => r.res.ok && r.res.dtcs.length);
    if (!withFaults.length) return;
    const lines = withFaults.map((r) => `${r.m.addr} ${r.m.name}: ${r.res.dtcs.map((d) => d.full).join(', ')}`).join('\n');
    if (!confirm(`Clear the fault memory of ${withFaults.length} module(s)?\n\n${lines}\n\nThe codes are saved to the clear history first. Engine OFF, ignition ON.`)) return;
    running = true;
    ctx.setBusy(true);
    render();
    try {
      for (const r of withFaults) {
        if (!ctx.connected()) break;
        $('vw-summary').textContent = `Clearing ${r.m.addr} ${r.m.name}…`;
        try { await clearOne(r); } catch (e) { r.note = `Clear failed: ${e.message}`; }
        render();
      }
    } finally {
      await restoreDefault(ctx.elm());
      running = false;
      ctx.setBusy(false);
      render();
      ctx.afterClear?.();
    }
  }

  /** Extended data + snapshot records for one code, shown raw (VW's layout isn't published). */
  async function details(r, d) {
    running = true;
    ctx.setBusy(true);
    const lines = [];
    try {
      await targetModule(ctx.elm(), r.m);
      for (const [sub, name] of [['06', 'Extended data'], ['04', 'Snapshot (freeze frame)']]) {
        const rec = parseDtcRecord(parseResponse(await ctx.elm().send(dtcRecordRequest(d, sub), 3000, r.m.req)).messages, sub, r.m.res);
        lines.push(`${name}: ${rec?.ok ? (rec.raw.length ? rec.raw.map((x) => hex(x)).join(' ') : 'empty') : `not available (${rec?.text ?? 'no reply'})`}`);
      }
    } catch (e) {
      lines.push(`Couldn't read details: ${e.message}`);
    } finally {
      await restoreDefault(ctx.elm());
      running = false;
      ctx.setBusy(false);
    }
    d.details = lines;
    render();
    ctx.setStatus(`Read details for ${d.full}.`, 'ok');
  }

  $('vw-scan').addEventListener('click', scan);
  $('vw-clear-all').addEventListener('click', () => clearModules(results));
  render();

  return {
    setEnabled(idle) { $('vw-scan').disabled = running || !idle; render(); },
  };
}
