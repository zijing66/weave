import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 双入口装配同步断言（波内教训：RPG/联邦前两波各漏过 dev 入口一次）：启动装配
 * 已收口到 boot.ts，start.ts 与 dev-entry.ts 都只调 bootDaemon——联邦心跳出站与
 * peerRoute 闭包在公共装配里只写一处，这里按源码文本锁。
 */
describe('联邦装配同步（boot.ts 公共装配）', () => {
  const read = (f: string): string => readFileSync(path.join(import.meta.dirname, '..', f), 'utf8');

  it('start.ts 与 dev-entry.ts 都经 bootDaemon', () => {
    for (const f of ['start.ts', 'dev-entry.ts']) {
      expect(read(f), `${f} must call bootDaemon`).toContain('bootDaemon({');
    }
  });

  it('心跳出站（startFederationHeartbeat + stop）在公共装配在场', () => {
    const src = read('boot.ts');
    expect(src, 'boot.ts missing startFederationHeartbeat').toContain('startFederationHeartbeat({');
    expect(src, 'boot.ts missing heartbeat stop').toContain('federationHeartbeat?.stop()');
    expect(src, 'boot.ts missing FederationHeartbeat type slot').toContain('let federationHeartbeat');
  });

  it('跨机分流 peerRoute（peer: 目标路由表）在公共装配在场', () => {
    expect(read('boot.ts'), 'boot.ts missing peerRoute').toContain('peerRoute: (peerName)');
  });

  it('federation 数据域帧（dataBus key）在路由侧在场', () => {
    const routes = read('federation/shared.ts');
    expect(routes).toContain("dataBus?.emit({ key: 'federation' })");
  });
});
