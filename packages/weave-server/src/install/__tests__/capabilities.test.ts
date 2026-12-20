import { describe, it, expect } from 'vitest';
import {
  HARNESS_COMPACTION,
  HARNESS_DIRS,
  HARNESS_KEYS,
  HARNESS_LIFECYCLE,
  HARNESS_SESSION_CONTROL,
} from '@weavecode/core';
import { installCapabilities, type InstallCapabilities } from '../harness-meta.js';
import { FILE_ASSET_SPECS, FILE_ASSET_CATEGORIES } from '../file-assets.js';
import { harnessDisplayName } from '../../surfaces.js';

const caps: InstallCapabilities = installCapabilities();

function surfacesOf(cat: keyof InstallCapabilities['categories']) {
  return caps.categories[cat].surfaces;
}

function scopesOf(cat: keyof InstallCapabilities['categories'], harness: string) {
  return surfacesOf(cat).find((s) => s.harness === harness)?.scopes;
}

describe('installCapabilities', () => {
  it('文件资产矩阵逐格锚定 FILE_ASSET_SPECS 落点表（有 project ⇒ 项目面、有 user ⇒ user 面）', () => {
    for (const cat of FILE_ASSET_CATEGORIES) {
      const dirs = FILE_ASSET_SPECS[cat].dirs;
      for (const harness of ['claude', 'codex'] as const) {
        const d = dirs[harness];
        const expectScopes = d
          ? [...(d.project ? (['project'] as const) : []), ...(d.user ? (['user'] as const) : [])]
          : undefined;
        expect(scopesOf(cat, harness), `${cat}/${harness}`).toEqual(expectScopes);
      }
    }
  });

  it('workflow/rule 仅项目（无 user 落点 → 全局拒）', () => {
    expect(scopesOf('workflow', 'claude')).toEqual(['project']);
    expect(scopesOf('rule', 'claude')).toEqual(['project']);
  });

  it('command/agent/output-style claude 双范围、无 codex 面', () => {
    for (const cat of ['command', 'agent', 'output-style'] as const) {
      expect(scopesOf(cat, 'claude')).toEqual(['project', 'user']);
      expect(scopesOf(cat, 'codex')).toBeUndefined();
    }
  });

  it('skill 双 harness 双范围', () => {
    expect(scopesOf('skill', 'claude')).toEqual(['project', 'user']);
    expect(scopesOf('skill', 'codex')).toEqual(['project', 'user']);
  });

  it('mcp 面由资产面派生：claude 三范围（project/local/user）、codex 项目 + 用户级', () => {
    expect(scopesOf('mcp', 'claude')).toEqual(['project', 'local', 'user']);
    expect(scopesOf('mcp', 'codex')).toEqual(['project', 'user']);
  });

  it('类别表齐全（skill/mcp + 5 类文件资产）', () => {
    expect(Object.keys(caps.categories).sort()).toEqual(
      ['agent', 'command', 'mcp', 'output-style', 'rule', 'skill', 'workflow'].sort(),
    );
  });

  it('harnesses descriptor 逐项从 core 表与驱动派生', () => {
    expect(caps.harnesses.map((d) => d.harness)).toEqual([...HARNESS_KEYS]);
    caps.harnesses.forEach((d, i) => {
      expect(d.order).toBe(i);
      expect(d.label).toBe(harnessDisplayName(d.harness));
      expect(d.tooltip).toBe(harnessDisplayName(d.harness));
      expect(d.dotDir).toBe(HARNESS_DIRS[d.harness].projectDir);
      expect(d.styleToken).toBe(d.harness);
      expect(d.lifecycle).toEqual(HARNESS_LIFECYCLE[d.harness]);
      expect(d.compaction).toEqual(HARNESS_COMPACTION[d.harness]);
      expect(d.sessionControl).toEqual(HARNESS_SESSION_CONTROL[d.harness]);
    });
  });
});
