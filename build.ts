// Bundles the engine for the browser, and serves public/ while you work on it.
//
//   node build.ts            build public/engine.js once
//   node build.ts --serve    build, watch, and serve on http://localhost:3000
//
// esbuild is the only build dependency in the project, and it exists for one
// reason: browsers cannot load TypeScript. Nothing here transforms the engine
// or swaps anything out for a browser-friendly version -- web/browser.ts pulls
// in the same modules the CLI does and hands them a MemoryWorkspace.

import { build, context } from 'esbuild';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, normalize, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = resolve(ROOT, 'public');
const serve = process.argv.includes('--serve');

const options = {
  entryPoints: [resolve(ROOT, 'web/browser.ts')],
  outfile: resolve(PUBLIC, 'engine.js'),
  bundle: true,
  format: 'esm' as const,
  platform: 'browser' as const,
  // Every browser that supports ES modules well enough to matter. Kept
  // conservative so the page works on a phone somebody opens the link on.
  target: ['es2022', 'chrome111', 'firefox113', 'safari16.4'],
  minify: !serve,
  sourcemap: serve,
  // Nothing should be reaching for node built-ins by the time we get here. If
  // something does, this fails the build instead of shipping a page that throws
  // on load.
  external: [],
  logLevel: 'info' as const,
};

if (!serve) {
  const result = await build(options);
  if (result.errors.length) process.exit(1);
} else {
  const ctx = await context(options);
  await ctx.watch();
  serveStatic();
}

function serveStatic(): void {
  const PORT = Number(process.env.PORT ?? 3000);
  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  };

  createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
    const file = resolve(PUBLIC, normalize(rel));
    // Same rule the file tools follow: refuse to serve outside the root rather
    // than sanitise the path and hope.
    if (file !== PUBLIC && !file.startsWith(PUBLIC + sep)) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    try {
      await stat(file);
      res.statusCode = 200;
      res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
      res.setHeader('cache-control', 'no-store');
      res.end(await readFile(file));
    } catch {
      res.statusCode = 404;
      res.end('not found');
    }
  }).listen(PORT, () => console.log(`\nharness on http://localhost:${PORT}\n`));
}
