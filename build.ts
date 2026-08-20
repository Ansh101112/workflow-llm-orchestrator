// Bundles the engine for the browser, and serves the site while you work on it.
//
//   node build.ts            build engine.js
//   node build.ts --serve    build, watch, and serve on http://localhost:3000
//   node build.ts --stage    build, then copy the site into _site/ for deploying
//
// esbuild is the only build dependency in the project, and it exists for one
// reason: browsers cannot load TypeScript. Nothing here transforms the engine or
// swaps anything out for a browser-friendly version -- web/browser.ts pulls in
// the same modules the CLI does and hands them a MemoryWorkspace.
//
// The site lives at the repository root rather than in a subfolder, because
// GitHub Pages can be configured to publish either a built artifact or the
// branch as-is, and this layout serves correctly under both. A deployment that
// only works on one of two settings is a deployment that breaks the first time
// somebody touches the setting.

import { build, context } from 'esbuild';
import { createServer } from 'node:http';
import { readFile, stat, mkdir, copyFile, rm } from 'node:fs/promises';
import { extname, resolve, normalize, sep, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const serve = process.argv.includes('--serve');
const stage = process.argv.includes('--stage');

/** Everything the published site consists of. Nothing else gets deployed. */
export const SITE_FILES = ['index.html', 'app.js', 'styles.css', 'engine.js', '.nojekyll'];

const options = {
  entryPoints: [resolve(ROOT, 'web/browser.ts')],
  outfile: resolve(ROOT, 'engine.js'),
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

if (serve) {
  const ctx = await context(options);
  await ctx.watch();
  serveStatic();
} else {
  const result = await build(options);
  if (result.errors.length) process.exit(1);
  if (stage) await stageSite();
}

/** Copy just the site into _site/, so a deploy never uploads the whole repo. */
async function stageSite(): Promise<void> {
  const out = resolve(ROOT, '_site');
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const name of SITE_FILES) {
    await copyFile(resolve(ROOT, name), join(out, name));
  }
  console.log(`staged ${SITE_FILES.length} files into _site/`);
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
  // Only the published files are reachable. The repository root is also the
  // site root now, and a dev server that will hand out src/ or .env on request
  // is a bad habit even on localhost.
  const allowed = new Set([...SITE_FILES, 'engine.js.map']);

  createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
    const file = resolve(ROOT, normalize(rel));

    if ((file !== ROOT && !file.startsWith(ROOT + sep)) || !allowed.has(normalize(rel))) {
      res.statusCode = 404;
      res.end('not found');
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
