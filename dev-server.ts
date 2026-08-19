// Local stand-in for Vercel: serves public/ and mounts the api/ handlers.
//
// The handlers are written against node:http types, which is exactly what
// Vercel's Node runtime hands them, so this runs the same code the deployment
// runs rather than an approximation of it.
//
//   node dev-server.ts        then open http://localhost:3000

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import meta from './api/meta.ts';
import harness from './api/harness.ts';
import run from './api/run.ts';

const ROOT = resolve(fileURLToPath(import.meta.url), '..');
const PUBLIC = resolve(ROOT, 'public');
const PORT = Number(process.env.PORT ?? 3000);

const ROUTES: Record<string, (req: never, res: never) => unknown> = {
  '/api/meta': meta as never,
  '/api/harness': harness as never,
  '/api/run': run as never,
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const handler = ROUTES[url.pathname];
  if (handler) {
    await (handler as (a: unknown, b: unknown) => Promise<void>)(req, res);
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const file = resolve(PUBLIC, normalize(rel));
  // Same rule as the file tools: refuse to serve outside the root rather than
  // sanitise the path and hope.
  if (file !== PUBLIC && !file.startsWith(PUBLIC + sep)) {
    res.statusCode = 403;
    res.end('forbidden');
    return;
  }

  try {
    await stat(file);
    res.statusCode = 200;
    res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
    res.end(await readFile(file));
  } catch {
    res.statusCode = 404;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('not found');
  }
}).listen(PORT, () => {
  console.log(`dev server on http://localhost:${PORT}`);
});
