import { describe, expect, it } from 'vitest';
import {
  assertMcpServerName,
  normalizeMcpServerConfig,
  normalizeMcpServersMap,
} from '../shared/mcp-config';

describe('MCP 配置形状校验', () => {
  it('stdio 与 HTTP 两种配置通过并保留未知键', () => {
    expect(normalizeMcpServerConfig({ command: 'npx', args: ['-y', 'x'], env: { A: '1' }, timeout: 5 })).toEqual({
      command: 'npx',
      args: ['-y', 'x'],
      env: { A: '1' },
      timeout: 5,
    });
    expect(
      normalizeMcpServerConfig({
        url: 'https://example.test/mcp',
        type: 'http',
        headers: { authorization: 'Bearer x' },
        bearerTokenEnvVar: 'TOKEN',
      }),
    ).toEqual({
      url: 'https://example.test/mcp',
      type: 'http',
      headers: { authorization: 'Bearer x' },
      bearerTokenEnvVar: 'TOKEN',
    });
  });

  it('缺 command/url、两者并存、字段类型不对都报带路径的错', () => {
    expect(() => normalizeMcpServerConfig({}, 'mcpServers.foo')).toThrow(
      /mcpServers\.foo: must specify a non-empty "command" or "url"/,
    );
    expect(() => normalizeMcpServerConfig({ command: 'x', url: 'https://x' }, 'mcpServers.foo')).toThrow(
      /either "command" or "url"/,
    );
    expect(() => normalizeMcpServerConfig({ command: 'x', args: ['ok', 1] }, 'mcpServers.foo')).toThrow(
      /mcpServers\.foo\.args/,
    );
    expect(() => normalizeMcpServerConfig({ url: 'https://x', headers: { a: 1 } }, 'mcpServers.foo')).toThrow(
      /mcpServers\.foo\.headers\.a/,
    );
    expect(() => normalizeMcpServerConfig({ command: '   ' }, 'mcpServers.foo')).toThrow(/non-empty string/);
  });

  it('mcpServers 映射校验名称并拒绝空映射', () => {
    const parsed = normalizeMcpServersMap({
      a: { command: 'npx' },
      b: { url: 'https://example.test/mcp' },
    });
    expect(Object.keys(parsed)).toEqual(['a', 'b']);
    expect(() => normalizeMcpServersMap({})).toThrow(/at least one server/);
    expect(() => normalizeMcpServersMap({ '../bad': { command: 'npx' } })).toThrow(/invalid MCP server name/);
    expect(() => assertMcpServerName('ok-name')).not.toThrow();
    expect(() => assertMcpServerName('')).toThrow(/non-empty string/);
  });
});
