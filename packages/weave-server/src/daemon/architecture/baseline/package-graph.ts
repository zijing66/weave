import path from 'node:path';
import type {
  BaselineKeyFile,
  BaselinePackage,
  BaselinePackageEdge,
  BaselineTsconfigAlias,
  Evidence,
} from '@weavecode/core';
import type { WorkspaceReader } from './scan-files.js';

export interface PackageGraphResult {
  packages: BaselinePackage[];
  packageEdges: BaselinePackageEdge[];
  tsconfigAliases: BaselineTsconfigAlias[];
  keyFiles: BaselineKeyFile[];
  warnings: string[];
}

interface ParsedTsconfig {
  file: string;
  dir: string;
  compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
  references?: Array<{ path: string; line: number }>;
}

function stripJsonc(raw: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (lineComment) {
      if (ch === '\n') {
        lineComment = false;
        out += ch;
      } else out += ' ';
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        out += '  ';
        i++;
      } else out += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      out += '  ';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      out += '  ';
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function lineOf(content: string, needle: string): number {
  const idx = content.indexOf(needle);
  if (idx < 0) return 1;
  return content.slice(0, idx).split('\n').length;
}

function evidenceAt(file: string, content: string, needle: string): Evidence {
  return { file, line: lineOf(content, needle), kind: 'config' };
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stripJsonc(content));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isStringMap(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export async function buildPackageGraph(
  files: readonly string[],
  reader: WorkspaceReader,
): Promise<PackageGraphResult> {
  const warnings: string[] = [];
  const keyFiles: BaselineKeyFile[] = [];
  const packageJsonFiles: string[] = [];
  const tsconfigFiles: string[] = [];

  for (const file of files) {
    const base = path.posix.basename(file);
    if (base === 'package.json') packageJsonFiles.push(file);
    else if (base === 'pnpm-workspace.yaml' || base === 'pnpm-workspace.yml') {
      keyFiles.push({ file, kind: 'workspace' });
    } else if (/^(tsconfig|jsconfig).*\.json$/.test(base)) {
      tsconfigFiles.push(file);
    }
  }

  const packages: BaselinePackage[] = [];
  const byRoot = new Map<string, BaselinePackage>();
  const depRecords: Array<{
    from: string;
    dep: string;
    kind: BaselinePackageEdge['kind'];
    file: string;
    content: string;
  }> = [];

  for (const file of packageJsonFiles.sort()) {
    keyFiles.push({ file, kind: 'package' });
    const content = await reader.read(file);
    if (content === null) {
      warnings.push(`unreadable:${file}`);
      continue;
    }
    const json = parseJsonObject(content);
    if (!json) {
      warnings.push(`invalid-json:${file}`);
      continue;
    }
    const name = typeof json.name === 'string' && json.name.trim() ? json.name.trim() : file;
    const root = path.posix.dirname(file) === '.' ? '.' : path.posix.dirname(file);
    const version = typeof json.version === 'string' ? json.version : null;
    const isPrivate = json.private === true;
    const pkg: BaselinePackage = {
      name,
      version,
      root,
      private: isPrivate,
      evidence: evidenceAt(file, content, '"name"'),
    };
    packages.push(pkg);
    byRoot.set(root, pkg);
    for (const [field, kind] of [
      ['dependencies', 'dependency'],
      ['devDependencies', 'devDependency'],
      ['peerDependencies', 'peerDependency'],
      ['optionalDependencies', 'optionalDependency'],
    ] as const) {
      const deps = json[field];
      if (!isStringMap(deps)) continue;
      for (const dep of Object.keys(deps)) {
        depRecords.push({ from: name, dep, kind, file, content });
      }
    }
  }

  const packageNames = new Set(packages.map((p) => p.name));
  const packageEdges: BaselinePackageEdge[] = [];
  for (const rec of depRecords) {
    if (!packageNames.has(rec.dep) || rec.dep === rec.from) continue;
    packageEdges.push({
      from: rec.from,
      to: rec.dep,
      kind: rec.kind,
      evidence: evidenceAt(rec.file, rec.content, `"${rec.dep}"`),
    });
  }

  const tsconfigAliases: BaselineTsconfigAlias[] = [];
  const parsedTsconfigs: ParsedTsconfig[] = [];
  for (const file of tsconfigFiles.sort()) {
    keyFiles.push({ file, kind: 'tsconfig' });
    const content = await reader.read(file);
    if (content === null) continue;
    const json = parseJsonObject(content);
    if (!json) {
      warnings.push(`invalid-json:${file}`);
      continue;
    }
    const dir = path.posix.dirname(file) === '.' ? '.' : path.posix.dirname(file);
    const compilerOptions = isStringMap(json.compilerOptions)
      ? (json.compilerOptions as Record<string, unknown>)
      : undefined;
    const paths = compilerOptions && isStringMap(compilerOptions.paths)
      ? (compilerOptions.paths as Record<string, unknown>)
      : undefined;
    const parsed: ParsedTsconfig = { file, dir };
    if (compilerOptions) {
      parsed.compilerOptions = {
        baseUrl: typeof compilerOptions.baseUrl === 'string' ? compilerOptions.baseUrl : undefined,
        paths: paths
          ? Object.fromEntries(
              Object.entries(paths).map(([k, v]) => [
                k,
                Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [],
              ]),
            )
          : undefined,
      };
      if (parsed.compilerOptions.paths) {
        for (const [alias, targets] of Object.entries(parsed.compilerOptions.paths)) {
          tsconfigAliases.push({
            file,
            alias,
            targets,
            evidence: evidenceAt(file, content, `"${alias}"`),
          });
        }
      }
    }
    if (Array.isArray(json.references)) {
      parsed.references = [];
      for (const ref of json.references) {
        if (!isStringMap(ref) || typeof ref.path !== 'string') continue;
        const line = lineOf(content, `"${ref.path}"`);
        parsed.references.push({ path: ref.path, line });
      }
    }
    parsedTsconfigs.push(parsed);
  }

  for (const tc of parsedTsconfigs) {
    for (const ref of tc.references ?? []) {
      const targetDir = path.posix.normalize(path.posix.join(tc.dir, ref.path));
      const targetPkg = byRoot.get(targetDir);
      const owner = byRoot.get(tc.dir);
      if (!targetPkg || !owner) continue;
      packageEdges.push({
        from: owner.name,
        to: targetPkg.name,
        kind: 'tsconfig-reference',
        evidence: { file: tc.file, line: ref.line, kind: 'tsconfig-reference' },
      });
    }
  }

  packages.sort((a, b) => a.root.localeCompare(b.root) || a.name.localeCompare(b.name));
  packageEdges.sort((a, b) =>
    a.from.localeCompare(b.from) ||
    a.to.localeCompare(b.to) ||
    a.kind.localeCompare(b.kind) ||
    a.evidence.file.localeCompare(b.evidence.file) ||
    a.evidence.line - b.evidence.line,
  );
  tsconfigAliases.sort((a, b) =>
    a.file.localeCompare(b.file) || a.alias.localeCompare(b.alias),
  );
  keyFiles.sort((a, b) => a.file.localeCompare(b.file));

  return { packages, packageEdges, tsconfigAliases, keyFiles, warnings };
}
