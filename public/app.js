// Dashboard client. Fetches /api/summary for the current filters and renders it.
// No framework: the page is small, and the API does the arithmetic.

const $ = (id) => document.getElementById(id);
const state = { service: 'all', from: null, to: null, metric: 'p95', search: '' };
let meta = null;
let summary = null;
let issues = [];
let inflight = null;

// ---- formatting --------------------------------------------------------------

const nf = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const fmtDay = (iso) => dayFmt.format(toDate(iso));
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86_400_000) + 1;
const shiftDay = (iso, n) => { const d = toDate(iso); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

function fmtRange(a, b) {
  if (a === b) return fmtDay(a);
  const [da, ma] = fmtDay(a).split(' ');
  const [db, mb] = fmtDay(b).split(' ');
  return ma === mb ? `${da}–${db} ${mb}` : `${fmtDay(a)} – ${fmtDay(b)}`;
}
const usd = (v) => (v === null ? '—' : Math.abs(v) >= 100 ? `$${nf.format(Math.round(v))}` : `$${v.toFixed(2)}`);
const pct = (v, digits = 2) => (v === null ? '—' : `${(v * 100).toFixed(digits)}%`);
const ms = (v) => (v === null ? '—' : `${nf.format(Math.round(v))} ms`);

const METRICS = {
  p95: { label: 'p95 latency', fmt: ms, axis: (v) => nf.format(v) },
  errorRate: { label: 'Error rate', fmt: (v) => pct(v), axis: (v, step) => pct(v, Math.max(0, -Math.floor(Math.log10(step * 100)))) },
  requests: { label: 'Requests', fmt: (v) => compact.format(v), axis: (v) => compact.format(v) },
  cost: { label: 'Spend', fmt: usd, axis: (v) => `$${nf.format(v)}` },
};
const SERIES_COLORS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];
const LEVEL_TEXT = { critical: 'Critical', warning: 'Watch', ok: 'OK' };

// A change, coloured only when it is material and the direction is known to be bad or good.
// kind: 'pct' (relative), 'pp' (percentage points, with its relative size for materiality).
function delta(value, { kind = 'pct', relative = value, upIsBad = true, neutral = false } = {}) {
  if (value === null || value === undefined) return h('span', { class: 'delta', text: '—' });
  // No arrow when the change rounds to zero at the precision shown.
  const zero = kind === 'pp' ? Math.abs(value) < 0.005 : Math.abs(value) < 0.0005;
  const arrow = zero ? '' : value > 0 ? '▲ ' : '▼ ';
  let text;
  if (zero) text = kind === 'pp' ? '0.00 pts' : '0%';
  else if (kind === 'pp') text = `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(2)} pts`;
  else if (value + 1 >= 2) text = `${(value + 1).toFixed(1)}×`;
  else text = `${value >= 0 ? '+' : '−'}${Math.abs(value * 100).toFixed(Math.abs(value) < 0.1 ? 1 : 0)}%`;
  // Day-to-day noise here is ~10-15%, so only colour changes of 25% or more.
  const material = relative !== null && Math.abs(relative) >= 0.25;
  const cls = neutral || !material ? '' : (value > 0) === upIsBad ? 'bad' : 'good';
  return h('span', { class: `delta ${cls}`, text: arrow + text });
}

// ---- tiny DOM helpers ----------------------------------------------------------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v; // data goes in as text, never as HTML
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs = {}, parent) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (parent) parent.append(el);
  return el;
}

function statusIcon(level) {
  const icon = svg('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  if (level === 'critical') {
    svg('path', { d: 'M5.2 1h5.6L15 5.2v5.6L10.8 15H5.2L1 10.8V5.2z', style: 'fill: var(--critical)' }, icon);
    svg('path', { d: 'M8 4.3v4.6M8 11.4v.2', style: 'stroke: #fff; stroke-width: 2; stroke-linecap: round' }, icon);
  } else if (level === 'warning') {
    svg('path', { d: 'M8 1.6 15 14.2H1z', style: 'fill: var(--warning); stroke: var(--warning); stroke-linejoin: round' }, icon);
    svg('path', { d: 'M8 6.2v3.6M8 12v.1', style: 'stroke: #0b0b0b; stroke-width: 1.8; stroke-linecap: round' }, icon);
  } else {
    svg('circle', { cx: 8, cy: 8, r: 7, style: 'fill: var(--good)' }, icon);
    svg('path', { d: 'M4.8 8.2 7 10.3l4.2-4.6', style: 'stroke: #fff; stroke-width: 1.8; fill: none; stroke-linecap: round; stroke-linejoin: round' }, icon);
  }
  return icon;
}

