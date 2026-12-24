// Which build is this page, and is a newer one deployed? The deploy workflow stamps the page's
// <meta name="build"> with "<commit> <UTC time>" and writes the same into version.json.

/** "a1b2c3d 2026-12-24T10:42Z" → { commit, built }, or null for an unstamped (local/dev) page. */
export function parseBuild(text) {
  const m = /^([0-9a-f]{7,40})\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)$/i.exec(String(text ?? '').trim());
  return m ? { commit: m[1].slice(0, 7), built: m[2] } : null;
}

/** Human label, in the viewer's local time: "24 Dec 2026, 10:42 · a1b2c3d". */
export function formatBuild(b, locale = undefined) {
  if (!b) return 'Development build';
  const d = new Date(b.built.replace(/Z$/, ':00Z'));
  const when = Number.isNaN(d.getTime()) ? b.built : d.toLocaleString(locale, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `${when} · ${b.commit}`;
}

/** True when the deployed build differs from (and isn't older than) the one this page came from. */
export function isNewer(mine, latest) {
  if (!mine || !latest) return false;
  return latest.commit !== mine.commit && latest.built >= mine.built;
}
