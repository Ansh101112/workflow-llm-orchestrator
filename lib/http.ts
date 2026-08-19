// Request plumbing shared by the three API functions.
//
// Deliberately hand-rolled against node:http types rather than pulling in a
// framework. These handlers run on Vercel's Node runtime, which hands you a
// plain IncomingMessage/ServerResponse pair, and the local dev server hands
// over the same thing -- so one set of handlers serves both with no adapter.

import type { IncomingMessage, ServerResponse } from 'node:http';

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

const MAX_BODY_BYTES = 256 * 1024;

export function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  // Every response here is the result of running something. Caching one would
  // mean showing a visitor someone else's run.
  res.setHeader('cache-control', 'no-store');
  res.end(text);
}

export function fail(res: ServerResponse, status: number, message: string): void {
  json(res, status, { error: message });
}

// Vercel's Node helpers may already have parsed and consumed the request body.
// If they have, `req.body` is set and the stream is spent; if they have not, we
// read it ourselves. Checking first is what makes the same handler work both on
// Vercel and against a bare node:http server.
export async function readJson(req: IncomingMessage): Promise<unknown> {
  const pre = (req as IncomingMessage & { body?: unknown }).body;
  if (pre !== undefined && pre !== null) {
    if (typeof pre === 'string') {
      try {
        return JSON.parse(pre);
      } catch {
        throw new Error('request body was not valid JSON');
      }
    }
    return pre;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('request body was not valid JSON');
  }
}

// Wraps a handler so a thrown error becomes a 500 with a message instead of a
// dead socket, and so every route answers OPTIONS and rejects the wrong method
// the same way.
export function route(method: 'GET' | 'POST', handler: Handler): Handler {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method !== method) {
      fail(res, 405, `this endpoint takes ${method}`);
      return;
    }
    try {
      await handler(req, res);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) fail(res, 500, message);
      else res.end();
    }
  };
}