function badge(level) {
  if (!level) return h('span', { class: 'badge none', title: 'No earlier period in the data to compare with', text: '—' });
  return h('span', { class: 'badge' }, statusIcon(level), LEVEL_TEXT[level]);
}

// ---- data loading -----------------------------------------------------------

async function load() {
  inflight?.abort();
  inflight = new AbortController();
  const params = new URLSearchParams();
  if (state.service !== 'all') params.set('service', state.service);
  if (state.from) params.set('from', state.from);
  if (state.to) params.set('to', state.to);
  $('scoped').classList.add('loading');
  try {
    const res = await fetch(`/api/summary?${params}`, { signal: inflight.signal });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    summary = body;
    meta = body.meta;
    Object.assign(state, { service: body.query.service, from: body.query.from, to: body.query.to });
    $('error').hidden = true;
    render();
    syncUrl();
  } catch (err) {
    if (err.name === 'AbortError') return;
    $('error').textContent = `Couldn't load the data: ${err.message}`;
    $('error').hidden = false;
  } finally {
    $('scoped').classList.remove('loading');
  }
}

function syncUrl() {
  const p = new URLSearchParams();
  if (state.service !== 'all') p.set('service', state.service);
  p.set('from', state.from);
  p.set('to', state.to);
  if (state.metric !== 'p95') p.set('metric', state.metric);
  history.replaceState(null, '', `?${p}`);
}

// ---- render -----------------------------------------------------------------

function render() {
  renderHeader();
  renderAttention();
  renderFilters();
  renderKpis();
  renderChart();
  renderTable();
  renderNotes();
}

function renderHeader() {
  $('data-line').replaceChildren(
    `${meta.services.length} services · ${fmtDay(meta.from)} – ${fmtDay(meta.to)} ${meta.to.slice(0, 4)} · ${meta.rowsUsed} of ${meta.rowsReceived} rows used (`,
    h('a', { href: '#data-notes', text: 'see Data notes' }),
    ')',
  );
}

function renderAttention() {
  const { window: w, comparison: c, items } = summary.attention;
  $('attention-window').textContent = `Latest 7 days (${fmtRange(w.from, w.to)}) vs the 7 before (${fmtRange(c.from, c.to)}). All services; the filters below don't change this.`;
  const reasonLabel = { p95: 'p95 latency', errorRate: 'Error rate', costPer1k: 'Cost per 1K requests' };
  const reasonFmt = { p95: ms, errorRate: (v) => pct(v), costPer1k: usd };
  const chartMetric = { p95: 'p95', errorRate: 'errorRate', costPer1k: 'cost' };

  const root = $('attention-items');
  root.replaceChildren();
  if (!items.length) {
    root.append(h('div', { class: 'all-clear' }, statusIcon('ok'), `All ${meta.services.length} services are in line with the week before.`));
    return;
  }
  for (const item of items) {
    const rows = item.reasons.flatMap((r, i) => [
      h('dt', { text: reasonLabel[r.metric] }),
      h('dd', { class: 'value', text: reasonFmt[r.metric](r.current) }),
      h('dd', { text: `${r.ratio.toFixed(1)}× the week before (${reasonFmt[r.metric](r.previous)})${i === 0 && item.stillRising ? ' and still rising' : ''}` }),
    ]);
    const since = item.since
      ? `Above its prior-week level every day since ${fmtDay(item.since)} (${daysBetween(item.since, w.to)} days).`
      : null;
    root.append(h('div', { class: 'alert' },
      h('div', {},
        h('div', { class: 'alert-title' }, badge(item.level), h('strong', { text: item.service }), h('span', { class: 'muted', text: item.region })),
        h('dl', {}, rows),
        since && h('p', { class: 'since muted', text: since }),
      ),
      h('button', {
        type: 'button',
        class: 'button open',
        text: `Focus on ${item.service} →`,
        onclick: () => {
          state.service = item.service;
          state.metric = chartMetric[item.reasons[0].metric];
          setPreset(7);
          load();
          $('filters').scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
      }),
    ));
  }
}

function renderFilters() {
  const select = $('service');
  if (select.options.length === 1) {
    for (const s of meta.services) select.append(h('option', { value: s.name, text: s.name }));
  }
  select.value = state.service;
  for (const id of ['from', 'to']) {
    $(id).min = meta.from;
    $(id).max = meta.to;
    $(id).value = state[id];
  }
  $('from').max = state.to;
  $('to').min = state.from;
  for (const b of $('presets').querySelectorAll('button')) {
    const [from, to] = presetRange(b.dataset.days);
    b.setAttribute('aria-pressed', String(from === state.from && to === state.to));
  }
  for (const b of $('metric').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.metric === state.metric));
  $('compare-note').textContent = summary.comparison
    ? `Changes are against ${fmtRange(summary.comparison.from, summary.comparison.to)}`
    : 'No earlier period in the data to compare with';
}

