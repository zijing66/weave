import { describe, it, expect } from 'vitest';
import { capabilitiesOf, canInstall } from '../install-capabilities';
import type { InstallCapabilities } from '../api';

/** 与服务端 installCapabilities() 同构的矩阵（服务端另有 capabilities.test 锚定派生）。 */
const table: InstallCapabilities = {
  categories: {
    skill: {
      surfaces: [
        { harness: 'claude', scopes: ['project', 'user'] },
        { harness: 'codex', scopes: ['project', 'user'] },
      ],
    },
    mcp: {
      surfaces: [
        { harness: 'claude', scopes: ['project', 'user'] },
        { harness: 'codex', scopes: ['user'] },
      ],
    },
    command: { surfaces: [{ harness: 'claude', scopes: ['project', 'user'] }] },
    agent: { surfaces: [{ harness: 'claude', scopes: ['project', 'user'] }] },
    'output-style': { surfaces: [{ harness: 'claude', scopes: ['project', 'user'] }] },
    workflow: { surfaces: [{ harness: 'claude', scopes: ['project'] }] },
    rule: { surfaces: [{ harness: 'claude', scopes: ['project'] }] },
  },
  statusline: [{ harness: 'claude', tui: 'injectable', segments: ['project', 'model'] }],
  config: ['claude'],
  harnesses: [],
  statuslineVocabulary: {
    namedColors: ['gray', 'red'],
    segmentTokens: {},
    segmentDefaultFormat: {},
    contextStyleFormat: {},
    version: '0.0.0',
  },
};

describe('canInstall', () => {
  it('skill 双 harness 双范围全过', () => {
    const attrs = capabilitiesOf('skill', table);
    for (const scope of ['project', 'user'] as const) {
      for (const harness of ['claude', 'codex'] as const) {
        expect(canInstall(attrs, { scope, harness })).toEqual({ ok: true, reasonKey: null });
      }
    }
  });

  it('workflow × user 拒（projectOnly）；× project 过', () => {
    const attrs = capabilitiesOf('workflow', table);
    expect(canInstall(attrs, { scope: 'user', harness: 'claude' })).toEqual({
      ok: false,
      reasonKey: 'capability.reason.projectOnly',
    });
    expect(canInstall(attrs, { scope: 'project', harness: 'claude' }).ok).toBe(true);
  });

  it('command × codex 拒（通用不支持文案）', () => {
    const attrs = capabilitiesOf('command', table);
    expect(canInstall(attrs, { scope: 'project', harness: 'codex' })).toEqual({
      ok: false,
      reasonKey: 'capability.reason.harnessUnsupported',
    });
    expect(canInstall(attrs, { scope: 'project', harness: 'claude' }).ok).toBe(true);
  });

  it('mcp × codex × project 由 scopes 拒（globalOnly）；× user 过', () => {
    const attrs = capabilitiesOf('mcp', table);
    expect(canInstall(attrs, { scope: 'project', harness: 'codex' })).toEqual({
      ok: false,
      reasonKey: 'capability.reason.globalOnly',
    });
    expect(canInstall(attrs, { scope: 'user', harness: 'codex' }).ok).toBe(true);
    expect(canInstall(attrs, { scope: 'project', harness: 'claude' }).ok).toBe(true);
  });

  it('table 未加载无面可用（不静默放行）', () => {
    expect(canInstall(capabilitiesOf('workflow', null), { scope: 'user', harness: 'claude' })).toEqual({
      ok: false,
      reasonKey: 'capability.reason.harnessUnsupported',
    });
    expect(canInstall(capabilitiesOf('skill', undefined), { scope: 'project', harness: 'codex' }).ok).toBe(
      false,
    );
  });
});
