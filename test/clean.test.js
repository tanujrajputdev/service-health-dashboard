import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUsage } from '../src/clean.js';

// A normal week for two services, which the edge cases below are layered onto.
function week() {
  const rows = [];
  for (let d = 1; d <= 7; d++) {
    const date = `2026-10-0${d}`;
    rows.push({ date, service: 'alpha', region: 'r1', requests: 100_000 + d * 1000, errors: 100, p95_ms: 50, cost_usd: 20 });
    rows.push({ date, service: 'beta', region: 'r1', requests: 10_000 + d * 100, errors: 50, p95_ms: 400, cost_usd: 60 });
  }
  return rows;
}
const types = (issues) => issues.map((i) => i.type);

test('clean data passes through untouched', () => {
  const out = cleanUsage(week());
  assert.equal(out.rows.length, 14);
  assert.deepEqual(out.issues, []);
  assert.deepEqual(out.stats.services, ['alpha', 'beta']);
});

test('service names are trimmed and lower-cased', () => {
  const raw = week();
  raw[0].service = '  Alpha ';
  const out = cleanUsage(raw);
  assert.equal(out.rows.filter((r) => r.service === 'alpha').length, 7);
  assert.deepEqual(types(out.issues), ['renamed']);
});

test('an exact duplicate is counted once', () => {
  const raw = week();
  raw.push({ ...raw[3] });
  const out = cleanUsage(raw);
  assert.equal(out.rows.length, 14);
  assert.deepEqual(types(out.issues), ['duplicate']);
});

test('a conflicting row is set aside, never summed, and its likely owner is named', () => {
  const raw = week();
  // beta has no row on the 4th; alpha gets a second row that looks exactly like beta.
  const i = raw.findIndex((r) => r.service === 'beta' && r.date === '2026-10-04');
  const [betaRow] = raw.splice(i, 1);
  raw.push({ ...betaRow, service: 'ALPHA' });

  const out = cleanUsage(raw);
  const alpha4 = out.rows.filter((r) => r.service === 'alpha' && r.date === '2026-10-04');
  assert.equal(alpha4.length, 1, 'exactly one alpha row kept for the day');
  assert.equal(alpha4[0].requests, 104_000, 'kept the row that fits alpha, not the stray');
  assert.equal(out.setAside.length, 1);

  const conflict = out.issues.find((x) => x.type === 'conflict');
  assert.equal(conflict.likelyService, 'beta');
  const gap = out.issues.find((x) => x.type === 'missing-day');
  assert.deepEqual([gap.service, gap.date], ['beta', '2026-10-04']);
  assert.ok(!out.rows.some((r) => r.service === 'beta' && r.date === '2026-10-04'), 'gap is not filled in');
});

test('missing, negative and impossible numbers become null; the row is kept', () => {
  const raw = week();
  raw[0].p95_ms = null;
  raw[2].cost_usd = -20; // looks like a sign flip
  raw[4].errors = raw[4].requests + 1;
  raw[6].requests = 'lots';
  const out = cleanUsage(raw);
  assert.equal(out.rows.length, 14);
  const byKey = (r) => out.rows.find((x) => x.service === r.service && x.date === r.date);
  assert.equal(byKey(raw[0]).p95_ms, null);
  assert.equal(byKey(raw[2]).cost_usd, null);
  assert.equal(byKey(raw[4]).errors, null);
  assert.equal(byKey(raw[6]).requests, null);
  assert.match(out.issues.find((x) => x.field === 'cost_usd').message, /sign error/);
});

test('rows without a readable date or service are dropped', () => {
  const raw = week();
  raw.push({ date: '2026-10-32', service: 'alpha', requests: 1, errors: 0, p95_ms: 1, cost_usd: 1 });
  raw.push({ date: '2026-10-05', service: '', requests: 1, errors: 0, p95_ms: 1, cost_usd: 1 });
  raw.push(null);
  const out = cleanUsage(raw);
  assert.equal(out.rows.length, 14);
  assert.deepEqual(types(out.issues), ['invalid-row', 'invalid-row', 'invalid-row']);
});