function presetRange(days) {
  if (days === 'all') return [meta.from, meta.to];
  const from = shiftDay(meta.to, -(Number(days) - 1));
  return [from < meta.from ? meta.from : from, meta.to];
}
function setPreset(days) {
  [state.from, state.to] = presetRange(String(days));
}

function renderKpis() {
  const { current: c, change: ch } = summary.kpis;
  const single = state.service !== 'all';
  const days = summary.query.days;
  const vs = summary.comparison ? `vs ${fmtRange(summary.comparison.from, summary.comparison.to)}` : 'no earlier period to compare';
  const known = (n, what) => (n < days ? ` · ${what} known for ${n} of ${days} days` : '');

  const tiles = [
    {
      label: 'Error rate',
      value: pct(c.errorRate),
      delta: ch && delta(ch.errorRatePp, { kind: 'pp', relative: ch.errorRateRatio }),
      sub: `${nf.format(c.errors)} errors in ${compact.format(c.errorBase)} requests`,
    },
    single
      ? {
          label: 'p95 latency, typical day',
          value: c.p95 === null ? '—' : nf.format(Math.round(c.p95)),
          unit: 'ms',
          delta: ch && delta(ch.p95),
          sub: `Median of the daily p95 values${known(c.days.p95, 'p95')}`,
        }
      : {
          label: 'Requests per day',
          value: compact.format(c.requestsPerDay),
          delta: ch && delta(ch.requestsPerDay, { neutral: true }),
          sub: `${compact.format(c.requests)} in the period. p95 can't be averaged across services; see the table.`,
        },
    {
      label: 'Spend per day',
      value: usd(c.costPerDay),
      delta: ch && delta(ch.costPerDay),
      sub: `${usd(c.cost)} in the period · ${usd(c.costPer1k)} per 1K requests${single ? known(c.days.cost, 'spend') : ''}`,
    },
  ];
  $('kpis').replaceChildren(...tiles.map((t) =>
    h('div', { class: 'tile' },
      h('span', { class: 'label', text: t.label }),
      h('span', { class: 'value' }, t.value, t.unit && h('small', { text: t.unit })),
      h('span', {}, t.delta ?? h('span', { class: 'delta', text: '—' }), h('span', { class: 'delta', text: ` ${vs}` })),
      h('span', { class: 'sub', text: t.sub }),
    )));
}

// Lines for the chart: flagged services get a colour (in alert order, so a
// service keeps its colour whatever the filters); the rest are context grey.
function chartLines() {
  const { series } = summary.daily;
  const flagged = summary.attention.items.map((i) => i.service);
  return Object.entries(series).map(([name, values]) => {
    const slot = state.service !== 'all' ? 0 : flagged.indexOf(name);
    const emphasized = slot >= 0 && slot < SERIES_COLORS.length;
    return {
      name,
      values: values.map((v) => (v ? v[state.metric] : null)),
      emphasized,
      color: emphasized ? SERIES_COLORS[slot] : 'var(--context-line)',
    };
  });
}

