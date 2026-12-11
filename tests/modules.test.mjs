import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffBackups, codingByteDiff, MODULES, ID_DIDS } from '../js/modules.js';

test('module table is well formed', () => {
  for (const m of MODULES) {
    assert.match(m.req, /^[0-9A-F]{3}$/);
    assert.match(m.res, /^[0-9A-F]{3}$/);
  }
  assert.equal(new Set(MODULES.map((m) => m.addr)).size, MODULES.length);
  assert.ok(ID_DIDS.some((d) => d.did === '0600'));
});

test('coding byte diff', () => {
  assert.deepEqual(codingByteDiff('3F 3A 1A', '3F 3B 1A'), [{ byte: 1, before: '3A', after: '3B' }]);
  assert.deepEqual(codingByteDiff('01 02', '01 02 03'), [{ byte: 2, before: '--', after: '03' }]);
});

test('backup diff finds coding, software and module changes', () => {
  const a = { modules: [{ addr: '09', systemName: 'BCM', coding: '3F 3A', software: '0249' }, { addr: '17', coding: '23' }] };
  const b = { modules: [{ addr: '09', systemName: 'BCM', coding: '3F 3B', software: '0250' }, { addr: '44', systemName: 'EPS' }] };
  const d = diffBackups(a, b);
  assert.ok(d.some((x) => x.addr === '09' && x.field === 'coding'));
  assert.ok(d.some((x) => x.addr === '09' && x.field === 'software'));
  assert.ok(d.some((x) => x.addr === '17' && x.after === '(no answer)'));
  assert.ok(d.some((x) => x.addr === '44' && x.before === '(absent)'));
  assert.equal(diffBackups(a, a).length, 0);
});
