import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HARNESS_EVENT_UNION,
  HookRuleSchema,
  PluginRuleEntrySchema,
  WEAVE_PLUGIN_MANIFEST,
  WeavePluginManifestSchema,
  type HookRule,
  type WeavePluginManifest,
} from '@weavecode/core';
import type { HookRuleRepository } from '../repositories/hook-rules.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import { validateHandler } from './registry.js';
import type {
  LoadedPluginInfo,
  LoadedTransferMedium,
  PluginHandler,
  PluginSubscriber,
} from './plugin-types.js';
import type { PluginStore } from './plugin-store.js';

/** `@file:` 模板引用前缀：handler.template 写 `@file:prompts/x.md`，加载时内联。 */
const FILE_TEMPLATE_PREFIX = '@file:';

export interface PluginPackageDeps {
  rules: HookRuleRepository;
  states: PluginStateRepository;
}

/**
 * 装载单个插件包（manifest 校验 → 规则/模板解析 → handler/subscriber/介质加载 →
 * 规则落库 → 接管内存账）。单个包失败只标记 rejected，不影响其他插件；同 id 再次
 * 加载 = 覆盖式重载（规则 upsert，handler map 替换）。
 */
const importGenerations = new Map<string, number>();

/** 同包一次装载共用的模块 URL 后缀：首载不带（不另开 ESM 记录），重载起按代递增。 */
function nextImportSuffix(dir: string): string {
  const key = path.resolve(dir);
  const prior = importGenerations.get(key);
  if (prior === undefined) {
    importGenerations.set(key, 0);
    return '';
  }
  const next = prior + 1;
  importGenerations.set(key, next);
  return `?v=${next}`;
}

