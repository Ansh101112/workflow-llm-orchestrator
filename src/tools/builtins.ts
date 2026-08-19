import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { resolve, relative, dirname, isAbsolute } from 'node:path';
import type { ToolSpec } from '../types.ts';

/**
 * The built-in tool surface.
 *
 * Two properties matter more than breadth here:
 *  - **No `eval`.** `calculator` runs a shunting-yard parser, not the JS engine.
 *    A planner-authored string is untrusted input; handing it to `eval` turns a
 *    hallucination into arbitrary code execution.
 *  - **Filesystem tools are sandboxed** to an explicit workspace root, with
 *    traversal (`../`) rejected rather than normalised away.
 */

export interface BuiltinOptions {
  /** Root every file tool is confined to. */
  workspace: string;
  /** URL -> canned response body, so evals run offline and deterministically. */
  httpFixtures?: Record<string, string>;
  /** Set false to forbid real network egress entirely. */
  allowNetwork?: boolean;
}

export function builtinTools(opts: BuiltinOptions): ToolSpec[] {
  const root = resolve(opts.workspace);

  const safePath = (p: unknown): string => {
    if (typeof p !== 'string' || !p.trim()) throw new Error('path must be a non-empty string');
    if (isAbsolute(p)) throw new Error(`absolute paths are not allowed: ${p}`);
    const full = resolve(root, p);
    const rel = relative(root, full);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`path escapes the workspace sandbox: ${p}`);
    }
    return full;
  };

  return [
    {
      name: 'calculator',
      description: 'Evaluate an arithmetic expression. Supports + - * / % ^ and parentheses.',
      costHint: 'free',
      parameters: {
        expression: { type: 'string', description: 'e.g. "17 / 100 * 4820"' },
      },
      async run(args) {
        return evalExpression(String(args.expression));
      },
    },

    {
      name: 'aggregate',
      description: 'Extract every number from a blob of text and reduce it (sum, mean, min, max, count).',
      costHint: 'free',
      parameters: {
        text: { type: 'string', description: 'text or CSV containing numbers' },
        op: { type: 'string', description: 'sum | mean | min | max | count' },
      },
      async run(args) {
        const nums = String(args.text)
          .match(/-?\d+(?:\.\d+)?/g)
          ?.map(Number) ?? [];
        if (!nums.length) throw new Error('no numbers found in text');
        switch (String(args.op)) {
          case 'sum': return nums.reduce((a, b) => a + b, 0);
          case 'mean': return nums.reduce((a, b) => a + b, 0) / nums.length;
          case 'min': return Math.min(...nums);
          case 'max': return Math.max(...nums);
          case 'count': return nums.length;
          default: throw new Error(`unsupported op "${args.op}"`);
        }
      },
    },

    {
      name: 'json_extract',
      description: 'Read a dotted path out of a JSON value, e.g. "user.address.city" or "items[0].id".',
      costHint: 'free',
      parameters: {
        data: { type: 'string', description: 'JSON text, or a {{step}} reference to it' },
        path: { type: 'string', description: 'dotted path; empty string returns the whole value' },
      },
      async run(args) {
        const raw = args.data;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return getPath(parsed, String(args.path ?? ''));
      },
    },

    {
      name: 'string_transform',
      description: 'Transform text: upper, lower, trim, slug, wordcount, reverse.',
      costHint: 'free',
      parameters: {
        text: { type: 'string', description: 'input text' },
        op: { type: 'string', description: 'upper | lower | trim | slug | wordcount | reverse' },
      },
      async run(args) {
        const t = String(args.text);
        switch (String(args.op)) {
          case 'upper': return t.toUpperCase();
          case 'lower': return t.toLowerCase();
          case 'trim': return t.trim();
          case 'slug': return t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          case 'wordcount': return t.trim().split(/\s+/).filter(Boolean).length;
          case 'reverse': return [...t].reverse().join('');
          default: throw new Error(`unsupported op "${args.op}"`);
        }
      },
    },

    {
      name: 'http_get',
      description: 'HTTP GET a URL and return the response body as text.',
      costHint: 'cheap',
      parameters: { url: { type: 'string', description: 'absolute http(s) URL' } },
      async run(args, ctx) {
        const url = String(args.url);
        const fixture = opts.httpFixtures?.[url];
        if (fixture !== undefined) {
          ctx.log('http_get served from fixture', { url });
          return fixture;
        }
        if (opts.allowNetwork === false) {
          throw new Error(`network disabled and no fixture registered for ${url}`);
        }
        const res = await fetch(url, { signal: ctx.signal });
        if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
        return await res.text();
      },
    },

    {
      name: 'read_file',
      description: 'Read a UTF-8 file from the workspace.',
      costHint: 'free',
      parameters: { path: { type: 'string', description: 'workspace-relative path' } },
      async run(args) {
        return await readFile(safePath(args.path), 'utf8');
      },
    },

    {
      name: 'list_files',
      description: 'List files in a workspace directory.',
      costHint: 'free',
      parameters: {
        path: { type: 'string', description: 'workspace-relative directory', required: false },
      },
      async run(args) {
        return await readdir(safePath((args.path as string) ?? '.'));
      },
    },

    {
      name: 'write_file',
      description: 'Write UTF-8 text to a workspace file, creating parent directories.',
      mutating: true,
      costHint: 'free',
      parameters: {
        path: { type: 'string', description: 'workspace-relative path' },
        content: { type: 'string', description: 'text to write' },
      },
      async run(args) {
        const full = safePath(args.path);
        await mkdir(dirname(full), { recursive: true });
        const content = typeof args.content === 'string' ? args.content : JSON.stringify(args.content);
        await writeFile(full, content, 'utf8');
        return `wrote ${content.length} bytes to ${args.path}`;
      },
    },

    {
      name: 'llm_generate',
      description: 'Ask the language model directly. Use only when no other tool fits -- summarising, rewriting, open-ended reasoning.',
      costHint: 'expensive',
      parameters: {
        prompt: { type: 'string', description: 'a self-contained instruction' },
      },
      async run(args, ctx) {
        const res = await ctx.llm.complete(
          [{ role: 'user', content: String(args.prompt) }],
          { temperature: 0.2, signal: ctx.signal },
        );
        return res.text.trim();
      },
    },
  ];
}

