// First-connection self-test: what works with THIS adapter on THIS car, as a shareable report.
import { hex, parseResponse, decodeSupported, decodeMultiPid } from './obd.js';
import { parseReadDid, decodeDid } from './uds.js';
import { parseUdsDtcs, READ_DTCS } from './vwdtc.js';
import { MODULES, targetModule, restoreDefault } from './modules.js';

const INJ_DIDS = [['10FF', 1], ['1105', 2], ['1100', 3], ['1104', 4]];
const EXTRA_DIDS = [['1139', 'Mean injection quantity'], ['121E', 'Rail pressure specified'], ['121F', 'Rail pressure deviation'],
  ['2046', 'Alt. deviation cyl 1'], ['2047', 'Alt. deviation cyl 2'], ['2048', 'Alt. deviation cyl 3'], ['2049', 'Alt. deviation cyl 4']];

/**
 * Turn check results into "what will work" lines.
 * checks: { [id]: { status: 'pass'|'warn'|'fail'|'skip', detail } }
 */
export function summariseSelfTest(checks) {
  const ok = (id) => checks[id]?.status === 'pass';
  const some = (id) => ['pass', 'warn'].includes(checks[id]?.status);
  const lines = [
    ['Fault codes (generic OBD) & freeze frame', ok('obd')],
    ['Live data logging', ok('obd'), checks.speed?.status === 'warn' ? 'slow adapter: expect fewer samples per second' : ''],
    ['VW fault memory (all modules) & clearing', ok('vwdtc') && some('modules')],
    ['Per-cylinder injection deviation (Diagnose tests)', ok('injdids'), checks.injdids?.status === 'warn' ? 'only some cylinders answered' : ''],
    ['Rail pressure specified vs actual', ok('rail')],
    ['Module list & coding backup', ok('modules')],
  ].map(([what, works, note = '']) => ({ what, works: !!works, note }));
  const fails = Object.values(checks).filter((c) => c.status === 'fail').length;
  const verdict = !ok('obd') ? 'The adapter could not talk to the car. Check ignition on, adapter seated, and try reconnecting.'
    : fails ? `Basic diagnostics work. ${fails} check(s) failed; see below.`
      : 'Everything the app needs works with this adapter and car.';
  return { verdict, lines };
}

/** Plain-text report for pasting into a message. */
export function reportText(meta, checks, order) {
  const s = summariseSelfTest(checks);
  const icon = { pass: '✓', warn: '!', fail: '✗', skip: '–' };
  const out = [`Car Scan self-test · ${new Date(meta.when).toISOString()}${meta.version ? ` · app ${meta.version}` : ''}`, `Adapter: ${meta.adapter} · Transport: ${meta.transport}`, '', s.verdict, ''];
  for (const l of s.lines) out.push(`${l.works ? '✓' : '✗'} ${l.what}${l.note ? ` (${l.note})` : ''}`);
  out.push('', 'Checks:');
  for (const [id, label] of order) { const c = checks[id]; if (c) out.push(`${icon[c.status]} ${label}: ${c.detail}`); }
  return out.join('\n');
}

