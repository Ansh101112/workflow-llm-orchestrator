// The sandbox the file tools are allowed inside, and the two things that can
// back it.
//
// This exists so the file tools have exactly one implementation. The engine
// runs in two places -- Node, and a browser tab with no filesystem at all --
// and the alternative was a second copy of read_file/write_file for the browser
// with a second copy of the path checks in it. Path checks that exist twice are
// path checks that eventually disagree, and the one that matters is the one
// that stops `../../secrets`.
//
// So: the rules live here, in code that imports nothing. What changes between
// the two environments is where the bytes are kept, which is the part that
// genuinely differs.

export interface WorkspaceFile {
  path: string;
  content: string;
}

export interface Workspace {
  /** Read a file. Throws if it does not exist. */
  read(path: string): Promise<string>;
  /** Write a file, creating any parent directories. */
  write(path: string, content: string): Promise<void>;
  /** Names directly inside a directory. `''` or `'.'` means the root. */
  list(dir: string): Promise<string[]>;
  /** Empty the workspace, then write these files into it. */
  reset(seed?: Record<string, string>): Promise<void>;
  /** Everything currently in the workspace, for showing what a run left behind. */
  snapshot(maxBytes?: number): Promise<WorkspaceFile[]>;
}

/**
 * Turn a caller-supplied path into a canonical workspace-relative one, or
 * throw.
 *
 * `..` is rejected when it would climb past the root, rather than being
 * stripped and allowed through. Silently rewriting `../../etc/passwd` into
 * `etc/passwd` turns an attempt to escape into a successful read of a different
 * file, which is worse than refusing.
 *
 * `a/../b` is fine and normalises to `b` -- it never leaves the sandbox.
 */
export function safePath(p: unknown): string {
  const rel = normalize(p);
  if (!rel) throw new Error(`path must name a file: ${String(p)}`);
  return rel;
}

/** Same rules, but the root itself is a legal answer. Used for listing. */
export function safeDir(p: unknown): string {
  if (p === undefined || p === null || p === '' || p === '.') return '';
  return normalize(p);
}

function normalize(p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) {
    throw new Error('path must be a non-empty string');
  }
  // Backslashes are separators on Windows, so a check that only understands
  // forward slashes would miss `..\..\secrets` there.
  const raw = p.replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) {
    throw new Error(`absolute paths are not allowed: ${p}`);
  }

  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) throw new Error(`path escapes the workspace sandbox: ${p}`);
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join('/');
}

const DEFAULT_MAX_BYTES = 4000;

/**
 * A workspace held in a Map.
 *
 * Used by the browser build, where there is no filesystem, and by any test that
 * would rather not touch a real one. Directories are implied by path prefixes
 * -- there is nothing to create and nothing to leave behind.
 */
export class MemoryWorkspace implements Workspace {
  private files = new Map<string, string>();

  constructor(seed: Record<string, string> = {}) {
    for (const [path, content] of Object.entries(seed)) this.files.set(safePath(path), content);
  }

  async read(path: string): Promise<string> {
    const key = safePath(path);
    const content = this.files.get(key);
    if (content === undefined) throw new Error(`no such file: ${key}`);
    return content;
  }

  async write(path: string, content: string): Promise<void> {
    this.files.set(safePath(path), content);
  }

  async list(dir: string): Promise<string[]> {
    const base = safeDir(dir);
    const prefix = base ? `${base}/` : '';
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      // Only the first segment, so listing a directory does not recurse.
      names.add(rest.split('/')[0]);
    }
    return [...names].sort();
  }

  async reset(seed: Record<string, string> = {}): Promise<void> {
    this.files.clear();
    for (const [path, content] of Object.entries(seed)) this.files.set(safePath(path), content);
  }

  async snapshot(maxBytes = DEFAULT_MAX_BYTES): Promise<WorkspaceFile[]> {
    return [...this.files.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, content]) => ({ path, content: truncate(content, maxBytes) }));
  }
}

export function truncate(content: string, maxBytes: number): string {
  return content.length > maxBytes
    ? `${content.slice(0, maxBytes)}\n...[truncated]`
    : content;
}
