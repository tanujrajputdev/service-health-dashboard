// End to end on the real export: what the page will show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanUsage } from '../src/clean.js';
import { aggregate, createDataset } from '../src/metrics.js';
import { handleApi } from '../src/api.js';

const raw = JSON.parse(readFileSync(new URL('../data/service-usage.json', import.meta.url), 'utf8'));
const ds = createDataset(cleanUsage(raw));
const get = (path, query = '') => handleApi(path, new URLSearchParams(query), ds);

test('the export cleans to one row per service per day, minus one real gap', () => {
  assert.equal(raw.length, 241);
  assert.equal(ds.used, 239); // 8 services x 30 days, less web-gateway on Oct 19
  assert.equal(ds.services.length, 8);
  const keys = [...ds.byService.values()].flat().map((r) => `${r.service}|${r.date}`);
  assert.equal(new Set(keys).size, keys.length, 'no duplicate service-days');
  const kinds = ds.issues.map((i) => i.type).sort();
  assert.deepEqual(kinds, ['conflict', 'duplicate', 'invalid-value', 'missing-day', 'missing-value', 'missing-value', 'renamed']);
});

test('the mislabelled Oct 19 row is attributed to web-gateway, but not counted anywhere', () => {
  const conflict = ds.issues.find((i) => i.type === 'conflict');
  assert.equal(conflict.likelyService, 'web-gateway');
  const payments19 = ds.byService.get('payments-api').filter((r) => r.date === '2026-10-19');
  assert.equal(payments19.length, 1);
  assert.equal(payments19[0].requests, 95_398);
});

test('error rate is weighted by traffic, not an average of daily rates', () => {
  const rows = [
    { service: 'x', requests: 1000, errors: 10, p95_ms: 1, cost_usd: 1 }, // 1%
    { service: 'x', requests: 9000, errors: 0, p95_ms: 1, cost_usd: 1 }, //  0%
  ];
  assert.equal(aggregate(rows).errorRate, 10 / 10_000); // 0.1%, not 0.5%
});

test('the page flags search, and only search, as getting worse', () => {
  const { attention } = get('/api/summary').body;
  assert.deepEqual(attention.items.map((i) => i.service), ['search']);
  const [item] = attention.items;
  assert.equal(item.level, 'critical');
  assert.deepEqual(item.reasons.map((r) => r.metric).sort(), ['errorRate', 'p95']);
  assert.equal(item.reasons.find((r) => r.metric === 'p95').current, 1102);
  assert.equal(item.stillRising, true);
});

test('quiet weeks raise no flags', () => {
  for (const [from, to] of [['2026-10-08', '2026-10-14'], ['2026-10-15', '2026-10-21']]) {
    const { services } = get('/api/summary', `from=${from}&to=${to}`).body;
    assert.deepEqual(services.filter((s) => s.status.level !== 'ok').map((s) => s.name), [], `${from}..${to}`);
  }
});

test('a missing day does not read as a drop in traffic', () => {
  // web-gateway's window containing the Oct 19 gap vs the week before it.
  const { services } = get('/api/summary', 'service=web-gateway&from=2026-10-19&to=2026-10-25').body;
  assert.equal(services[0].current.days.rows, 6);
  assert.ok(Math.abs(services[0].change.requestsPerDay) < 0.1, 'per-day rate is comparable despite the gap');
});

test('the API rejects bad filters with a 400 and a reason', () => {
  assert.equal(get('/api/summary', 'service=nope').status, 400);
  assert.equal(get('/api/summary', 'from=2026-09-01').status, 400);
  assert.equal(get('/api/summary', 'from=2026-10-20&to=2026-10-10').status, 400);
  assert.equal(get('/api/summary', 'to=yesterday').status, 400);
  assert.equal(get('/api/nothing').status, 404);
  assert.equal(get('/api/summary', 'service=Search').status, 200, 'service names are case-insensitive');
});

test('defaults to the latest 7 days, compared with the 7 before', () => {
  const { query, comparison } = get('/api/summary').body;
  assert.deepEqual(query, { service: 'all', from: '2026-10-24', to: '2026-10-30', days: 7 });
  assert.deepEqual(comparison, { from: '2026-10-17', to: '2026-10-23' });
});
