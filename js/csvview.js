// Open an exported CSV (live data or measuring values) and chart it for review.

/** RFC 4180-ish CSV parser (quotes, escaped quotes, CRLF). Returns array of rows. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') q = false; else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Split "Engine RPM (rpm)" into { title: 'Engine RPM', unit: 'rpm' }. */
export function splitUnit(name) {
  const m = name.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  return m ? { title: m[1], unit: m[2] } : { title: name, unit: '' };
}

/**
 * Turn CSV rows into chartable columns.
 * Time comes from "t_s" if present, otherwise "time_iso" relative to the first row.
 * Returns { duration, columns: [{ name, title, unit, points: [[t, v]] }] } — only mostly-numeric columns.
 */
export function csvToSeries(rows) {
  if (rows.length < 2) throw new Error('The file has no data rows.');
  const [header, ...data] = rows;
  const iT = header.indexOf('t_s');
  const iIso = header.indexOf('time_iso');
  if (iT < 0 && iIso < 0) throw new Error('No time column (expected "time_iso" or "t_s"). Is this a Car Scan export?');
  const t0 = iIso >= 0 ? Date.parse(data[0][iIso]) : 0;
  const times = data.map((r) => (iT >= 0 ? Number(r[iT]) : (Date.parse(r[iIso]) - t0) / 1000));
  const columns = [];
  header.forEach((name, c) => {
    if (c === iT || c === iIso) return;
    const points = [];
    let numeric = 0; let filled = 0;
    data.forEach((r, i) => {
      if (r[c] == null || r[c] === '') return;
      filled++;
      const v = Number(r[c]);
      if (Number.isFinite(v) && Number.isFinite(times[i])) { numeric++; points.push([times[i], v]); }
    });
    if (filled && numeric / filled >= 0.8 && points.length) columns.push({ name, ...splitUnit(name), points });
  });
  if (!columns.length) throw new Error('No numeric columns to chart.');
  const duration = Math.max(1, ...columns.map((col) => col.points[col.points.length - 1][0]));
  return { duration, columns };
}

/** Symptom markers from an exported CSV: rows whose "marker" column is filled. Returns [{ t, label }]. */
export function markersFromCsv(rows) {
  const [header, ...data] = rows;
  const iM = header.indexOf('marker');
  if (iM < 0) return [];
  const iT = header.indexOf('t_s');
  const iIso = header.indexOf('time_iso');
  const t0 = iIso >= 0 && data[0] ? Date.parse(data[0][iIso]) : 0;
  return data.filter((r) => r[iM]).map((r) => ({ t: iT >= 0 ? Number(r[iT]) : (Date.parse(r[iIso]) - t0) / 1000, label: r[iM] }));
}
