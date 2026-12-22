import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dump as yamlDump, load as yamlLoad } from 'js-yaml';
import type { DocRef } from '@weavecode/core';
import { ArchitectureError } from '../service-errors.js';
import { isInsideRoot } from '../baseline/scan-files.js';

export type KnowledgeSubdir = 'modules' | 'contracts' | 'rules' | 'proposals' | 'exceptions' | 'decisions';

export function knowledgeRoot(projectRoot: string): string {
  return path.join(projectRoot, '.weave', 'architecture');
}

export function encodeIdForFile(id: string): string {
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) throw new Error('invalid id');
  return encodeURIComponent(id).replace(/[^A-Za-z0-9._%-]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function decodeIdFromFile(file: string): string {
  return decodeURIComponent(file.replace(/\.yaml$/i, ''));
}

export function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function yamlEtagOf(text: string): string {
  return sha256Buffer(text);
}

export function parseYaml<T = unknown>(text: string): T {
  try {
    return yamlLoad(text) as T;
  } catch (err) {
    throw new ArchitectureError('yaml-invalid', 400, err instanceof Error ? err.message : String(err));
  }
}

export function dumpYaml(value: unknown): string {
  return yamlDump(value, { noRefs: true, lineWidth: 120, sortKeys: false });
}

export class YamlStore {
  private readonly rootReal: string;

  constructor(readonly projectRoot: string) {
    this.rootReal = realpathSync(projectRoot);
  }

  private resolveSubpath(rel: string): string {
    const abs = path.resolve(this.rootReal, '.weave', 'architecture', rel);
    const archRoot = path.join(this.rootReal, '.weave', 'architecture');
    if (!isInsideRoot(abs, archRoot)) throw new ArchitectureError('unsupported-path', 400, 'path escapes .weave/architecture');
    const parent = path.dirname(abs);
    if (existsSync(parent)) {
      const realParent = realpathSync(parent);
      if (!isInsideRoot(realParent, archRoot)) throw new ArchitectureError('unsupported-path', 400, 'symlink escapes .weave/architecture');
    }
    return abs;
  }

  filePath(subdir: KnowledgeSubdir, fileName: string): string {
    if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
      throw new ArchitectureError('unsupported-path', 400, 'invalid knowledge file name');
    }
    return this.resolveSubpath(path.join(subdir, fileName));
  }

  idPath(subdir: KnowledgeSubdir, id: string): string {
    return this.filePath(subdir, `${encodeIdForFile(id)}.yaml`);
  }

  configPath(): string {
    return this.resolveSubpath('config.yaml');
  }

  decisionsPath(): string {
    return this.resolveSubpath('decisions/index.yaml');
  }

  readRaw(absPath: string): { text: string; etag: string } | null {
    if (!existsSync(absPath)) return null;
    const text = readFileSync(absPath, 'utf-8');
    return { text, etag: yamlEtagOf(text) };
  }

  readYamlFile<T = unknown>(absPath: string): { value: T; etag: string } | null {
    const raw = this.readRaw(absPath);
    if (!raw) return null;
    return { value: parseYaml<T>(raw.text), etag: raw.etag };
  }

  writeYamlAtomic(absPath: string, value: unknown, opts: { expectedEtag?: string | null } = {}): { etag: string; text: string } {
    const dir = path.dirname(absPath);
    mkdirSync(dir, { recursive: true });
    const existing = this.readRaw(absPath);
    if (opts.expectedEtag !== undefined && opts.expectedEtag !== null) {
      const current = existing?.etag ?? null;
      if (current !== opts.expectedEtag) {
        throw new ArchitectureError(
          'yaml-revision-conflict',
          409,
          `etag mismatch (current=${current ?? 'none'})`,
        );
      }
    }
    const text = dumpYaml(value);
    const tmp = path.join(dir, `.${path.basename(absPath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      writeFileSync(tmp, text, { encoding: 'utf-8', flag: 'wx' });
      renameSync(tmp, absPath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw err;
    }
    return { etag: yamlEtagOf(text), text };
  }

  writeTextAtomic(absPath: string, text: string, opts: { expectedEtag?: string | null } = {}): { etag: string } {
    const dir = path.dirname(absPath);
    mkdirSync(dir, { recursive: true });
    const existing = this.readRaw(absPath);
    if (opts.expectedEtag !== undefined && opts.expectedEtag !== null) {
      const current = existing?.etag ?? null;
      if (current !== opts.expectedEtag) {
        throw new ArchitectureError('yaml-revision-conflict', 409, `etag mismatch (current=${current ?? 'none'})`);
      }
    }
    const tmp = path.join(dir, `.${path.basename(absPath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      writeFileSync(tmp, text, { encoding: 'utf-8', flag: 'wx' });
      renameSync(tmp, absPath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw err;
    }
    return { etag: yamlEtagOf(text) };
  }

  listYamlNames(subdir: KnowledgeSubdir): string[] {
    const dir = this.resolveSubpath(subdir);
    if (!existsSync(dir)) return [];
    try {
      return readdirNames(dir).filter((n) => n.toLowerCase().endsWith('.yaml')).sort();
    } catch {
      return [];
    }
  }

  listFileItems<T>(
    subdir: KnowledgeSubdir,
    key: string,
    schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown; error?: unknown } },
    singleSchema?: { safeParse: (v: unknown) => { success: boolean; data?: unknown; error?: unknown } },
  ): { items: T[]; errors: Array<{ file: string; message: string }> } {
    const items: T[] = [];
    const errors: Array<{ file: string; message: string }> = [];
    for (const name of this.listYamlNames(subdir)) {
      try {
        const parsed = this.readYamlFile<Record<string, unknown>>(path.join(this.resolveSubpath(subdir), name));
        if (!parsed) continue;
        const arr = parsed.value?.[key];
        if (Array.isArray(arr)) {
          const checked = schema.safeParse({ schemaVersion: 1, [key]: arr });
          if (!checked.success || !checked.data) {
            errors.push({ file: name, message: 'schema validation failed' });
            continue;
          }
          items.push(...((checked.data as Record<string, unknown>)[key] as T[]));
        } else if (singleSchema) {
          const checked = singleSchema.safeParse(parsed.value);
          if (!checked.success || !checked.data) {
            errors.push({ file: name, message: 'schema validation failed' });
            continue;
          }
          items.push(checked.data as T);
        }
      } catch (err) {
        errors.push({ file: name, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return { items, errors };
  }
}

function readdirNames(dir: string): string[] {
  return readdirSync(dir);
}

export function docRefKey(docRef: DocRef): string {
  return JSON.stringify(docRef);
}
