import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, csvToSeries, splitUnit } from '../js/csvview.js';

test('parse quoted CSV', () => {
  assert.deepEqual(parseCsv('a,"b ""x"", c",d\r\n1,2,3\n'), [['a', 'b "x", c', 'd'], ['1', '2', '3']]);
});

test('unit split', () => {
  assert.deepEqual(splitUnit('Engine RPM (rpm)'), { title: 'Engine RPM', unit: 'rpm' });
  assert.deepEqual(splitUnit('Injection qty deviation cyl 3 (mg/str?)'), { title: 'Injection qty deviation cyl 3', unit: 'mg/str?' });
  assert.deepEqual(splitUnit('VIN'), { title: 'VIN', unit: '' });
});

test('live-data export round trip', () => {
  const csv = 'time_iso,t_s,Engine RPM (rpm),Fuel system status ()\n'
    + '2026-12-11T10:00:00.000Z,0.000,780,2\n2026-12-11T10:00:00.500Z,0.500,800,2\n2026-12-11T10:00:01.000Z,1.000,,2\n';
  const { duration, columns } = csvToSeries(parseCsv(csv));
  assert.equal(duration, 1);
  assert.deepEqual(columns[0].points, [[0, 780], [0.5, 800]]);
  assert.equal(columns[0].unit, 'rpm');
});

test('measuring export with ISO time only, text column skipped', () => {
  const csv = 'time_iso,VIN,Injection qty deviation cyl 1 (mg/str?)\n'
    + '2026-12-11T10:00:00.000Z,WVW,0.12\n2026-12-11T10:00:02.000Z,WVW,0.2\n';
  const { columns } = csvToSeries(parseCsv(csv));
  assert.equal(columns.length, 1);
  assert.deepEqual(columns[0].points, [[0, 0.12], [2, 0.2]]);
});

test('rejects foreign files', () => {
  assert.throws(() => csvToSeries(parseCsv('a,b\n1,2\n')), /time column/);
});
