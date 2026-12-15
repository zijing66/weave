import { describe, it, expect } from 'vitest';
import {
  arrayItemsOf,
  boolOf,
  buildConfigTree,
  controlOf,
  defaultValueOf,
  emptyItemOf,
  fieldValueOf,
  gatewayDraftDirty,
  joinModelValue,
  itemObjectOf,
  linesOf,
  listOfLines,
  mapEntriesOf,
  mapOfEntries,
  matchesQuery,
  modelNameAfterChange,
  pruneTree,
  shapeOf,
  splitModelValue,
  textOf,
  treeHasValue,
  valueAt,
  valueOfText,
  withFieldValue,
} from '../config-form';
import type { GatewayModelRow } from '../api';

describe('模型 ID 与显示名配对', () => {
  const previous = { id: 'old-model[1m]', name: 'Old display' };

  it('换 ID 时取新候选名称；没有候选名称就清旧名', () => {
    expect(modelNameAfterChange(previous, 'new-model[1m]', 'New display')).toBe('New display');
    expect(modelNameAfterChange(previous, 'new-model[1m]')).toBeUndefined();
    expect(modelNameAfterChange(previous, '')).toBeUndefined();
  });

  it('只切换 1m / 保持原 ID 时不丢自定义名', () => {
    expect(modelNameAfterChange(previous, 'old-model')).toBe('Old display');
    expect(modelNameAfterChange(previous, 'old-model[1m]')).toBe('Old display');
    expect(modelNameAfterChange(undefined, 'new-model')).toBeUndefined();
  });
});

describe('网关档案草稿改动判定', () => {
  const opus: GatewayModelRow = { id: 'opus', name: 'Opus', tier: 'default' };
  const sonnet: GatewayModelRow = { id: 'sonnet' };
  const saved = { baseUrl: 'https://gw.example', authToken: 'sk-1', wireFormat: 'anthropic', models: [opus, sonnet] };
  const draftOf = (over: Partial<typeof saved> = {}): typeof saved => ({ ...saved, ...over });

  it('预填草稿 = 档案存值：未改动；展示名/档位的空值与缺省等价', () => {
    expect(gatewayDraftDirty(draftOf(), saved, 'anthropic')).toBe(false);
    expect(gatewayDraftDirty(draftOf({ models: [opus, { id: 'sonnet', name: '', tier: '' }] }), saved, 'anthropic')).toBe(false);
  });

  it('地址 / Key / 线格式任一处不同即改动；档案没存线格式时按默认补的草稿不算', () => {
    expect(gatewayDraftDirty(draftOf({ baseUrl: 'https://other.example' }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ authToken: 'sk-2' }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ wireFormat: 'openai' }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf(), { ...saved, wireFormat: '' }, 'anthropic')).toBe(false);
  });

  it('模型清单：条数、模型名、档位、顺序任一不同即改动；档案没录清单而草稿有 = 改动', () => {
    expect(gatewayDraftDirty(draftOf({ models: [opus] }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ models: [opus, sonnet, { id: 'haiku' }] }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ models: [{ ...opus, id: 'opus-2' }, sonnet] }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ models: [opus, { id: 'sonnet', tier: 'sonnet' }] }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ models: [sonnet, opus] }), saved, 'anthropic')).toBe(true);
    expect(gatewayDraftDirty(draftOf({ models: [] }), { ...saved, models: null }, 'anthropic')).toBe(false);
    expect(gatewayDraftDirty(draftOf({ models: [opus] }), { ...saved, models: null }, 'anthropic')).toBe(true);
  });
});

