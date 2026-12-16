import { describe, it, expect } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { composeAspects, type RequestContext, type RequestAspect } from '../aspects.js';

/** 请求切面链：顺序、短路、next 前后、错误传播。 */

const ctx = {} as RequestContext;

describe('composeAspects', () => {
  it('按序执行并在 terminal 后逆序收尾', async () => {
    const log: string[] = [];
    const mk = (name: string): RequestAspect => async (_c, next) => {
      log.push(`${name}:before`);
      await next();
      log.push(`${name}:after`);
    };
    const run = composeAspects([mk('a'), mk('b')], () => {
      log.push('terminal');
    });
    await run(ctx);
    expect(log).toEqual(['a:before', 'b:before', 'terminal', 'b:after', 'a:after']);
  });

  it('切面不调 next = 短路，后续切面与 terminal 不执行', async () => {
    const log: string[] = [];
    const run = composeAspects(
      [
        (() => {
          log.push('short');
        }) as RequestAspect,
        ((_c, next) => {
          log.push('never');
          return next();
        }) as RequestAspect,
      ],
      () => {
        log.push('terminal');
      },
    );
    await run(ctx);
    expect(log).toEqual(['short']);
  });

  it('同步抛错转成 rejected promise（含 terminal）', async () => {
    const run = composeAspects([], () => {
      throw new Error('boom');
    });
    await expect(run(ctx)).rejects.toThrow('boom');
  });

  it('收尾切面能观察到 terminal 的抛错', async () => {
    let seen = false;
    const run = composeAspects(
      [
        async (_c, next) => {
          try {
            await next();
          } catch {
            seen = true;
          }
        },
      ],
      () => {
        throw new Error('bad');
      },
    );
    await run(ctx);
    expect(seen).toBe(true);
  });
});
