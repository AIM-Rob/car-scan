import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, access } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

test('service worker precaches every app module and the files it lists exist', async () => {
  const sw = await readFile(new URL('sw.js', root), 'utf8');
  const shell = [...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const f of await readdir(new URL('js/', root))) assert.ok(shell.includes(`js/${f}`), `js/${f} missing from sw.js SHELL`);
  for (const f of shell.filter((x) => x !== './')) await access(new URL(f, root));
});

test('deploy workflow ships everything the service worker caches', async () => {
  const wf = await readFile(new URL('.github/workflows/pages.yml', root), 'utf8');
  const cp = wf.match(/cp -r ([^\n]+) _site\//)[1].split(/\s+/);
  const sw = await readFile(new URL('sw.js', root), 'utf8');
  const tops = new Set([...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1].split('/')[0]).filter((x) => x !== '.' && x !== './'));
  for (const t of tops) assert.ok(cp.includes(t), `${t} not copied by pages.yml`);
});
