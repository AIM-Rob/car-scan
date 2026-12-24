import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BleTransport } from '../js/transport.js';
import { Elm327 } from '../js/elm327.js';
import { explainConnectError } from '../js/connerr.js';

const uuid = (s) => `0000${s}-0000-1000-8000-00805f9b34fb`;

/** A fake Veepeak-style BLE adapter: service FFF0, notify FFF1, write FFF2 (write + writeWithoutResponse). */
function fakeBluetooth({ failConnects = 1, dropWithoutResponse = false, extraService = true } = {}) {
  const sent = [];
  let connectCalls = 0;
  const notify = new EventTarget();
  Object.assign(notify, {
    uuid: uuid('fff1'), properties: { notify: true },
    async startNotifications() {}, async stopNotifications() {},
  });
  const reply = (text) => setTimeout(() => {
    const e = new Event('characteristicvaluechanged');
    Object.defineProperty(e, 'target', { value: { value: new DataView(new TextEncoder().encode(text).buffer) } });
    notify.dispatchEvent(e);
  }, 2);
  const answer = (cmd) => {
    if (cmd === 'ATZ') return null; // simulate: hard reset drops the BLE link (adapter goes silent)
    if (cmd === 'ATI') return 'ELM327 v2.2\r\r>';
    if (cmd === 'ATRV') return '12.6V\r\r>';
    if (cmd === '') return '\r>';
    return 'OK\r\r>';
  };
  let line = '';
  const handle = (bytes, withResponse) => {
    if (dropWithoutResponse && !withResponse) return; // adapter ignores write-without-response
    line += new TextDecoder().decode(bytes);
    if (line.endsWith('\r')) { const cmd = line.trim(); sent.push(cmd); line = ''; const r = answer(cmd); if (r) reply(r); }
  };
  const write = {
    uuid: uuid('fff2'), properties: { write: true, writeWithoutResponse: true },
    async writeValueWithResponse(b) { handle(b, true); },
    async writeValueWithoutResponse(b) { handle(b, false); },
  };
  const other = { uuid: uuid('180a'), async getCharacteristics() { return [{ uuid: uuid('2a29'), properties: { read: true } }]; } };
  const svc = { uuid: uuid('fff0'), async getCharacteristics() { return [notify, write]; } };
  const device = new EventTarget();
  Object.assign(device, {
    name: 'VEEPEAK',
    gatt: {
      connected: false,
      async connect() {
        connectCalls++;
        if (connectCalls <= failConnects) throw Object.assign(new Error('Connection failed for unknown reason.'), { name: 'NetworkError' });
        this.connected = true;
        return { getPrimaryServices: async () => (extraService ? [other, svc] : [svc]) };
      },
      disconnect() { this.connected = false; },
    },
  });
  return { bt: { async requestDevice() { return device; }, async getAvailability() { return true; } }, sent, calls: () => connectCalls };
}

function withNavigator(bt, fn) {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { bluetooth: bt }, configurable: true });
  return fn().finally(() => { if (had) Object.defineProperty(globalThis, 'navigator', had); });
}

test('BLE: retries a failed first GATT connect and picks FFF1/FFF2 with response', async () => {
  const f = fakeBluetooth({ failConnects: 2 });
  const log = [];
  await withNavigator(f.bt, async () => {
    const t = new BleTransport({ log: (l) => log.push(l) });
    await t.connect();
    assert.equal(f.calls(), 3);
    assert.equal(t.notifyChar.uuid, uuid('fff1'));
    assert.equal(t.writeChar.uuid, uuid('fff2'));
    assert.equal(t.withResponse, true);
    assert.ok(log.some((l) => /attempt 1 failed/.test(l)));
    assert.ok(log.some((l) => /FFF0: FFF1\[notify\] FFF2\[write,writeWithoutResponse\]/.test(l)));
  });
});

test('BLE: soft init (no ATZ) works where a hard reset would drop the link', async () => {
  const f = fakeBluetooth({ failConnects: 0 });
  await withNavigator(f.bt, async () => {
    const t = new BleTransport();
    await t.connect();
    const elm = new Elm327(t);
    const info = await elm.init(() => {}, { soft: true });
    assert.match(info.version, /ELM327 v2.2/);
    assert.ok(!f.sent.includes('ATZ'));
    assert.ok(f.sent.includes('ATD') && f.sent.includes('ATH1'));
  });
});

test('BLE: gives up after 3 failed connects with a NetworkError', async () => {
  const f = fakeBluetooth({ failConnects: 5 });
  await withNavigator(f.bt, async () => {
    const t = new BleTransport();
    await assert.rejects(t.connect(), /Connection failed/);
    assert.equal(t.stage, 'connect');
  });
});

test('BLE: no Web Bluetooth gives a browser error', async () => {
  await withNavigator(undefined, async () => {
    const t = new BleTransport();
    await assert.rejects(t.connect(), /not available in this browser/);
    assert.equal(t.stage, 'browser');
  });
});

test('error explanations', () => {
  const ble = explainConnectError(Object.assign(new Error('Connection failed for unknown reason.'), { name: 'NetworkError' }), 'connect', 'ble');
  assert.match(ble.title, /couldn't connect/);
  assert.ok(ble.steps.some((s) => /Unpair/.test(s)));
  assert.ok(ble.steps.some((s) => /Close any other OBD app/.test(s)));
  assert.match(explainConnectError(new Error('Web Bluetooth is not available in this browser'), 'browser').title, /can't use Bluetooth/);
  assert.match(explainConnectError(Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' }), 'choose').title, /No adapter was chosen/);
  assert.match(explainConnectError(new Error('Timeout waiting for reply to "ATI"'), 'init', 'ble').title, /didn't answer/);
  assert.match(explainConnectError(Object.assign(new Error('GATT Server is disconnected.'), { name: 'NetworkError' }), 'services', 'ble').title, /link dropped/);
  assert.match(explainConnectError(Object.assign(new Error('x'), { name: 'SecurityError' }), 'choose').title, /blocked/);
});

test('Bluetooth switched off is not reported as an unsupported browser', () => {
  const off = Object.assign(new Error('Bluetooth adapter not available (is Bluetooth switched on?)'), { name: 'NotFoundError' });
  assert.match(explainConnectError(off, 'browser', 'ble').title, /Bluetooth isn't available/);
  const chrome = Object.assign(new Error('Bluetooth adapter not available.'), { name: 'NotFoundError' });
  assert.match(explainConnectError(chrome, 'choose', 'ble').title, /Bluetooth isn't available/);
});
