import { format } from 'node:util';

/**
 * daemon 启动日志树：`--start: 开始` 为根，生命周期阶段与子节点按层级缩进打印
 * 自身耗时与相对启动的累计耗时；启动期间 console 输出统一收成 `[<tag>-log]:` 行。
 */
export interface BootScope {
  node<T>(name: string, label: string, fn: (child: BootScope) => T | Promise<T>): Promise<T>;
  measure<T>(name: string, label: string, fn: (child: BootScope) => T): T;
  section(name: string, label: string): { end(): void };
  scope(name: string, label: string): BootScope;
  end(): void;
  log(line: string): void;
}

export interface BootTree extends BootScope {
  finish(state: 'ready' | 'degraded' | 'stopped', label: string): void;
  dispose(): void;
}

type ScopeSelf = { name: string; label: string; started: number };

export function createBootTree(tag: string): BootTree {
  const t0 = Date.now();
  const origLog = console.log.bind(console);
  const origError = console.error.bind(console);
  const prefixes = ['weave', 'dev', tag];
  const secs = (at: number): string => `${((at - t0) / 1000).toFixed(1)}s`;
  const indentOf = (depth: number): string => ' '.repeat(1 + depth * 2);
  let finished = false;
  let disposed = false;

  const strip = (text: string): string => {
    for (const prefix of prefixes) {
      const head = `[${prefix}] `;
      if (text.startsWith(head)) return text.slice(head.length);
    }
    return text;
  };
  const writeLog = (text: string, isError: boolean): void => {
    const out = isError ? origError : origLog;
    for (const part of text.split('\n')) out(`[${tag}-log]: ${part}`);
  };
  const emit = (depth: number, name: string, label: string, ms: number, failed = false): void => {
    origLog(
      `[${tag}]: ${indentOf(depth)}└─${name}: ${label}${failed ? ' !failed' : ''} +${ms}ms 累计${secs(Date.now())}`,
    );
  };
  const header = (depth: number, name: string, label: string): void => {
    origLog(`[${tag}]: ${indentOf(depth)}|-${name}: ${label}`);
  };

  const origConsoleLog = console.log;
  const origConsoleError = console.error;
  const origConsoleWarn = console.warn;
  console.log = (...args: unknown[]): void => {
    if (!disposed) writeLog(strip(format(...args)), false);
    else origConsoleLog(...args);
  };
  console.error = (...args: unknown[]): void => {
    if (!disposed) writeLog(strip(format(...args)), true);
    else origConsoleError(...args);
  };
  console.warn = (...args: unknown[]): void => {
    if (!disposed) writeLog(strip(format(...args)), false);
    else origConsoleWarn(...args);
  };

  const makeScope = (depth: number, self?: ScopeSelf, beforeChild?: () => void): BootScope => {
    const childDepth = depth + 1;
    let ended = false;
    const scope: BootScope = {
      node(name, label, fn) {
        beforeChild?.();
        let headerShown = false;
        const ensureHeader = (): void => {
          if (headerShown) return;
          headerShown = true;
          header(childDepth, name, label);
        };
        const child = makeScope(childDepth, undefined, ensureHeader);
        const started = Date.now();
        let result: unknown;
        try {
          result = fn(child);
        } catch (err) {
          emit(childDepth, name, label, Date.now() - started, true);
          return Promise.reject(err);
        }
        return Promise.resolve(result).then(
          (value) => {
            emit(childDepth, name, label, Date.now() - started);
            return value as never;
          },
          (err) => {
            emit(childDepth, name, label, Date.now() - started, true);
            throw err;
          },
        );
      },
      measure(name, label, fn) {
        beforeChild?.();
        const child = makeScope(childDepth);
        const started = Date.now();
        try {
          const value = fn(child);
          emit(childDepth, name, label, Date.now() - started);
          return value;
        } catch (err) {
          emit(childDepth, name, label, Date.now() - started, true);
          throw err;
        }
      },
      section(name, label) {
        beforeChild?.();
        const started = Date.now();
        let done = false;
        return {
          end() {
            if (done) return;
            done = true;
            emit(childDepth, name, label, Date.now() - started);
          },
        };
      },
      scope(name, label) {
        beforeChild?.();
        const started = Date.now();
        header(childDepth, name, label);
        return makeScope(childDepth, { name, label, started });
      },
      end() {
        if (!self || ended) return;
        ended = true;
        emit(depth, self.name, self.label, Date.now() - self.started);
      },
      log(line) {
        beforeChild?.();
        writeLog(line, false);
      },
    };
    return scope;
  };

  origLog(`[${tag}]: --start: 开始`);
  const root = makeScope(-1);
  const onExit = (): void => dispose();
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    console.log = origConsoleLog;
    console.error = origConsoleError;
    console.warn = origConsoleWarn;
    process.off('exit', onExit);
  };
  process.once('exit', onExit);
  return {
    ...root,
    finish(state, label) {
      if (finished) return;
      finished = true;
      origLog(`[${tag}]: --${state}: ${label} +${Date.now() - t0}ms 累计${secs(Date.now())}`);
      dispose();
    },
    dispose,
  };
}
