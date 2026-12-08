// One command: `npm start` (or `node server.js`). No dependencies.

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanUsage } from './src/clean.js';
import { createDataset } from './src/metrics.js';
import { handleApi } from './src/api.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const dataFile = process.env.DATA_FILE || path.join(root, 'data', 'service-usage.json');
const port = Number(process.env.PORT) || 3000;

// The data is a static export, so clean it once at startup.
const dataset = createDataset(cleanUsage(JSON.parse(readFileSync(dataFile, 'utf8'))));
console.log(`Loaded ${dataset.received} rows, using ${dataset.used} (${dataset.issues.length} data issues handled; see /api/quality).`);

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });

  if (url.pathname.startsWith('/api/')) {
    try {
      const { status, body } = handleApi(url.pathname, url.searchParams, dataset);
      return send(res, status, body);
    } catch (err) {
      console.error(err);
      return send(res, 500, { error: 'Something went wrong on our side' });
    }
  }

  // Static files from ./public, never outside it.
  const file = path.normalize(path.join(publicDir, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(publicDir + path.sep)) return send(res, 404, { error: 'Not found' });
  try {
    const content = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(content);
  } catch {
    send(res, 404, { error: 'Not found' });
  }
});

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

server.listen(port, () => console.log(`Dashboard: http://localhost:${port}`));
