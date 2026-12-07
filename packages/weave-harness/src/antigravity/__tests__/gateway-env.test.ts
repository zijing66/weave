import { describe, expect, it } from 'vitest';
import { agyLaunchEnv } from '../gateway-env.js';

/**
 * agy 网关 env 兜底：进程 env 缺网关键时 win32 从 HKCU\Environment 补读。
 * 本机 setx 写过真值——win32 断言「缺哪个补哪个、值非空」；env 齐了断言空对象。
 */

describe('agyLaunchEnv', () => {
  it('进程 env 已有网关键 → 空对象（不重复注入）', async () => {
    const savedKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'k';
    try {
      if (process.platform === 'win32') {
        // GOOGLE_GEMINI_BASE_URL 本机用户级有值,可能进程 env 缺——只断言不补已有的
        const out = await agyLaunchEnv();
        expect(out['GEMINI_API_KEY']).toBeUndefined();
      } else {
        expect(await agyLaunchEnv()).toEqual({});
      }
    } finally {
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedKey;
    }
  });

  it('进程 env 缺网关键（win32）→ 从用户级注册表补、值非空', async () => {
    const savedKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      if (process.platform === 'win32') {
        const out = await agyLaunchEnv();
        // 本机 setx 写过真值(975 字符 JWT)——补出来必须非空
        expect(out['GEMINI_API_KEY']?.length ?? 0).toBeGreaterThan(0);
      }
    } finally {
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedKey;
    }
  });
});
