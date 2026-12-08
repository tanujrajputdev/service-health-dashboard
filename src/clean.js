// Turns the raw usage export into rows the dashboard can trust.
//
// Rules, in order:
//   1. Unreadable rows (no valid date or service) are dropped.
//   2. Service names are trimmed and lower-cased.
//   3. A number that is missing, negative or not a number becomes null. The row is
//      kept, and that metric is left out of the figures it feeds. Nothing is imputed.
//   4. Exact duplicate rows are collapsed to one.
//   5. If a service has two different rows for one day, the row that fits the
//      service's usual profile is kept and the other is set aside, never summed.
//   6. Days with no row are reported as gaps, not filled in.
//
// Every change is recorded as an issue, so the page can show what was done.

const NUMERIC = ['requests', 'errors', 'p95_ms', 'cost_usd'];
// The fields that describe a service's shape (volume, speed, spend).
const PROFILE = ['requests', 'p95_ms', 'cost_usd'];
// Mean |log ratio| below which a stray row "looks like" a given service.
// 0.35 is about 1.4x off per metric. On this data, a real match scores ~0.02.
const MATCH_THRESHOLD = 0.35;

export function cleanUsage(raw) {
  if (!Array.isArray(raw)) throw new TypeError('Expected an array of usage rows');
  const issues = [];

  // 1-3: validate each row on its own
  const parsed = [];
  raw.forEach((r, index) => {
    if (!r || typeof r !== 'object') {
      issues.push({ type: 'invalid-row', index, message: `Row ${index} is not an object. Dropped.` });
      return;
    }
    const date = typeof r.date === 'string' ? r.date.trim() : '';
    const label = typeof r.service === 'string' ? r.service : '';
    const service = label.trim().toLowerCase();
    if (!isIsoDate(date) || !service) {
      issues.push({ type: 'invalid-row', index, message: `Row ${index} has no readable date or service (${JSON.stringify({ date: r.date, service: r.service })}). Dropped.` });
      return;
    }
    if (service !== label) {
      issues.push({ type: 'renamed', service, date, message: `Service name "${label}" read as "${service}".` });
    }
    const row = { date, service, region: typeof r.region === 'string' ? r.region.trim() : null };
    for (const field of NUMERIC) {
      const v = r[field];
      if (v === null || v === undefined) {
        row[field] = null;
        issues.push({ type: 'missing-value', service, date, field, message: `${field} is missing. Row kept; left out of ${describe(field)}.` });
      } else if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        row[field] = null;
        issues.push({ type: 'invalid-value', service, date, field, value: v, message: `${field} is ${JSON.stringify(v)}, which can't be right. Treated as missing; left out of ${describe(field)}.` });
      } else {
        row[field] = v;
      }
    }
    if (row.errors !== null && row.requests !== null && row.errors > row.requests) {
      issues.push({ type: 'invalid-value', service, date, field: 'errors', value: row.errors, message: `errors (${row.errors}) exceed requests (${row.requests}). Errors treated as missing.` });
      row.errors = null;
    }
    parsed.push({ row, label, index });
  });

  // 4: exact duplicates
  const seen = new Set();
  const unique = [];
  for (const p of parsed) {
    const fingerprint = JSON.stringify(p.row);
    if (seen.has(fingerprint)) {
      issues.push({ type: 'duplicate', service: p.row.service, date: p.row.date, message: `Exact duplicate of another ${p.row.service} row for ${p.row.date}. Counted once.` });
      continue;
    }
    seen.add(fingerprint);
    unique.push(p);
  }

  // 5: same service + day, different values
  const groups = groupBy(unique, (p) => `${p.row.service}|${p.row.date}`);
  const settled = unique.filter((p) => groups.get(`${p.row.service}|${p.row.date}`).length === 1).map((p) => p.row);
  const profiles = profilesOf(settled);
  const kept = [];
  const setAside = [];
  for (const group of groups.values()) {
    if (group.length === 1) { kept.push(group[0].row); continue; }
    const profile = profiles.get(group[0].row.service);
    const ranked = group
      .map((p) => ({ p, d: distance(p.row, profile) }))
      .sort((a, b) => a.d - b.d);
    kept.push(ranked[0].p.row);
    for (const { p } of ranked.slice(1)) setAside.push(p);
  }

  // Annotate negative values that look like a flipped sign.
  for (const issue of issues) {
    if (issue.type !== 'invalid-value' || typeof issue.value !== 'number' || issue.value >= 0) continue;
    const typical = profiles.get(issue.service)?.[issue.field];
    if (typical && Math.abs(Math.log(-issue.value) - typical) < 0.25) {
      issue.message += ` Its size matches a normal day for ${issue.service}, so it is probably a sign error. Not corrected without confirmation.`;
    }
  }

  // 6: gaps
  kept.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
  const dates = kept.length ? dateRange(kept[0].date, kept[kept.length - 1].date) : [];
  const services = [...new Set(kept.map((r) => r.service))].sort();
  const have = new Set(kept.map((r) => `${r.service}|${r.date}`));
  const gaps = [];
  for (const service of services) {
    for (const date of dates) if (!have.has(`${service}|${date}`)) gaps.push({ service, date });
  }

  // Set-aside rows: say whose row it probably is, if a gap that day matches.
  for (const p of setAside) {
    const { row, label } = p;
    const candidates = gaps
      .filter((g) => g.date === row.date)
      .map((g) => ({ service: g.service, d: distance(row, profiles.get(g.service)) }))
      .filter((c) => c.d < MATCH_THRESHOLD)
      .sort((a, b) => a.d - b.d);
    const match = candidates[0]?.service;
    let message = `Two different ${row.service} rows for ${row.date}. Kept the one that fits ${row.service}'s usual traffic. Set aside the row labelled "${label}" (${row.requests?.toLocaleString('en-US')} requests, p95 ${row.p95_ms} ms, $${row.cost_usd}).`;
    if (match) {
      message += ` That row matches ${match}'s usual profile, and ${match} has no row that day, so it is probably ${match}'s row mislabelled. Not reassigned automatically; left out of all figures.`;
      gaps.find((g) => g.service === match && g.date === row.date).likelyRow = label;
    }
    issues.push({ type: 'conflict', service: row.service, date: row.date, likelyService: match ?? null, message });
  }

  for (const g of gaps) {
    let message = `No row for ${g.service} on ${g.date}. Left as a gap, not filled in. Daily figures use the days that exist.`;
    if (g.likelyRow) message += ` Probably the set-aside "${g.likelyRow}" row from that day.`;
    issues.push({ type: 'missing-day', service: g.service, date: g.date, message });
  }

  return {
    rows: kept,
    setAside: setAside.map((p) => ({ ...p.row, label: p.label })),
    issues,
    stats: {
      received: raw.length,
      used: kept.length,
      from: dates[0] ?? null,
      to: dates[dates.length - 1] ?? null,
      services,
    },
  };
}

// ---- helpers ---------------------------------------------------------------

export function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function dateRange(from, to) {
  const out = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function describe(field) {
  return { requests: 'volume and error-rate figures', errors: 'error-rate figures', p95_ms: 'latency figures', cost_usd: 'spend figures' }[field];
}

function groupBy(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const k = keyOf(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

// Median of log(value) per profile field, per service.
function profilesOf(rows) {
  const byService = groupBy(rows, (r) => r.service);
  const out = new Map();
  for (const [service, list] of byService) {
    const profile = {};
    for (const f of PROFILE) {
      const logs = list.map((r) => r[f]).filter((v) => v > 0).map(Math.log);
      profile[f] = logs.length ? median(logs) : null;
    }
    out.set(service, profile);
  }
  return out;
}

// Mean absolute log distance between a row and a profile (0 = identical).
function distance(row, profile) {
  if (!profile) return Infinity;
  const parts = PROFILE
    .filter((f) => row[f] > 0 && profile[f] !== null)
    .map((f) => Math.abs(Math.log(row[f]) - profile[f]));
  return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : Infinity;
}

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