/* --------------------------------------------------------- helpers */

export function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const key of path.split('.').flatMap(splitIndexes)) {
    if (cur === null || cur === undefined) {
      throw new Error(`path "${path}" not found (stopped at "${key}")`);
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  if (cur === undefined) throw new Error(`path "${path}" resolved to undefined`);
  return cur;
}

function splitIndexes(seg: string): string[] {
  const parts: string[] = [];
  const m = seg.match(/^([^[]*)((?:\[\d+\])*)$/);
  if (!m) return [seg];
  if (m[1]) parts.push(m[1]);
  for (const idx of m[2].matchAll(/\[(\d+)\]/g)) parts.push(idx[1]);
  return parts;
}

/**
 * Shunting-yard arithmetic evaluator. Deliberately not `eval`: the expression
 * originates from a language model, i.e. from untrusted input.
 */
export function evalExpression(expr: string): number {
  // Scan with a sticky regex rather than String.match: match() silently drops
  // anything it does not recognise, so "process.exit(1)" would tokenise to
  // ["(", "1", ")"] and quietly evaluate to 1. Unknown input must be an error,
  // not a number.
  const scanner = /\d+\.?\d*|[-+*/%^()]|\s+/y;
  const tokens: string[] = [];
  let pos = 0;
  while (pos < expr.length) {
    scanner.lastIndex = pos;
    const m = scanner.exec(expr);
    if (!m) throw new Error(`unexpected token "${expr[pos]}" at position ${pos} in: ${expr}`);
    tokens.push(m[0]);
    pos = scanner.lastIndex;
  }
  if (!tokens.length) throw new Error(`cannot parse expression: ${expr}`);

  // Unary minus is its own operator ('u-'), not "0 - x". Rewriting it as a
  // binary subtraction binds it at additive precedence, so "3 * -2" parses as
  // "(3 * 0) - 2" = -2 instead of -6. Precedence sits above the binary
  // operators but below '^', which is what gives -2^2 = -(2^2) = -4.
  const prec: Record<string, number> = {
    '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, 'u-': 3, 'u+': 3, '^': 4,
  };
  const rightAssoc = new Set(['^', 'u-', 'u+']);
  const unary = new Set(['u-', 'u+']);
  const out: (number | string)[] = [];
  const ops: string[] = [];
  let prevWasValue = false;

  for (const raw of tokens) {
    const t = raw.trim();
    if (!t) continue;

    if (/^\d/.test(t)) {
      out.push(Number(t));
      prevWasValue = true;
    } else if (t === '(') {
      ops.push(t);
      prevWasValue = false;
    } else if (t === ')') {
      while (ops.length && ops[ops.length - 1] !== '(') out.push(ops.pop()!);
      if (!ops.length) throw new Error(`unbalanced parentheses in: ${expr}`);
      ops.pop();
      prevWasValue = true;
    } else if (t in prec) {
      // A '+'/'-' in operand position is unary: "-5", "3 * -2", "(-4 + 1)".
      const op = !prevWasValue && (t === '-' || t === '+') ? `u${t}` : t;
      while (ops.length) {
        const top = ops[ops.length - 1];
        if (top === '(') break;
        const higher = prec[top] > prec[op];
        const equal = prec[top] === prec[op] && !rightAssoc.has(op);
        if (!higher && !equal) break;
        out.push(ops.pop()!);
      }
      ops.push(op);
      prevWasValue = false;
    } else {
      throw new Error(`unexpected token "${t}" in expression`);
    }
  }
  while (ops.length) {
    const op = ops.pop()!;
    if (op === '(') throw new Error(`unbalanced parentheses in: ${expr}`);
    out.push(op);
  }

  const stack: number[] = [];
  for (const tok of out) {
    if (typeof tok === 'number') {
      stack.push(tok);
      continue;
    }
    if (unary.has(tok)) {
      const x = stack.pop();
      if (x === undefined) throw new Error(`malformed expression: ${expr}`);
      stack.push(tok === 'u-' ? -x : x);
      continue;
    }
    const b = stack.pop();
    const a = stack.pop();
    if (a === undefined || b === undefined) throw new Error(`malformed expression: ${expr}`);
    switch (tok) {
      case '+': stack.push(a + b); break;
      case '-': stack.push(a - b); break;
      case '*': stack.push(a * b); break;
      case '/':
        if (b === 0) throw new Error('division by zero');
        stack.push(a / b); break;
      case '%':
        if (b === 0) throw new Error('modulo by zero');
        stack.push(a % b); break;
      case '^': stack.push(a ** b); break;
    }
  }
  if (stack.length !== 1) throw new Error(`malformed expression: ${expr}`);
  return stack[0];
}
