// The HTTP API as a pure function: (pathname, searchParams, dataset) -> { status, body }.
// Kept separate from the server so it can be tested without opening a port.

import { isIsoDate } from './clean.js';
import { addDays, buildSummary, findAttention } from './metrics.js';

export const DEFAULT_DAYS = 7;

export function handleApi(pathname, params, ds) {
  try {
    switch (pathname) {
      case '/api/summary': {
        const q = readQuery(params, ds);
        return ok({
          meta: meta(ds),
          ...buildSummary(ds, q),
          attention: findAttention(ds, DEFAULT_DAYS),
        });
      }
      case '/api/usage': {
        const { service, from, to } = readQuery(params, ds);
        const names = service === 'all' ? ds.services : [service];
        const rows = names.flatMap((n) => ds.byService.get(n)).filter((r) => r.date >= from && r.date <= to);
        rows.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
        return ok({ query: { service, from, to }, rows });
      }
      case '/api/quality':
        return ok({ meta: meta(ds), issues: ds.issues, setAside: ds.setAside });
      default:
        return { status: 404, body: { error: `No such endpoint: ${pathname}` } };
    }
  } catch (err) {
    if (err instanceof BadRequest) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

class BadRequest extends Error {}

// Defaults to all services over the latest DEFAULT_DAYS days of data.
function readQuery(params, ds) {
  const service = (params.get('service') || 'all').trim().toLowerCase();
  if (service !== 'all' && !ds.byService.has(service)) {
    throw new BadRequest(`Unknown service "${service}". Known: ${ds.services.join(', ')}`);
  }
  const to = checkDate('to', params.get('to') || ds.to, ds);
  const from = checkDate('from', params.get('from') || maxDate(ds.from, addDays(to, -(DEFAULT_DAYS - 1))), ds);
  if (from > to) throw new BadRequest('"from" must not be after "to"');
  return { service, from, to };
}

function checkDate(name, v, ds) {
  if (!isIsoDate(v)) throw new BadRequest(`"${name}" must be a date like 2026-10-30`);
  if (v < ds.from || v > ds.to) throw new BadRequest(`"${name}" must be between ${ds.from} and ${ds.to}`);
  return v;
}

function meta(ds) {
  return {
    from: ds.from,
    to: ds.to,
    services: ds.services.map((name) => ({ name, region: ds.regions[name] })),
    rowsReceived: ds.received,
    rowsUsed: ds.used,
  };
}

const ok = (body) => ({ status: 200, body });
const maxDate = (a, b) => (a > b ? a : b);
