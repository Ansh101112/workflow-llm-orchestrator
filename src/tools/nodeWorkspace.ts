// The Workspace backed by a real directory.
//
// The only file in the tool layer that imports node:*. Keeping it separate is
// what lets the browser build pull in the engine without pulling in a
// filesystem it does not have.

import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import {
  safePath, safeDir, truncate,
  type Workspace, type WorkspaceFile,
} from './workspace.ts';

export class NodeWorkspace implements Workspace {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** Every path goes through the shared checks before it becomes an absolute one. */
  private abs(path: string): string {
    return resolve(this.root, safePath(path));
  }

  async read(path: string): Promise<string> {
    return await readFile(this.abs(path), 'utf8');
  }

  async write(path: string, content: string): Promise<void> {
    const full = this.abs(path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }

  async list(dir: string): Promise<string[]> {
    const rel = safeDir(dir);
    return (await readdir(rel ? resolve(this.root, rel) : this.root)).sort();
  }

  async reset(seed: Record<string, string> = {}): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
    await mkdir(this.root, { recursive: true });
    for (const [path, content] of Object.entries(seed)) await this.write(path, content);
  }

  async snapshot(maxBytes = 4000): Promise<WorkspaceFile[]> {
    const out: WorkspaceFile[] = [];
    const walk = async (rel: string): Promise<void> => {
      const here = rel ? resolve(this.root, rel) : this.root;
      for (const name of (await readdir(here)).sort()) {
        const childRel = rel ? `${rel}/${name}` : name;
        const info = await stat(join(here, name)).catch(() => null);
        if (!info) continue;
        if (info.isDirectory()) {
          await walk(childRel);
          continue;
        }
        const content = await readFile(join(here, name), 'utf8').catch(() => null);
        // Skip anything that is not text rather than filling the UI with mojibake.
        if (content !== null) out.push({ path: childRel, content: truncate(content, maxBytes) });
      }
    };
    await walk('').catch(() => {});
    return out;
  }

  /** Remove the directory entirely. Nothing else needs this, so it is not on the interface. */
  async destroy(): Promise<void> {
    await rm(this.root, { recursive: true, force: true }).catch(() => {});
  }
}