export function initSelfTest(ctx) {
  const $ = (id) => document.getElementById(id);
  const ORDER = [
    ['adapter', 'Adapter identity'], ['voltage', 'Battery voltage'], ['protocol', 'CAN protocol'],
    ['obd', 'OBD-II communication'], ['format', 'Reply format (headers/spaces)'], ['speed', 'Response speed'],
    ['batch', 'Batched PID requests'], ['vin', 'VIN'], ['uds', 'Engine ECU (VW diagnostics)'],
    ['injdids', 'Per-cylinder injection deviation'], ['extra', 'Other injector/rail values'], ['rail', 'Rail pressure'],
    ['vwdtc', 'Engine VW fault memory'], ['fc', 'Flow-control commands'], ['modules', 'Other modules (BCM)'],
  ];
  let checks = {};
  let meta = null;
  let running = false;

  const set = (id, status, detail) => { checks[id] = { status, detail }; render(); };
  const time = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };

  function render() {
    const body = $('st-body');
    body.innerHTML = '';
    for (const [id, label] of ORDER) {
      const c = checks[id];
      const tr = document.createElement('tr');
      tr.className = c ? `st-${c.status}` : '';
      const icon = { pass: '✓', warn: '!', fail: '✗', skip: '–', running: '…' }[c?.status] ?? '';
      [icon, label, c?.detail ?? ''].forEach((t, i) => { const td = document.createElement('td'); td.textContent = t; if (!i) td.className = 'st-icon'; tr.appendChild(td); });
      body.appendChild(tr);
    }
    const sum = $('st-summary');
    sum.innerHTML = '';
    if (!meta || running) return;
    const s = summariseSelfTest(checks);
    const p = document.createElement('p'); p.className = 'dx-headline'; p.textContent = s.verdict; sum.appendChild(p);
    const ul = document.createElement('ul'); ul.className = 'notes';
    for (const l of s.lines) { const li = document.createElement('li'); li.className = l.works ? 'good' : 'warning'; li.textContent = `${l.what}${l.note ? ` (${l.note})` : ''}`; ul.appendChild(li); }
    sum.appendChild(ul);
  }

  async function run() {
    if (running) return;
    running = true; checks = {}; meta = null;
    ctx.setBusy(true);
    $('st-run').disabled = true;
    const elm = ctx.elm();
    const send = (c, t, h) => elm.send(c, t, h);
    try {
      // Adapter
      const ati = (await send('ATI')).trim();
      const desc = (await send('AT@1').catch(() => '')).trim();
      const sti = (await send('STI').catch(() => '?')).trim();
      const stn = sti && !/\?/.test(sti) ? ` · STN: ${sti}` : '';
      set('adapter', 'pass', `${ati}${desc && desc !== '?' ? ` · ${desc}` : ''}${stn}`);
      const rv = (await send('ATRV')).trim();
      const v = parseFloat(rv);
      set('voltage', !Number.isFinite(v) ? 'warn' : v < 11.8 ? 'warn' : 'pass',
        !Number.isFinite(v) ? `Adapter reported "${rv}"` : v < 11.8 ? `${v} V: battery low. A weak battery can upset cold starts and reset the adapter while cranking.` : `${v} V${v > 13.2 ? ' (engine running / charging)' : ' (engine off)'}`);
      const dp = (await send('ATDPN')).trim();
      set('protocol', /6$/.test(dp) ? 'pass' : 'warn', /6$/.test(dp) ? 'ISO 15765-4 CAN 11-bit 500 kbaud (correct for a Golf Mk7)' : `Protocol ${dp}: expected 6`);

      // OBD
      const [raw0100, ms0100] = await time(() => send('0100', 6000, '7DF'));
      const r0 = parseResponse(raw0100);
      const m0 = r0.messages.find((m) => m.data[0] === 0x41 && m.data[1] === 0x00);
      if (!m0) {
        set('obd', 'fail', `No answer to a basic OBD request (${r0.notes.join(' ') || 'nothing'}). Ignition on? Adapter fully pushed in?`);
        throw new Error('stop');
      }
      const ecus = [...new Set(r0.messages.filter((m) => m.data[0] === 0x41).map((m) => m.ecu ?? '?'))];
      set('obd', 'pass', `${decodeSupported(0, m0.data.slice(2)).length} PIDs in the first range · ECUs answering: ${ecus.join(', ')} · ${ms0100.toFixed(0)} ms`);
      set('format', /7E8 [0-9A-F]{2} /i.test(raw0100) ? 'pass' : 'warn', /7E8 [0-9A-F]{2} /i.test(raw0100) ? 'Headers and spaces on, as expected' : 'The adapter ignores the headers/spaces settings. The app copes, but can\'t always tell which module replied.');
      const times = [];
      for (let i = 0; i < 8; i++) { const [, ms] = await time(() => send('010C', 3000, '7DF')); times.push(ms); }
      times.sort((a, b) => a - b);
      const med = times[times.length >> 1];
      set('speed', med < 200 ? 'pass' : 'warn', `${med.toFixed(0)} ms per request (median of 8)${med >= 200 ? ': slow. Bluetooth adapters are usually 60–150 ms.' : ''}`);
      const multi = decodeMultiPid(parseResponse(await send('010C0D05', 3000, '7DF')).messages);
      set('batch', multi?.size >= 2 ? 'pass' : 'warn', multi?.size >= 2 ? `ECU answers ${multi.size} PIDs per request: faster logging` : 'ECU or adapter answers one PID per request (the app switches automatically)');
      const v9 = parseResponse(await send('0902', 6000, '7DF')).messages.find((m) => m.data[0] === 0x49);
      set('vin', v9 ? 'pass' : 'warn', v9 ? String.fromCharCode(...v9.data.slice(3).filter((b) => b >= 0x20 && b < 0x7f)) : 'No VIN reply (not essential)');

      // Engine UDS
      const pn = parseReadDid(parseResponse(await send('22F187', 3000, '7E0')).messages, 'F187', '7E8');
      if (!pn?.ok) {
        set('uds', 'fail', `Engine ECU didn't answer a VW identification request (${pn?.text ?? 'no reply'}). Per-cylinder values and VW fault memory won't work.`);
      } else {
        const sw = parseReadDid(parseResponse(await send('22F189', 3000, '7E0')).messages, 'F189', '7E8');
        set('uds', 'pass', `Part ${decodeDid(pn.data, { type: 'ascii' }).text}${sw?.ok ? ` · software ${decodeDid(sw.data, { type: 'ascii' }).text}` : ''}`);
      }

      // Injector DIDs
      const inj = [];
      for (const [did, cyl] of INJ_DIDS) {
        const r = parseReadDid(parseResponse(await send(`22${did}`, 2000, '7E0')).messages, did, '7E8');
        inj.push(r?.ok ? `cyl ${cyl} ${decodeDid(r.data, { type: 's16', factor: 0.01 }).values[0].toFixed(2)}` : null);
      }
      const n = inj.filter(Boolean).length;
      set('injdids', n === 4 ? 'pass' : n ? 'warn' : 'fail', n ? `${n}/4 answered: ${inj.filter(Boolean).join(', ')} (DIDs 10FF/1105/1100/1104)` : 'None of the OBDb candidate DIDs answered. Use the DID scanner on the Per-cylinder tab to find this ECU\'s values.');
      const extra = [];
      for (const [did, label] of EXTRA_DIDS) {
        const r = parseReadDid(parseResponse(await send(`22${did}`, 2000, '7E0')).messages, did, '7E8');
        extra.push(`${label} (${did}) ${r?.ok ? '✓' : '✗'}`);
      }
      set('extra', extra.some((e) => e.endsWith('✓')) ? 'pass' : 'warn', extra.join(' · '));
      const sup = ctx.supported();
      const has6d = sup?.has(0x6d);
      const has23 = !sup || sup.has(0x23);
      const r121e = extra.find((e) => e.includes('121E'))?.endsWith('✓');
      set('rail', has6d || (has23 && r121e) ? 'pass' : has23 ? 'warn' : 'fail',
        has6d ? 'Standard PID 6D: commanded and actual' : has23 && r121e ? 'Actual from PID 23, specified from DID 121E' : has23 ? 'Actual only (PID 23); no specified value' : 'No rail pressure available');

      // VW fault memory
      const vw = parseUdsDtcs(parseResponse(await send(READ_DTCS, 4000, '7E0')).messages, '7E8');
      set('vwdtc', vw?.ok ? 'pass' : 'fail', vw?.ok ? `${vw.dtcs.length} fault(s) in the engine's VW memory${vw.dtcs.length ? `: ${vw.dtcs.map((d) => `${d.full} ${d.state.toLowerCase()}`).join(', ')}` : ''}` : `Not available (${vw?.text ?? 'no reply'})`);

      // Flow control + another module
      const fc = (await send('ATFCSH710')).trim();
      await send('ATFCSM0');
      set('fc', /OK/i.test(fc) ? 'pass' : 'warn', /OK/i.test(fc) ? 'Adapter supports custom flow control (needed for long replies from other modules)' : `Adapter answered "${fc}": long replies from modules other than the engine may be cut off`);
      const bcm = MODULES.find((m) => m.addr === '09');
      try {
        await targetModule(elm, bcm);
        const r = parseReadDid(parseResponse(await send('22F187', 3000, bcm.req)).messages, 'F187', bcm.res);
        set('modules', r?.ok ? 'pass' : 'warn', r?.ok ? `Central electrics answered: ${decodeDid(r.data, { type: 'ascii' }).text} (multi-frame reply OK)` : `Central electrics didn't answer (${r?.text ?? 'no reply'})`);
      } finally {
        await restoreDefault(elm);
      }
    } catch (e) {
      if (e.message !== 'stop') ctx.setStatus(`Self-test: ${e.message}`, 'err');
      for (const [id] of ORDER) if (!checks[id]) checks[id] = { status: 'skip', detail: 'Not run' };
    } finally {
      meta = { when: Date.now(), adapter: checks.adapter?.detail ?? '?', transport: ctx.transportLabel(), version: ctx.version?.() };
      ctx.saveSelfTest({ meta, checks, text: reportText(meta, checks, ORDER) });
      running = false;
      ctx.setBusy(false);
      $('st-run').disabled = false;
      $('st-copy').disabled = false;
      render();
    }
  }

  $('st-run').addEventListener('click', run);
  $('st-copy').addEventListener('click', async () => {
    const text = reportText(meta, checks, ORDER);
    try { await navigator.clipboard.writeText(text); ctx.setStatus('Self-test report copied. Paste it into a message.', 'ok'); } catch {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      a.download = 'car-scan-self-test.txt';
      a.click();
    }
  });
  render();
  return { setEnabled(idle) { $('st-run').disabled = running || !idle; } };
}
