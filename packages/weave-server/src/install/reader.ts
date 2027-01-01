import { homedir } from 'node:os';
import path from 'node:path';
import { AssetNotFoundError } from './installer.js';
import { assetSurfaces } from '../surfaces.js';
import {
  normalizeProjectRelativePath,
  openProjectFile,
  PathSecurityError,
} from '../daemon/project-path.js';

/**
 * Project file reader — serves text content of Claude Code assets for the
 * dashboard (e.g. a skill's `SKILL.md`). Pure read: the watch service observes
 * `.claude/` and `.mcp.json`, so edits made elsewhere still flow through SSE.
 *
 * Access is confined to the allowed roots: `.claude/` and `.codex/` (any
 * depth), `.weave/` (weave's own surface — the watch service observes it, so
 * the dashboard must be able to open what it lists), the MCP config
 * (`.mcp.json`), and the instruction files (`CLAUDE.md` / `AGENTS.md`).
 * Path traversal and absolute paths are rejected before touching the
 * filesystem.
 */

/** A project-relative path tried to escape its allowed roots. */
export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathEscapeError';
  }
}

/** A requested file exceeds the size cap. */
export class FileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileTooLargeError';
  }
}

export interface ProjectFile {
  content: string;
  size: number;
}

/** Maximum bytes returned by the reader (keep payloads small for the browser). */
export const MAX_BYTES = 512 * 1024;

/**
 * Resolve a project-relative path and keep it inside the project root. Rejects
 * absolute paths and any segment equal to `..`. No allowed-root narrowing —
 * callers that need it (`resolveProjectFile`) apply their own whitelist on top.
 */
export function resolveWithinProject(projectPath: string, relPath: string): string {
  let normalized: string;
  try {
    normalized = normalizeProjectRelativePath(relPath);
  } catch (err) {
    if (err instanceof PathSecurityError) {
      throw new PathEscapeError(
        err.reason === 'escape' ? `Resolved path escapes the project: "${relPath}"` : `Invalid project path: "${relPath}"`,
      );
    }
    throw err;
  }
  const abs = normalized ? path.join(projectPath, ...normalized.split('/')) : projectPath;
  const root = projectPath.endsWith(path.sep) ? projectPath : projectPath + path.sep;
  if (abs !== projectPath && !abs.startsWith(root)) {
    throw new PathEscapeError(`Resolved path escapes the project: "${relPath}"`);
  }
  return abs;
}

/**
 * Resolve a project-relative path and ensure it stays inside the allowed roots
 * (`.claude/`, `.codex/`, `.weave/`, the MCP config and the instruction files).
 */
export function resolveProjectFile(projectPath: string, relPath: string): string {
  let posix: string;
  try {
    posix = normalizeProjectRelativePath(relPath);
  } catch (err) {
    if (err instanceof PathSecurityError) {
      throw new PathEscapeError(`Invalid project path: "${relPath}"`);
    }
    throw err;
  }

  // harness 顶层目录由各资产面的 skills 根派生（`.claude` / `.codex` / `.agents`），
  // 不在 server 再列一遍。
  const harnessTops = assetSurfaces().flatMap((s) =>
    s.projectSkillsRoots().map((root) => root.split('/')[0]),
  );
  const top = posix.split('/')[0] ?? '';
  const allowed =
    posix === '.mcp.json' ||
    posix === 'CLAUDE.md' ||
    posix === 'AGENTS.md' ||
    harnessTops.includes(top) ||
    posix === '.weave' ||
    posix.startsWith('.weave/');
  if (!allowed) {
    throw new PathEscapeError(`Path is outside the allowed roots: "${relPath}"`);
  }
  return resolveWithinProject(projectPath, posix);
}

/** Read a text file from the project, enforcing the allowed-root + size limits. */
export async function readProjectFile(projectPath: string, relPath: string): Promise<ProjectFile> {
  resolveProjectFile(projectPath, relPath);
  let opened;
  try {
    opened = await openProjectFile(projectPath, normalizeProjectRelativePath(relPath));
  } catch (err) {
    if (err instanceof PathSecurityError) {
      if (err.reason === 'not_found') throw new AssetNotFoundError(`File not found: "${relPath}"`);
      throw new PathEscapeError(`Resolved path escapes the project: "${relPath}"`);
    }
    throw err;
  }
  try {
    const s = opened.stat;
    if (!s.isFile()) {
      throw new AssetNotFoundError(`Not a file: "${relPath}"`);
    }
    if (s.size > MAX_BYTES) {
      throw new FileTooLargeError(`File exceeds ${MAX_BYTES} bytes: "${relPath}"`);
    }
    const content = await opened.handle.readFile('utf-8');
    return { content, size: s.size };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/** Read a machine-level harness file (`~/.claude/…`, `~/.codex/…`).
 * Same allowed roots as the project reader — only the base changes to the
 * user's home directory. */
export async function readGlobalFile(relPath: string): Promise<ProjectFile> {
  return readProjectFile(homedir(), relPath);
}
