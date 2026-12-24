import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Elm327 } from '../js/elm327.js';

/** Scripted fake transport: replies[cmd] is a string or array of strings (one per call). */
function fake(replies) {
  const t = { sent: [], onData(cb) { this.cb = cb; }, async write(text) {
    const cmd = text.trim();
    this.sent.push(cmd);
    let r = replies[cmd];
    if (Array.isArray(r)) r = r.length > 1 ? r.shift() : r[0];
    if (r === undefined) r = 'OK';
    if (r !== null) setTimeout(() => this.cb(`${r}\r\r>`), 1);
  } };
  return t;
}

test('drops echoed command lines', async () => {
  const t = fake({ '010C': '010C\r7E8 04 41 0C 0C 30' });
  const elm = new Elm327(t);
  const r = await elm.send('010C');
  assert.ok(!/^010C$/m.test(r));
  assert.match(r, /7E8 04 41 0C/);
});

test('retries once after BUFFER FULL', async () => {
  const events = [];
  const t = fake({ '0902': ['BUFFER FULL', '7E8 04 49 02 01 41'] });
  const elm = new Elm327(t, { onEvent: (e) => events.push(e) });
  const r = await elm.send('0902');
  assert.match(r, /49 02/);
  assert.deepEqual(events, ['retry']);
  assert.equal(t.sent.filter((c) => c === '0902').length, 2);
});

test('re-applies settings after an unsolicited reset', async () => {
  const events = [];
  const t = fake({ '010C': ['LV RESET\rELM327 v2.2', '7E8 04 41 0C 0C 30'] });
  const elm = new Elm327(t, { onEvent: (e) => events.push(e) });
  const r = await elm.send('010C');
  assert.match(r, /41 0C/);
  assert.ok(events.includes('reset'));
  for (const c of ['ATE0', 'ATH1', 'ATSP6']) assert.ok(t.sent.includes(c), `${c} re-sent`);
});

test('reports a stall after 3 timeouts and recovery after', async () => {
  const events = [];
  const t = fake({ '010C': null, '0100': '7E8 06 41 00 BE 3F A8 13' });
  const elm = new Elm327(t, { onEvent: (e) => events.push(e) });
  for (let i = 0; i < 3; i++) await assert.rejects(elm.send('010C', 20));
  assert.ok(events.includes('stall'));
  await elm.send('0100');
  assert.ok(events.includes('recovered'));
});

test('ATI version banner is not mistaken for an unsolicited reset', async () => {
  const events = [];
  const t = fake({ ATI: 'ELM327 v2.2' });
  const elm = new Elm327(t, { onEvent: (e) => events.push(e) });
  assert.match(await elm.send('ATI'), /ELM327 v2\.2/);
  assert.deepEqual(events, []);
  assert.deepEqual(t.sent, ['ATI']);
});

test('a late reply to a timed-out command does not answer the next command', async () => {
  const t = { sent: [], onData(cb) { this.cb = cb; }, async write(text) {
    const cmd = text.trim();
    this.sent.push(cmd);
    if (cmd === '0902') setTimeout(() => this.cb('7E8 04 49 02 01 41\r\r>'), 60); // arrives after the timeout
    if (cmd === '010C') setTimeout(() => this.cb('7E8 04 41 0C 0C 30\r\r>'), 80);
  } };
  const elm = new Elm327(t);
  await assert.rejects(elm.send('0902', 20));
  assert.match(await elm.send('010C'), /41 0C/);
});
