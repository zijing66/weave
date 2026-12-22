import { createHash } from 'node:crypto';
import type {
  BaselineDocEntry,
  BaselineModuleCandidate,
  BaselinePackage,
  BaselineRuleCandidate,
  DocRef,
} from '@weavecode/core';

function idOf(prefix: string, key: string): string {
  return `${prefix}-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function countUnder(files: readonly string[], root: string): number {
  if (root === '.') return files.length;
  const prefix = `${root}/`;
  return files.filter((f) => f.startsWith(prefix)).length;
}

export function buildModuleCandidates(
  packages: readonly BaselinePackage[],
  files: readonly string[],
): BaselineModuleCandidate[] {
  const candidates: BaselineModuleCandidate[] = [];
  if (packages.length > 0) {
    for (const pkg of packages) {
      candidates.push({
        id: idOf('baseline-module', `package:${pkg.root}`),
        name: pkg.name,
        root: pkg.root,
        kind: 'package',
        status: 'proposed',
        fileCount: countUnder(files, pkg.root),
        evidence: pkg.evidence,
      });
    }
  } else {
    const byDir = new Map<string, string[]>();
    for (const file of files) {
      const slash = file.indexOf('/');
      if (slash <= 0) continue;
      const dir = file.slice(0, slash);
      if (dir.startsWith('.')) continue;
      const list = byDir.get(dir) ?? [];
      list.push(file);
      byDir.set(dir, list);
    }
    for (const [dir, dirFiles] of byDir) {
      if (dirFiles.length < 2) continue;
      candidates.push({
        id: idOf('baseline-module', `directory:${dir}`),
        name: dir,
        root: dir,
        kind: 'directory',
        status: 'proposed',
        fileCount: dirFiles.length,
        evidence: { file: dirFiles[0]!, line: 1, kind: 'directory-cluster' },
      });
    }
  }
  candidates.sort((a, b) => a.root.localeCompare(b.root) || a.name.localeCompare(b.name));
  return candidates;
}

const RULE_SEEDS: Array<{
  id: string;
  title: string;
  refs: Array<{ file: string; section: string; quote?: string }>;
}> = [
  {
    id: 'arch.core-no-outbound',
    title: 'core 零外向依赖',
    refs: [
      { file: 'CLAUDE.md', section: '## Architecture', quote: '依赖硬约束' },
      { file: 'docs/ARCHITECTURE.md', section: '## 一、包结构与依赖' },
    ],
  },
  {
    id: 'arch.web-type-only-core-harness',
    title: 'web 仅 import type 引用 core/harness',
    refs: [{ file: 'CLAUDE.md', section: '## Architecture', quote: '依赖硬约束' }],
  },
  {
    id: 'arch.server-no-harness-branches',
    title: 'server/cli/web 不按 harness 名分支',
    refs: [
      { file: 'CLAUDE.md', section: '## Architecture', quote: 'harness 抽象纪律与 API 上下文契约' },
    ],
  },
  {
    id: 'arch.sse-single-channel',
    title: 'dashboard 单一 SSE 通道',
    refs: [{ file: 'CLAUDE.md', section: '## Architecture', quote: 'SSE 单通道' }],
  },
  {
    id: 'arch.mcp-registry-closure',
    title: '内置 MCP 注册表与路由闭合',
    refs: [{ file: 'CLAUDE.md', section: '## Architecture', quote: '内置 MCP 由 daemon 托管' }],
  },
];

export function buildRuleCandidates(docRefs: readonly BaselineDocEntry[]): BaselineRuleCandidate[] {
  const knownFiles = new Set(docRefs.map((d) => d.file));
  return RULE_SEEDS.map((seed) => {
    const refs: DocRef[] = [];
    for (const ref of seed.refs) {
      if (!knownFiles.has(ref.file)) continue;
      const doc = docRefs.find((d) => d.file === ref.file);
      const heading = ref.section
        ? doc?.headings.find((h) => ref.section!.startsWith('#'.repeat(h.level)) && ref.section === `${'#'.repeat(h.level)} ${h.text}`)
        : undefined;
      refs.push({
        file: ref.file,
        section: ref.section,
        quote: ref.quote,
        line: heading?.line,
      });
    }
    return {
      id: seed.id,
      title: seed.title,
      status: 'proposed' as const,
      docRefs: refs,
    };
  });
}