function renderChart() {
  const m = METRICS[state.metric];
  const { dates, currentFrom } = summary.daily;
  const lines = chartLines();
  const ci = dates.indexOf(currentFrom);
  const single = state.service !== 'all';
  $('chart-title').textContent = `${m.label} by day`;
  const band = ci > 0 ? ` Shaded: the comparison period (${fmtRange(dates[0], dates[ci - 1])}).` : '';
  const anyFlagged = lines.some((l) => l.emphasized);
  $('chart-sub').textContent = single
    ? `${state.service}.${band}`
    : `Each line is a service${anyFlagged ? '; services that need attention are coloured' : ''}. Hover for values.${band}`;
  drawLineChart($('chart'), { dates, ci, lines, metric: m });
  renderChartTable(dates, ci, lines, m);
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

function drawLineChart(container, { dates, ci, lines, metric }) {
  const width = container.clientWidth || 800;
  const height = 280;
  const labelled = lines.filter((l) => l.emphasized);
  const margin = { top: 24, right: labelled.length ? 128 : 16, bottom: 28, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const n = dates.length;
  const step = n > 1 ? plotW / (n - 1) : 0;
  const x = (i) => margin.left + (n > 1 ? i * step : plotW / 2);

  const all = lines.flatMap((l) => l.values).filter((v) => v !== null);
  const max = all.length ? Math.max(...all) : 1;
  const yStep = niceStep((max || 1) / 4);
  const yMax = Math.ceil((max || 1) / yStep) * yStep;
  const y = (v) => margin.top + plotH - (v / yMax) * plotH;

  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'img', tabindex: 0, 'aria-label': `${metric.label} by day. Use the left and right arrow keys to read values; the table below has every value.` });

  // comparison band
  if (ci > 0) {
    const bx = (x(ci - 1) + x(ci)) / 2;
    svg('rect', { x: margin.left, y: margin.top, width: bx - margin.left, height: plotH, style: 'fill: var(--band)' }, root);
    // Skip the band's label when it's too narrow to hold it (small screens).
    if (bx - margin.left > 120) svg('text', { x: margin.left + 6, y: margin.top - 8, class: 'band-label' }, root).textContent = 'Comparison period';
    svg('text', { x: bx + 6, y: margin.top - 8, class: 'band-label' }, root).textContent = 'Selected period';
  }

  // grid + y axis
  for (let v = 0; v <= yMax + yStep / 2; v += yStep) {
    svg('line', { x1: margin.left, x2: margin.left + plotW, y1: y(v), y2: y(v), style: `stroke: ${v === 0 ? 'var(--axis)' : 'var(--grid)'}; stroke-width: 1` }, root);
    svg('text', { x: margin.left - 8, y: y(v), 'text-anchor': 'end', 'dominant-baseline': 'middle', class: 'axis-label' }, root).textContent = metric.axis(v, yStep);
  }
  // x axis: label from the latest day backwards so the latest is always shown
  const every = Math.ceil(n / 8);
  dates.forEach((d, i) => {
    if ((n - 1 - i) % every) return;
    svg('text', { x: x(i), y: height - 8, 'text-anchor': 'middle', class: 'axis-label' }, root).textContent = fmtDay(d);
  });

  // lines: context first, emphasized on top
  const ordered = [...lines].sort((a, b) => a.emphasized - b.emphasized);
  for (const line of ordered) {
    let d = '';
    line.values.forEach((v, i) => {
      if (v === null) return;
      d += `${i === 0 || line.values[i - 1] === null ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      const isolated = (i === 0 || line.values[i - 1] === null) && (i === n - 1 || line.values[i + 1] === null);
      if (isolated) svg('circle', { cx: x(i), cy: y(v), r: 2.5, style: `fill: ${line.color}` }, root);
    });
    svg('path', { d, style: `fill: none; stroke: ${line.color}; stroke-width: ${line.emphasized ? 2 : 1.5}; stroke-linejoin: round; stroke-linecap: round` }, root);
  }

  // end dots + direct labels for emphasized lines
  const ends = labelled
    .map((l) => {
      const i = l.values.findLastIndex((v) => v !== null);
      return i < 0 ? null : { l, i, v: l.values[i], ly: y(l.values[i]) };
    })
    .filter(Boolean)
    .sort((a, b) => a.ly - b.ly);
  for (let k = 1; k < ends.length; k++) ends[k].ly = Math.max(ends[k].ly, ends[k - 1].ly + 16);
  for (const e of ends) {
    svg('circle', { cx: x(e.i), cy: y(e.v), r: 4, style: `fill: ${e.l.color}; stroke: var(--surface); stroke-width: 2` }, root);
    const t = svg('text', { x: x(e.i) + 10, y: e.ly, 'dominant-baseline': 'middle', class: 'end-label' }, root);
    if (state.service === 'all') {
      t.append(document.createTextNode(`${e.l.name} `));
      svg('tspan', { class: 'secondary' }, t).textContent = metric.fmt(e.v);
    } else {
      t.textContent = metric.fmt(e.v);
    }
  }

  // hover / keyboard layer
  const cross = svg('line', { y1: margin.top, y2: margin.top + plotH, style: 'stroke: var(--axis); stroke-width: 1', visibility: 'hidden' }, root);
  const dots = svg('g', {}, root);
  const hit = svg('rect', { x: margin.left - step / 2, y: margin.top, width: plotW + step, height: plotH, style: 'fill: transparent' }, root);
  let active = n - 1;

  const show = (i, clientX, clientY) => {
    active = i;
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    dots.replaceChildren();
    for (const l of lines) {
      if (!l.emphasized || l.values[i] === null) continue;
      svg('circle', { cx: x(i), cy: y(l.values[i]), r: 4, style: `fill: ${l.color}; stroke: var(--surface); stroke-width: 2` }, dots);
    }
    showTooltip(i, clientX, clientY);
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    dots.replaceChildren();
    $('tooltip').hidden = true;
  };
  const indexAt = (clientX) => {
    const box = root.getBoundingClientRect();
    const px = ((clientX - box.left) / box.width) * width;
    return Math.max(0, Math.min(n - 1, Math.round((px - margin.left) / (step || 1))));
  };
  const showTooltip = (i, clientX, clientY) => {
    const tip = $('tooltip');
    const rows = [...lines]
      .map((l) => ({ l, v: l.values[i] }))
      .sort((a, b) => (b.v ?? -Infinity) - (a.v ?? -Infinity));
    tip.replaceChildren(
      h('div', { class: 'tt-head', text: `${fmtDay(dates[i])}${i < ci ? ' · comparison period' : ''}` }),
      ...rows.map(({ l, v }) => h('div', { class: 'tt-row' },
        h('span', { class: 'key', style: `background: ${l.color}` }),
        h('strong', { text: v === null ? 'no data' : metric.fmt(v) }),
        h('span', { text: lines.length > 1 ? l.name : '' }),
      )),
    );
    tip.hidden = false;
    const box = root.getBoundingClientRect();
    const px = clientX ?? box.left + (x(i) / width) * box.width;
    const py = clientY ?? box.top + margin.top;
    const tw = tip.offsetWidth;
    tip.style.left = `${px + 16 + tw > window.innerWidth ? px - 16 - tw : px + 16}px`;
    tip.style.top = `${Math.min(py, window.innerHeight - tip.offsetHeight - 8)}px`;
  };

  hit.addEventListener('pointermove', (e) => show(indexAt(e.clientX), e.clientX, e.clientY));
  hit.addEventListener('pointerleave', hide);
  root.addEventListener('focus', () => show(active));
  root.addEventListener('blur', hide);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      show(Math.max(0, Math.min(n - 1, active + (e.key === 'ArrowLeft' ? -1 : 1))));
    }
  });

  container.replaceChildren(root);
}

function renderChartTable(dates, ci, lines, metric) {
  const head = h('tr', {}, h('th', { text: 'Date' }), lines.map((l) => h('th', { text: l.name })));
  const body = dates.map((d, i) => h('tr', {},
    h('td', { text: `${fmtDay(d)}${i < ci ? ' (comparison)' : ''}` }),
    lines.map((l) => h('td', { text: l.values[i] === null ? '—' : metric.fmt(l.values[i]) })),
  ));
  $('chart-table').replaceChildren(h('table', {}, h('thead', {}, head), h('tbody', {}, body)));
}

function sparkline(values, ci) {
  const w = 96, hgt = 28, pad = 3;
  const valid = values.filter((v) => v !== null);
  const root = svg('svg', { width: w, height: hgt, viewBox: `0 0 ${w} ${hgt}`, 'aria-hidden': 'true' });
  if (valid.length < 2) return root;
  const lo = Math.min(...valid), hi = Math.max(...valid);
  const x = (i) => pad + (i * (w - 2 * pad)) / (values.length - 1);
  const y = (v) => hgt - pad - ((v - lo) / (hi - lo || 1)) * (hgt - 2 * pad);
  const path = (from, to) => {
    let d = '';
    for (let i = from; i <= to; i++) {
      if (values[i] === null) continue;
      d += `${i === from || values[i - 1] === null ? 'M' : 'L'}${x(i).toFixed(1)},${y(values[i]).toFixed(1)}`;
    }
    return d;
  };
  const start = Math.max(ci, 0);
  if (start > 0) svg('path', { d: path(0, start), style: 'fill: none; stroke: var(--context-line); stroke-width: 1.5; stroke-linejoin: round' }, root);
  svg('path', { d: path(start, values.length - 1), style: 'fill: none; stroke: var(--series-1); stroke-width: 1.5; stroke-linejoin: round' }, root);
  const last = values.findLastIndex((v) => v !== null);
  svg('circle', { cx: x(last), cy: y(values[last]), r: 2.5, style: 'fill: var(--series-1)' }, root);
  return root;
}

// Data problems that touch a service inside the selected period.
function rowFlags(service) {
  const short = { p95_ms: 'p95', cost_usd: 'spend', requests: 'requests', errors: 'errors' };
  return issues
    .filter((i) => i.service === service && i.date >= state.from && i.date <= state.to)
    .map((i) => {
      if (i.type === 'missing-day') return `no row for ${fmtDay(i.date)}`;
      if (i.type === 'missing-value') return `${short[i.field]} missing ${fmtDay(i.date)}`;
      if (i.type === 'invalid-value') return `${short[i.field]} invalid ${fmtDay(i.date)}`;
      return null;
    })
    .filter(Boolean);
}

function renderTable() {
  const severity = { critical: 2, warning: 1, ok: 0 };
  const term = state.search.trim().toLowerCase();
  const ci = summary.daily.dates.indexOf(summary.daily.currentFrom);
  const rows = summary.services
    .filter((s) => !term || s.name.includes(term) || (s.region ?? '').includes(term))
    .sort((a, b) => (severity[b.status?.level] ?? -1) - (severity[a.status?.level] ?? -1) || a.name.localeCompare(b.name));

  const head = h('tr', {},
    h('th', { text: 'Service' }),
    h('th', { class: 'left', text: 'Status' }),
    h('th', { text: 'Requests / day' }),
    h('th', { text: 'Error rate' }),
    h('th', { text: 'p95, typical day' }),
    h('th', { text: 'Spend / day' }),
    h('th', { text: 'Per 1K requests' }),
    h('th', { class: 'left', text: `${METRICS[state.metric].label}, trend` }),
  );

  const body = rows.map((s) => {
    const c = s.current, ch = s.change;
    const flags = rowFlags(s.name);
    const focus = () => { state.service = state.service === s.name ? 'all' : s.name; load(); };
    return h('tr', { class: state.service === s.name ? 'selected' : '', onclick: focus },
      h('td', {},
        h('button', { type: 'button', class: 'name', text: s.name, 'aria-pressed': String(state.service === s.name), onclick: (e) => { e.stopPropagation(); focus(); } }),
        h('span', { class: 'region', text: s.region }),
        flags.length ? h('span', { class: 'flag', text: `Note: ${flags.join('; ')}` }) : null,
      ),
      h('td', { class: 'left' }, badge(s.status?.level)),
      h('td', {}, compact.format(c.requestsPerDay), ch && delta(ch.requestsPerDay, { neutral: true })),
      h('td', {}, pct(c.errorRate), ch && delta(ch.errorRatePp, { kind: 'pp', relative: ch.errorRateRatio })),
      h('td', {}, ms(c.p95), ch && delta(ch.p95)),
      h('td', {}, usd(c.costPerDay), ch && delta(ch.costPerDay)),
      h('td', {}, usd(c.costPer1k), ch && delta(ch.costPer1k)),
      h('td', { class: 'left' }, sparkline(summary.daily.series[s.name].map((v) => (v ? v[state.metric] : null)), ci)),
    );
  });
  if (!rows.length) body.push(h('tr', { class: 'empty' }, h('td', { colspan: 8, text: `No service matches "${state.search}".` })));

  let foot = null;
  if (state.service === 'all' && !term) {
    const k = summary.kpis.current, kc = summary.kpis.change;
    foot = h('tfoot', {}, h('tr', {},
      h('td', { text: 'All services' }),
      h('td', {}),
      h('td', {}, compact.format(k.requestsPerDay), kc && delta(kc.requestsPerDay, { neutral: true })),
      h('td', {}, pct(k.errorRate), kc && delta(kc.errorRatePp, { kind: 'pp', relative: kc.errorRateRatio })),
      h('td', { text: '—', title: "p95 values from different services can't be combined" }),
      h('td', {}, usd(k.costPerDay), kc && delta(kc.costPerDay)),
      h('td', {}, usd(k.costPer1k), kc && delta(kc.costPer1k)),
      h('td', {}),
    ));
  }
  $('services-sub').textContent = summary.comparison
    ? `Changes against ${fmtRange(summary.comparison.from, summary.comparison.to)}. Select a service to focus on it.`
    : 'No earlier period to compare with. Select a service to focus on it.';
  $('services-table').replaceChildren(h('thead', {}, head), h('tbody', {}, body), foot ?? '');
}

const ISSUE_LABELS = {
  conflict: 'Conflicting rows',
  'missing-day': 'Missing day',
  'invalid-value': 'Invalid value',
  duplicate: 'Duplicate row',
  'missing-value': 'Missing value',
  renamed: 'Inconsistent name',
  'invalid-row': 'Unreadable row',
};
function renderNotes() {
  const order = Object.keys(ISSUE_LABELS);
  const sorted = [...issues].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
  $('notes-sub').textContent = `${meta.rowsReceived} rows received, ${meta.rowsUsed} used. ${issues.length} issues handled, nothing filled in or guessed.`;
  $('notes-list').replaceChildren(...sorted.map((i) => h('li', {},
    h('span', { class: 'tag' }, ISSUE_LABELS[i.type] ?? i.type, i.service && h('span', { class: 'where', text: `${i.service}${i.date ? ` · ${fmtDay(i.date)}` : ''}` })),
    h('span', { text: i.message }),
  )));
}

// ---- wiring -----------------------------------------------------------------

function init() {
  const p = new URLSearchParams(location.search);
  state.service = p.get('service') || 'all';
  state.from = p.get('from');
  state.to = p.get('to');
  if (METRICS[p.get('metric')]) state.metric = p.get('metric');

  $('service').addEventListener('change', (e) => { state.service = e.target.value; load(); });
  $('presets').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !meta) return;
    setPreset(b.dataset.days);
    load();
  });
  for (const id of ['from', 'to']) {
    $(id).addEventListener('change', (e) => {
      if (!e.target.value) return;
      state[id] = e.target.value;
      if (state.from > state.to) [state.from, state.to] = [state.to, state.from];
      load();
    });
  }
  $('metric').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !summary) return;
    state.metric = b.dataset.metric;
    renderFilters();
    renderChart();
    renderTable();
    syncUrl();
  });
  $('search').addEventListener('input', (e) => { state.search = e.target.value; if (summary) renderTable(); });

  const openNotes = () => { if (location.hash === '#data-notes') $('notes').open = true; };
  window.addEventListener('hashchange', openNotes);
  openNotes();

  let frame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => summary && renderChart());
  }).observe($('chart'));

  fetch('/api/quality')
    .then((r) => r.json())
    .then((q) => { issues = q.issues; if (summary) { renderTable(); renderNotes(); } })
    .catch(() => {});
  load();
}

init();
