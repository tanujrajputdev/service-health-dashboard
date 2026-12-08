// Aggregation, comparison and "is this getting worse?" logic.
// All pure functions over cleaned rows; no I/O.

import { dateRange, median } from './clean.js';

// When a service is flagged, compared with the period just before.
// Comparison periods are the same length, so the weekday mix matches
// (traffic here roughly halves at weekends).
export const RULES = {
  p95: { warning: 1.3, critical: 2 }, // ratio of median daily p95
  errorRate: { warning: { ratio: 1.4, pp: 0.1 }, critical: { ratio: 2, pp: 0.25 } },
  costPer1k: { warning: 1.3 }, // paying more for the same work
};
const SEVERITY = { ok: 0, warning: 1, critical: 2 };

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function dayCount(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
}

// Totals for one service over a period. Per-day rates use only the days that
// have the value, so a missing day doesn't read as a drop in traffic or spend.
export function aggregate(rows) {
  let requests = 0, reqDays = 0, errors = 0, errBase = 0, cost = 0, costDays = 0, unitCost = 0, unitReq = 0;
  const p95s = [];
  for (const r of rows) {
    if (r.requests !== null) { requests += r.requests; reqDays++; }
    if (r.requests !== null && r.errors !== null) { errors += r.errors; errBase += r.requests; }
    if (r.p95_ms !== null) p95s.push(r.p95_ms);
    if (r.cost_usd !== null) {
      cost += r.cost_usd; costDays++;
      if (r.requests !== null) { unitCost += r.cost_usd; unitReq += r.requests; }
    }
  }
  const services = new Set(rows.map((r) => r.service));
  return {
    requests,
    requestsPerDay: reqDays ? requests / reqDays : null,
    errors,
    errorBase: errBase, // requests on days where errors are known too
    // Weighted by traffic: total errors / total requests, not an average of daily rates.
    errorRate: errBase ? errors / errBase : null,
    // p95s from different services can't be combined, so only for one service.
    p95: services.size === 1 && p95s.length ? median(p95s) : null,
    cost: round2(cost),
    costPerDay: costDays ? cost / costDays : null,
    costPer1k: unitReq ? (unitCost / unitReq) * 1000 : null,
    days: { rows: rows.length, requests: reqDays, p95: p95s.length, cost: costDays },
  };
}

// Fleet figures: per-day rates add up across services; error rate is re-weighted.
export function combine(parts) {
  const sum = (k) => parts.reduce((a, p) => a + (p[k] ?? 0), 0);
  const errBase = sum('errorBase');
  const requestsPerDay = sum('requestsPerDay');
  const costPerDay = sum('costPerDay');
  return {
    requests: sum('requests'),
    requestsPerDay,
    errors: sum('errors'),
    errorBase: errBase,
    errorRate: errBase ? sum('errors') / errBase : null,
    p95: null,
    cost: round2(sum('cost')),
    costPerDay,
    costPer1k: requestsPerDay ? (costPerDay / requestsPerDay) * 1000 : null,
    days: { rows: parts.reduce((a, p) => a + p.days.rows, 0) },
  };
}

export function change(cur, prev) {
  if (!prev) return null;
  const pct = (a, b) => (a !== null && b ? a / b - 1 : null);
  return {
    requestsPerDay: pct(cur.requestsPerDay, prev.requestsPerDay),
    errorRatePp: cur.errorRate !== null && prev.errorRate !== null ? (cur.errorRate - prev.errorRate) * 100 : null,
    errorRateRatio: pct(cur.errorRate, prev.errorRate),
    p95: pct(cur.p95, prev.p95),
    costPerDay: pct(cur.costPerDay, prev.costPerDay),
    costPer1k: pct(cur.costPer1k, prev.costPer1k),
  };
}

// Returns { level, reasons[] } for one service, current vs previous period.
export function assess(cur, prev) {
  if (!prev) return null;
  const reasons = [];
  if (cur.p95 !== null && prev.p95) {
    const ratio = cur.p95 / prev.p95;
    const level = ratio >= RULES.p95.critical ? 'critical' : ratio >= RULES.p95.warning ? 'warning' : null;
    if (level) reasons.push({ metric: 'p95', level, current: cur.p95, previous: prev.p95, ratio });
  }
  if (cur.errorRate !== null && prev.errorRate) {
    const ratio = cur.errorRate / prev.errorRate;
    const pp = (cur.errorRate - prev.errorRate) * 100;
    const { warning: w, critical: c } = RULES.errorRate;
    const level = ratio >= c.ratio && pp >= c.pp ? 'critical' : ratio >= w.ratio && pp >= w.pp ? 'warning' : null;
    if (level) reasons.push({ metric: 'errorRate', level, current: cur.errorRate, previous: prev.errorRate, ratio });
  }
  if (cur.costPer1k !== null && prev.costPer1k) {
    const ratio = cur.costPer1k / prev.costPer1k;
    if (ratio >= RULES.costPer1k.warning) reasons.push({ metric: 'costPer1k', level: 'warning', current: cur.costPer1k, previous: prev.costPer1k, ratio });
  }
  const level = reasons.reduce((worst, r) => (SEVERITY[r.level] > SEVERITY[worst] ? r.level : worst), 'ok');
  reasons.sort((a, b) => SEVERITY[b.level] - SEVERITY[a.level] || b.ratio - a.ratio);
  return { level, reasons };
}

