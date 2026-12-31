import { describe, expect, it } from 'vitest';
import type { SessionArtifact } from '@/lib/api';
import { buildArtifactForest, defaultCollapsedKeys } from '../outputs-tree';

const artifact = (path: string): SessionArtifact => ({
  artifactId: path,
  path,
  scope: 'project',
  ext: 'md',
  name: path.split('/').pop() ?? path,
  status: 'active',
  size: 1,
  mtime: '2026-12-31T00:00:00.000Z',
  firstSeenAt: '2026-12-31T00:00:00.000Z',
  lastSeenAt: '2026-12-31T00:00:00.000Z',
  lastSourceKind: 'write',
  lastSourceSummary: '',
});

describe('outputs tree default expansion', () => {
  it('只展开到第一层直接含文件的目录，其下子目录折叠', () => {
    const forest = buildArtifactForest([
      artifact('/a/b/c/file.md'),
      artifact('/a/b/c/sub/deep.md'),
    ]);
    const collapsed = defaultCollapsedKeys(forest);
    expect(collapsed.has('/a')).toBe(false);
    expect(collapsed.has('/a/b')).toBe(false);
    expect(collapsed.has('/a/b/c')).toBe(false);
    expect(collapsed.has('/a/b/c/sub')).toBe(true);
  });
});
