import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBuild, formatBuild, isNewer } from '../js/version.js';

test('parse build stamp', () => {
  assert.deepEqual(parseBuild('a1b2c3d4e5 2026-12-24T10:42Z'), { commit: 'a1b2c3d', built: '2026-12-24T10:42Z' });
  assert.equal(parseBuild('__BUILD__'), null);
  assert.equal(parseBuild(''), null);
});

test('format', () => {
  assert.match(formatBuild({ commit: 'a1b2c3d', built: '2026-12-24T10:42Z' }, 'en-GB'), /24 Dec 2026.*a1b2c3d/);
  assert.equal(formatBuild(null), 'Development build');
});

test('newer build detection', () => {
  const mine = { commit: 'aaaaaaa', built: '2026-12-24T10:00Z' };
  assert.equal(isNewer(mine, { commit: 'bbbbbbb', built: '2026-12-24T11:00Z' }), true);
  assert.equal(isNewer(mine, { commit: 'aaaaaaa', built: '2026-12-24T10:00Z' }), false);
  assert.equal(isNewer(mine, { commit: 'ccccccc', built: '2026-12-23T09:00Z' }), false); // older deploy (e.g. cached version.json)
  assert.equal(isNewer(null, { commit: 'bbbbbbb', built: '2026-12-24T11:00Z' }), false); // dev page
});