describe('配置表单纯函数', () => {
  it('词表类型 → 控件', () => {
    expect(controlOf('Boolean')).toBe('switch');
    expect(controlOf('string', ['low', 'high'])).toBe('select');
    expect(controlOf('number')).toBe('number');
    expect(controlOf('array of model aliases or IDs')).toBe('list');
    expect(controlOf('object')).toBe('object');
    expect(controlOf('string, a model alias or full model ID')).toBe('text');
  });

  it('取值走点号路径', () => {
    const values = { sandbox: { filesystem: { allowWrite: ['/a'] } }, model: 'opus' };
    expect(valueAt(values, 'sandbox.filesystem.allowWrite')).toEqual(['/a']);
    expect(valueAt(values, 'model')).toBe('opus');
    expect(valueAt(values, 'sandbox.nope')).toBeUndefined();
    expect(valueAt({ a: 1 }, 'a.b')).toBeUndefined();
  });

  it('文本 ↔ 值：JSON 优先、空串即删除', () => {
    expect(valueOfText('["a","b"]')).toEqual({ value: ['a', 'b'] });
    expect(valueOfText('  ')).toEqual({ value: undefined, remove: true });
    expect(valueOfText('opus')).toEqual({ value: 'opus' });
    expect(valueOfText('[oops').error).toBe('invalidJson');
    expect(textOf(['a', 1])).toBe('[\n  "a",\n  1\n]');
    expect(textOf(undefined)).toBe('');
  });

  it('开关与缺省值', () => {
    expect(boolOf(undefined)).toBe(false);
    expect(boolOf('true')).toBe(true);
    expect(defaultValueOf('Boolean')).toBe(true);
    expect(defaultValueOf('string', ['a', 'b'])).toBe('a');
    expect(defaultValueOf('array of strings')).toEqual([]);
    expect(defaultValueOf('number')).toBe(0);
  });

  it('配置树：文件键序在前、词表独有键补在后，同层父节点合并', () => {
    const spec = (key: string, type = 'string') => ({ key, type, group: 'G', description: '' });
    const keys = [spec('sandbox'), spec('sandbox.enabled', 'Boolean'), spec('model'), spec('env.ANTHROPIC_MODEL')];
    const values = {
      model: 'opus',
      sandbox: { enabled: true },
      extras: { a: 1 },
    };
    const tree = buildConfigTree(keys, values);
    expect(tree.map((n) => n.segment)).toEqual(['model', 'sandbox', 'extras', 'env']);
    const sandbox = tree.find((n) => n.segment === 'sandbox')!;
    expect(sandbox.spec?.key).toBe('sandbox');
    expect(sandbox.children.map((n) => n.path)).toEqual(['sandbox.enabled']);
    expect(sandbox.children[0].extra).toBe(false);
    // 词表没收录的对象展开到叶子，并标 extra
    expect(tree.find((n) => n.segment === 'extras')!.children[0].extra).toBe(true);
    // env 只收到词表给的子键（env 变量由调用方合成）
    expect(tree.find((n) => n.segment === 'env')!.children[0].path).toBe('env.ANTHROPIC_MODEL');
  });

  it('配置树：整体是一张 JSON 的对象键不拆开（hooks）', () => {
    const keys = [{ key: 'hooks', type: 'object', group: 'G', description: '' }];
    const tree = buildConfigTree(keys, { hooks: { Stop: [{ command: 'x' }] } });
    expect(tree).toHaveLength(1);
    expect(tree[0].children).toEqual([]);
    expect(tree[0].spec?.key).toBe('hooks');
  });

  it('配置树：剪枝与「里面有值」判据', () => {
    const spec = (key: string) => ({ key, type: 'string', group: 'G', description: '' });
    const tree = buildConfigTree(
      [spec('sandbox'), spec('sandbox.enabled', ), spec('sandbox.network'), spec('model')],
      { model: 'opus', sandbox: { enabled: true } },
    );
    const hasValue = (path: string) => (path === 'model' || path === 'sandbox.enabled' ? 'x' : undefined) !== undefined;
    expect(treeHasValue(tree.find((n) => n.segment === 'sandbox')!, hasValue)).toBe(true);
    const kept = pruneTree(tree, (node) => node.path === 'model');
    expect(kept.map((n) => n.segment)).toEqual(['model']);
  });

  it('搜索与数组文本往返', () => {
    expect(matchesQuery('model', 'Set the model', 'MODEL')).toBe(true);
    expect(matchesQuery('model', 'Set the model', 'theme')).toBe(false);
    expect(linesOf(['a', 'b'])).toBe('a\nb');
    expect(listOfLines(' a \n\n b\n')).toEqual(['a', 'b']);
  });

  it('值形状：map 的条目往返，空键名不写进文件', () => {
    const value = { opus: { effortLevel: 'high' }, 'claude-sonnet': { maxEffortLevel: 'medium' } };
    const entries = mapEntriesOf(value);
    expect(entries.map((e) => e.key)).toEqual(['opus', 'claude-sonnet']);
    expect(mapOfEntries(entries)).toEqual(value);
    expect(mapOfEntries([...entries, { key: '  ', value: {} }])).toEqual(value);
    expect(mapEntriesOf(undefined)).toEqual([]);
    expect(mapEntriesOf(['not', 'a', 'map'])).toEqual([]);
  });

  it('值形状：元素字段读改写，清空字段即删掉那个键', () => {
    const field = { name: 'mode', type: 'enum', options: ['deny', 'mask'] };
    const item = { path: '/a', mode: 'deny' };
    expect(fieldValueOf(item, field)).toBe('deny');
    expect(withFieldValue(item, field, undefined)).toEqual({ path: '/a' });
    expect(withFieldValue(item, field, 'mask')).toEqual({ path: '/a', mode: 'mask' });
    expect(withFieldValue(undefined, field, 'deny')).toEqual({ mode: 'deny' });
    expect(itemObjectOf('scalar')).toEqual({});
  });

  it('值形状：新元素按字段（对象）或标量（默认值）起手', () => {
    const rows = { key: 'rows', type: 'array of rows', group: 'G', description: '', shape: 'array' as const, fields: [{ name: 'model', type: 'string' }] };
    expect(emptyItemOf(rows)).toEqual({});
    const scalars = { key: 'names', type: 'array of strings', group: 'G', description: '', shape: 'array' as const, valueOptions: ['a', 'b'] };
    expect(emptyItemOf(scalars)).toBe('a');
    expect(shapeOf(rows)).toBe('array');
    expect(shapeOf({ key: 'model', type: 'string', group: 'G', description: '' })).toBeNull();
    expect(arrayItemsOf({})).toEqual([]);
  });

  it('值形状：map 新条目同规——带字段起手空对象，标量按值类型给默认', () => {
    const servers = { key: 'mcp_servers', type: 'Object', group: 'G', description: '', shape: 'map' as const, fields: [{ name: 'command', type: 'string' }] };
    expect(emptyItemOf(servers)).toEqual({});
    const counts = { key: 'counts', type: 'Object', group: 'G', description: '', shape: 'map' as const, valueType: 'Integer' };
    expect(emptyItemOf(counts)).toBe(0);
    const enums = { key: 'filters', type: 'Object', group: 'G', description: '', shape: 'map' as const, valueType: 'String', valueOptions: ['include', 'exclude'] };
    expect(emptyItemOf(enums)).toBe('include');
    // 自由对象（无 shape/fields）维持空串，行为不变
    const free = { key: 'hooks', type: 'object', group: 'G', description: '' };
    expect(emptyItemOf(free)).toBe('');
  });

  it('模型值拆组：尾部 [1m] 剥成组勾选，往返组合还原', () => {
    expect(splitModelValue('sonnet[1m]')).toEqual({ model: 'sonnet', oneM: true });
    expect(splitModelValue('Sonnet-Model[1M]')).toEqual({ model: 'Sonnet-Model', oneM: true });
    expect(splitModelValue('opus')).toEqual({ model: 'opus', oneM: false });
    expect(splitModelValue('')).toEqual({ model: '', oneM: false });
    expect(splitModelValue(undefined)).toEqual({ model: '', oneM: false });
    // 保守拆法：只认尾部一对括号，中间的方括号留给模型名
    expect(splitModelValue('a[b]c')).toEqual({ model: 'a[b]c', oneM: false });
    expect(joinModelValue('sonnet', true)).toBe('sonnet[1m]');
    expect(joinModelValue('sonnet', false)).toBe('sonnet');
    expect(joinModelValue('sonnet[1m]', false)).toBe('sonnet[1m]'); // 裸名带后缀原样过
    expect(joinModelValue('  sonnet ', true)).toBe('sonnet[1m]');
    expect(joinModelValue('', true)).toBe('');
  });
});
