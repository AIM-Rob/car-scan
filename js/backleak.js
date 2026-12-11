// Back-leak (return flow) test helper: the owner measures how much diesel each injector
// returns over the same time, types it in, and we compare cylinders. Nothing is sent to the car.

const STORE = 'carscan.backleak';

/**
 * Compare return volumes. One injector returning far more than the others is the classic sign
 * of internal wear. Rule of thumb used here: more than 2× the median of the other injectors
 * (and at least 1 ml more) is flagged. Returns { verdict, level, flagged:number[] (1-based) }.
 */
export function assessBackLeak(values) {
  const v = values.map(Number);
  if (v.some((x) => !Number.isFinite(x) || x < 0)) return { level: 'none', verdict: 'Enter a volume for every injector.', flagged: [] };
  if (v.every((x) => x === 0)) return { level: 'none', verdict: 'All zero. Run the engine for the test time first.', flagged: [] };
  const flagged = [];
  v.forEach((x, i) => {
    const others = v.filter((_, j) => j !== i).sort((a, b) => a - b);
    const med = others[others.length >> 1];
    if (x > med * 2 && x - med >= 1) flagged.push(i + 1);
  });
  if (flagged.length === 1) {
    return { level: 'critical', flagged, verdict: `Injector ${flagged[0]} returns much more than the others. Classic sign of a worn/leaking injector.` };
  }
  if (flagged.length > 1) {
    return { level: 'warning', flagged, verdict: `Injectors ${flagged.join(', ')} return more than the rest. Re-check the test (same time, same bottles), then compare with the per-cylinder deviation values.` };
  }
  const spread = Math.max(...v) - Math.min(...v);
  return { level: 'good', flagged, verdict: `Returns are even (spread ${spread.toFixed(1)} ml). Back-leak doesn't point at a single injector.` };
}

export function initBackLeak(root) {
  const $ = (sel) => root.querySelector(sel);
  const inputs = [...root.querySelectorAll('input[data-cyl]')];
  const load = () => { try { return JSON.parse(localStorage.getItem(STORE)) ?? []; } catch { return []; } };
  let history = load();

  function render() {
    const vals = inputs.map((i) => (i.value === '' ? NaN : Number(i.value)));
    const res = assessBackLeak(vals);
    const max = Math.max(1e-9, ...vals.filter(Number.isFinite));
    const row = $('.bl-bars');
    row.innerHTML = '';
    vals.forEach((v, i) => {
      const cell = document.createElement('div');
      cell.className = `cyl-cell${res.flagged.includes(i + 1) ? ' hot' : ''}`;
      cell.innerHTML = '<span class="cyl-label"></span><span class="cyl-val"></span><div class="cyl-track"><div class="cyl-bar"></div></div>';
      cell.querySelector('.cyl-label').textContent = `Inj ${i + 1}`;
      cell.querySelector('.cyl-val').textContent = Number.isFinite(v) ? `${v} ml` : '–';
      const bar = cell.querySelector('.cyl-bar');
      bar.style.left = '0';
      bar.style.width = `${Number.isFinite(v) ? (v / max) * 100 : 0}%`;
      row.appendChild(cell);
    });
    const note = $('.bl-verdict');
    note.textContent = res.verdict;
    note.className = `bl-verdict cyl-note ${res.level === 'critical' ? 'critical' : res.level === 'warning' ? 'warning' : res.level === 'good' ? 'good' : 'muted'}`;
    $('.bl-save').disabled = res.level === 'none';
    return res;
  }

  function renderHistory() {
    const body = $('.bl-history');
    body.innerHTML = '';
    if (!history.length) { body.innerHTML = '<tr><td colspan="5" class="muted">No saved tests yet.</td></tr>'; return; }
    history.forEach((h, idx) => {
      const tr = document.createElement('tr');
      [new Date(h.date).toLocaleString(), `${h.condition}, ${h.minutes} min`, h.values.map((v) => `${v}`).join(' / ') + ' ml', h.verdict].forEach((c) => {
        const td = document.createElement('td'); td.textContent = c; tr.appendChild(td);
      });
      const td = document.createElement('td');
      const del = document.createElement('button');
      del.textContent = 'Delete';
      del.addEventListener('click', () => { history.splice(idx, 1); localStorage.setItem(STORE, JSON.stringify(history)); renderHistory(); });
      td.appendChild(del);
      tr.appendChild(td);
      body.appendChild(tr);
    });
  }

  inputs.forEach((i) => i.addEventListener('input', render));
  $('.bl-save').addEventListener('click', () => {
    const res = render();
    history.unshift({
      date: Date.now(), condition: $('.bl-condition').value, minutes: Number($('.bl-minutes').value) || 0,
      values: inputs.map((i) => Number(i.value)), verdict: res.verdict,
    });
    localStorage.setItem(STORE, JSON.stringify(history));
    renderHistory();
  });
  render();
  renderHistory();
}