export async function loadPluginPackage(
  store: PluginStore,
  deps: PluginPackageDeps,
  dir: string,
  scope: 'builtin' | 'user' | 'project',
  projectId: number | null,
  dirName: string,
  opts?: { defaultDisabled?: boolean },
): Promise<LoadedPluginInfo> {
  const reject = (id: string, error: string, name = dirName, version = '0.0.0'): LoadedPluginInfo => {
    // 重载失败 = 整体禁用：仅当该 id 上次由本目录注册时，清理其旧规则/handler/
    // 订阅（重复 id 场景 reject 的是别人，绝不能误删已注册插件）。
    const prior = store.getPlugin(id);
    if (prior && prior.dir === dir) {
      deps.rules.removeByPlugin(id);
      store.unloadHandlers(id);
      store.deleteConfig(id);
    }
    return { id, name, version, dir, scope, projectId, status: 'rejected', error, ruleCount: 0 };
  };

  // 1. manifest 解析与校验
  let manifest: WeavePluginManifest;
  try {
    const raw = JSON.parse(await readFile(path.join(dir, WEAVE_PLUGIN_MANIFEST), 'utf8'));
    const parsed = WeavePluginManifestSchema.safeParse(raw);
    if (!parsed.success) {
      return reject(dirName, `manifest 校验失败: ${parsed.error.issues[0]?.message ?? ''}`);
    }
    manifest = parsed.data;
  } catch (err) {
    return reject(dirName, `manifest 读取失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. 内置命名空间保留 + 重复 id
  if (opts?.defaultDisabled && !deps.states.get(manifest.id)) {
    deps.states.setEnabled(manifest.id, false);
  }
  const state = deps.states.get(manifest.id);
  if (scope !== 'builtin' && manifest.id.startsWith('weave-')) {
    return reject(manifest.id, 'id 以 weave- 开头为内置预设命名空间保留', manifest.name, manifest.version);
  }
  const prior = store.getPlugin(manifest.id);
  if (prior && prior.status !== 'rejected' && prior.dir !== dir) {
    return reject(manifest.id, `重复的插件 id（已由 ${prior.dir} 注册）`, manifest.name, manifest.version);
  }

  // 3. requires.events 必须是采集面全集的子集
  const required = manifest.requires?.events ?? [];
  const unknownEvents = required.filter((e) => !HARNESS_EVENT_UNION.includes(e));
  if (unknownEvents.length > 0) {
    return reject(manifest.id, `requires.events 含未知事件: ${unknownEvents.join(', ')}`, manifest.name, manifest.version);
  }

  // 4. 规则文件解析（任一条坏 → 整插件 rejected，不做部分注册）
  const entries: unknown[] = [];
  for (const rel of manifest.rules) {
    try {
      const raw = JSON.parse(await readFile(resolveWithin(dir, rel), 'utf8'));
      if (!Array.isArray(raw)) throw new Error(`${rel} 不是数组`);
      entries.push(...raw);
    } catch (err) {
      return reject(manifest.id, `规则文件 ${rel}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
    }
  }

  // 5. handler 入口加载（路径必须留在插件目录内；失败 → 整插件 rejected）
  let importSuffix: string | undefined;
  const entryUrlOf = (entryAbs: string): string => {
    if (importSuffix === undefined) importSuffix = nextImportSuffix(dir);
    return `${pathToFileURL(entryAbs).href}${importSuffix}`;
  };
  const pendingHandlers = new Map<string, PluginHandler>();
  for (const h of manifest.handlers) {
    try {
      const entryAbs = resolveWithin(dir, h.entry);
      const mod = (await import(entryUrlOf(entryAbs))) as {
        default?: PluginHandler;
      };
      const impl = mod.default;
      if (!impl || typeof impl.execute !== 'function') {
        throw new Error(`${h.entry} 的 default 导出缺少 execute 函数`);
      }
      if (impl.type !== h.type) {
        throw new Error(`${h.entry} 导出 type="${impl.type}" 与 manifest 声明 "${h.type}" 不符`);
      }
      pendingHandlers.set(`${manifest.id}:${h.type}`, impl);
    } catch (err) {
      return reject(manifest.id, `handler ${h.type} 加载失败: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
    }
  }

  // 5b. 事件订阅入口（扩展点⑦）：events 须为采集面子集，entry 导出 onEvent
  let pendingSubscriber: { events: Set<string>; sub: PluginSubscriber } | undefined;
  if (manifest.subscribe) {
    const subEvents = manifest.subscribe.events.filter(
      (e) => !HARNESS_EVENT_UNION.includes(e),
    );
    if (subEvents.length > 0) {
      return reject(manifest.id, `subscribe.events 含未知事件: ${subEvents.join(', ')}`, manifest.name, manifest.version);
    }
    try {
      const entryAbs = resolveWithin(dir, manifest.subscribe.entry);
      const mod = (await import(entryUrlOf(entryAbs))) as {
        default?: PluginSubscriber;
      };
      const impl = mod.default;
      if (!impl || typeof impl.onEvent !== 'function') {
        throw new Error(`${manifest.subscribe.entry} 的 default 导出缺少 onEvent 函数`);
      }
      pendingSubscriber = { events: new Set(manifest.subscribe.events), sub: impl };
    } catch (err) {
      return reject(manifest.id, `subscriber 加载失败: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
    }
  }

  // 5c. 传输介质入口（扩展点⑧）：entry 存在性校验，装载留待 daemon 消费（动态 import 在注册时做）
  const pendingMediums: LoadedTransferMedium[] = [];
  for (const m of manifest.transferMediums ?? []) {
    try {
      const entryAbs = resolveWithin(dir, m.entry);
      if (!existsSync(entryAbs)) throw new Error(`入口文件不存在: ${m.entry}`);
      pendingMediums.push({
        key: `${manifest.id}:${m.id}`,
        pluginId: manifest.id,
        mediumId: m.id,
        label: m.label,
        pluginDir: dir,
        entry: entryAbs,
        config: { ...(m.config ?? {}), ...(state?.config ?? {}) },
      });
    } catch (err) {
      return reject(manifest.id, `transferMedium ${m.id}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
    }
  }

  // 6. 规则条目校验 + @file: 模板内联 + handler 交叉引用检查
  const rules: HookRule[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    // rules.json 里的 plugin handler 省略 pluginId（由加载器从 manifest 填入）
    const withPluginId =
      typeof entry === 'object' && entry !== null && 'handler' in entry
        ? {
            ...(entry as Record<string, unknown>),
            handler: patchPluginHandler(
              (entry as { handler: unknown }).handler,
              manifest.id,
            ),
          }
        : entry;
    const parsed = PluginRuleEntrySchema.safeParse(withPluginId);
    if (!parsed.success) {
      return reject(manifest.id, `规则 #${i} 校验失败: ${parsed.error.issues[0]?.message ?? ''}`, manifest.name, manifest.version);
    }
    const entry2 = parsed.data;

    let handler = entry2.handler;
    if (handler.type === 'plugin') {
      if (!pendingHandlers.has(`${manifest.id}:${handler.handlerType}`)) {
        return reject(manifest.id, `规则 #${i} 引用未声明的 handler "${handler.handlerType}"`, manifest.name, manifest.version);
      }
    }

    // @file: 模板内联（落库的是展开文本，HookRuleSchema 零改动）
    if ((handler.type === 'inject' || handler.type === 'manual') && handler.template.startsWith(FILE_TEMPLATE_PREFIX)) {
      const rel = handler.template.slice(FILE_TEMPLATE_PREFIX.length);
      try {
        const text = await readFile(resolveWithin(dir, rel), 'utf8');
        handler = { ...handler, template: text };
      } catch (err) {
        return reject(manifest.id, `规则 #${i} 模板 ${rel}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
      }
    }

    let rule: HookRule;
    try {
      rule = HookRuleSchema.parse({
        ...entry2,
        handler,
        id: `plugin:${manifest.id}:${i}`,
        projectId,
        enabled: entry2.enabled ?? true,
        priority: entry2.priority ?? 0,
        origin: scope === 'builtin' ? 'builtin' : 'plugin',
        pluginId: manifest.id,
      });
      validateHandler(rule.source, rule.handler);
    } catch (err) {
      return reject(manifest.id, `规则 #${i}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
    }
    rules.push(rule);
  }

  // 7. 落库：先 upsert 全部规则（失败回滚该插件规则），再应用插件级开关
  try {
    deps.rules.upsertPluginRules(rules);
  } catch (err) {
    deps.rules.removeByPlugin(manifest.id);
    return reject(manifest.id, `规则入库失败: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
  }
  if (state && !state.enabled) {
    for (const rule of deps.rules.listByPlugin(manifest.id)) {
      deps.rules.setEnabled(rule.id, false);
    }
  }

  // 8. 接管 handler/config/subscriber（同 id 重载时替换旧实现；
  //    disabled 插件不注册 subscriber——没有规则门槛，必须显式抑制）
  store.setHandlers(pendingHandlers);
  store.setConfig(manifest.id, { ...(manifest.config ?? {}), ...(state?.config ?? {}) });
  if (pendingSubscriber && !(state && !state.enabled)) {
    store.setSubscriber(manifest.id, pendingSubscriber);
  }
  store.setTransferMediums(manifest.id, pendingMediums);

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    dir,
    scope,
    projectId,
    status: state && !state.enabled ? 'disabled' : 'active',
    ruleCount: rules.length,
  };
}

/** 相对路径解析 + 越界拒绝（entry/规则/模板文件统一走这里防路径穿越）。 */
function resolveWithin(dir: string, rel: string): string {
  const root = path.resolve(dir);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`路径越出插件目录: ${rel}`);
  }
  return abs;
}

/** rules.json 的 plugin handler 允许省略 pluginId；此处补上（显式给了且不匹配则保留原值让 schema 校验报错）。 */
function patchPluginHandler(handler: unknown, pluginId: string): unknown {
  if (typeof handler !== 'object' || handler === null) return handler;
  const h = handler as Record<string, unknown>;
  if (h.type !== 'plugin' || h.pluginId !== undefined) return handler;
  return { ...h, pluginId };
}