// Indexes cleaned rows for fast windowed lookups.
export function createDataset(cleaned) {
  const byService = new Map();
  for (const r of cleaned.rows) {
    if (!byService.has(r.service)) byService.set(r.service, []);
    byService.get(r.service).push(r);
  }
  const regions = Object.fromEntries([...byService].map(([s, rows]) => [s, rows[0].region]));
  return { ...cleaned.stats, regions, byService, issues: cleaned.issues, setAside: cleaned.setAside };
}

export function rowsFor(ds, service, from, to) {
  return (ds.byService.get(service) ?? []).filter((r) => r.date >= from && r.date <= to);
}

// Everything the page needs for one filter state.
export function buildSummary(ds, { service = 'all', from, to }) {
  const days = dayCount(from, to);
  const prevFrom = addDays(from, -days);
  const prevTo = addDays(from, -1);
  const hasPrev = prevFrom >= ds.from;
  const names = service === 'all' ? ds.services : [service];

  const services = names.map((name) => {
    const current = aggregate(rowsFor(ds, name, from, to));
    const previous = hasPrev ? aggregate(rowsFor(ds, name, prevFrom, prevTo)) : null;
    return { name, region: ds.regions[name], current, previous, change: change(current, previous), status: assess(current, previous) };
  });

  const current = service === 'all' ? combine(services.map((s) => s.current)) : services[0].current;
  const previous = !hasPrev ? null : service === 'all' ? combine(services.map((s) => s.previous)) : services[0].previous;

  // Daily series, including the comparison period so the chart shows what the deltas compare.
  const dates = dateRange(hasPrev ? prevFrom : from, to);
  const series = {};
  for (const name of names) {
    const byDate = new Map(rowsFor(ds, name, dates[0], to).map((r) => [r.date, r]));
    series[name] = dates.map((d) => {
      const r = byDate.get(d);
      if (!r) return null;
      return {
        requests: r.requests,
        errorRate: r.requests && r.errors !== null ? r.errors / r.requests : null,
        p95: r.p95_ms,
        cost: r.cost_usd,
      };
    });
  }

  return {
    query: { service, from, to, days },
    comparison: hasPrev ? { from: prevFrom, to: prevTo } : null,
    kpis: { current, previous, change: change(current, previous) },
    services,
    daily: { dates, currentFrom: from, series },
  };
}

// What the page points out on its own: latest `windowDays` vs the ones before,
// for every service, regardless of filters.
export function findAttention(ds, windowDays = 7) {
  const to = ds.to;
  const from = addDays(to, -(windowDays - 1));
  const prevFrom = addDays(from, -windowDays);
  const prevTo = addDays(from, -1);
  const items = [];
  for (const name of ds.services) {
    const curRows = rowsFor(ds, name, from, to);
    const cur = aggregate(curRows);
    const prev = aggregate(rowsFor(ds, name, prevFrom, prevTo));
    const verdict = assess(cur, prev);
    if (!verdict || verdict.level === 'ok') continue;
    const top = verdict.reasons[0];
    items.push({
      service: name,
      region: ds.regions[name],
      level: verdict.level,
      reasons: verdict.reasons,
      since: sinceWhen(ds, name, top, prevFrom),
      stillRising: stillRising(curRows, top.metric),
    });
  }
  items.sort((a, b) => SEVERITY[b.level] - SEVERITY[a.level] || b.reasons[0].ratio - a.reasons[0].ratio);
  return { window: { from, to }, comparison: { from: prevFrom, to: prevTo }, items };
}

const daily = {
  p95: (r) => r.p95_ms,
  errorRate: (r) => (r.requests && r.errors !== null ? r.errors / r.requests : null),
  costPer1k: (r) => (r.requests && r.cost_usd !== null ? (r.cost_usd / r.requests) * 1000 : null),
};

// First day of the current run of days above the warning line, counting back
// from the latest day.
function sinceWhen(ds, service, reason, notBefore) {
  const threshold = reason.previous * (reason.metric === 'errorRate' ? RULES.errorRate.warning.ratio : RULES[reason.metric].warning);
  const rows = rowsFor(ds, service, notBefore, ds.to);
  let since = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const v = daily[reason.metric](rows[i]);
    if (v === null) continue; // a missing value neither breaks nor extends the run
    if (v > threshold) since = rows[i].date;
    else break;
  }
  return since;
}

// Is it still worsening inside the window (last 3 days vs first 3)?
function stillRising(rows, metric) {
  const values = rows.map(daily[metric]).filter((v) => v !== null);
  if (values.length < 6) return false;
  return median(values.slice(-3)) > median(values.slice(0, 3)) * 1.15;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
