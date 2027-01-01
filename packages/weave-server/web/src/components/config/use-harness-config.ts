import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { parse as parseToml } from 'smol-toml';
import {
  api,
  type ConfigCatalogResponse,
  type ConfigEnvVarSpec,
  type ConfigFileId,
  type ConfigModelOption,
  type ConfigView,
} from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { CAPABILITIES_QUERY } from '@/lib/harness-catalog';
import {
  buildConfigTree,
  matchesQuery,
  pruneTree,
  treeHasValue,
  textOf,
  valueAt,
  valueOfText,
  withEdit,
  type ConfigTreeNode,
  type TreeNodeSpec,
} from '@/lib/config-form';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import type { ConfigTreeHandlers } from './ConfigTree';
import type { RowEdit } from './ConfigValueRow';
import { useConfigModelCandidates } from './model-candidates';

export type ConfigFilter = 'set' | 'all' | 'unset';

/** env 变量的文档类型 → 表单类型串（控件种类由 controlOf 从类型串推）。 */
const ENV_TYPE: Record<ConfigEnvVarSpec['kind'], string> = {
  string: 'string',
  boolean: 'Boolean',
  number: 'number',
  list: 'array of strings',
  enum: 'enum',
  path: 'string',
};

export interface ConfigDiffState {
  title: string;
  beforeLabel: string;
  afterLabel: string;
  before: string;
  after: string;
  split?: boolean;
  acceptKey: string;
  onAccept: () => void;
}

export function useHarnessConfig({
  harness,
  projectId,
  controlledFile,
  variant,
  onDirtyCount,
}: {
  harness: Harness | 'all';
  projectId: number | null;
  controlledFile?: ConfigFileId;
  variant?: 'full' | 'manage';
  onDirtyCount?: (n: number | null) => void;
}) {
  const t = useT();
  const { show: showToast } = useToast();
  // 按钮本体自持三态反馈（loading 转圈 / success 打勾 / 失败 toast），与全站统一
  const fb = useActionFeedback();
  const queryClient = useQueryClient();
  // 'all' 页签要落到一个真有配置面的 harness 上：面清单由 /capabilities 派生
  const capsQuery = useQuery(CAPABILITIES_QUERY);
  const configHarnesses: Harness[] = capsQuery.data?.config ?? [];
  const target: Harness | undefined =
    harness !== 'all' ? harness : configHarnesses[0];

  const [fileSelf, setFile] = useState<ConfigFileId>(projectId != null ? 'project' : 'user');
  // 受控档位：给了就跟随；没给组件自管
  const file = controlledFile ?? fileSelf;
  const manage = variant === 'manage';
  const catalogQuery = useQuery({
    queryKey: ['harness-config-catalog', target ?? null, file],
    queryFn: () => api.getConfigCatalog(target!, file),
    enabled: target !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  const configQuery = useQuery({
    queryKey: ['harness-config', target ?? null, file, projectId],
    queryFn: () => api.getHarnessConfig(target!, file, projectId),
    enabled: target !== undefined && catalogQuery.data?.supported === true,
    staleTime: Infinity,
    retry: false,
  });
  const catalog: ConfigCatalogResponse | null = catalogQuery.data ?? null;
  const view: ConfigView | null = configQuery.data ?? null;
  const stepsQuery = useQuery({
    queryKey: ['harness-setup-steps', target ?? null, projectId],
    queryFn: () => api.getSetupSteps(target!, projectId),
    enabled: target !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  const fetchedModelOptions = useConfigModelCandidates(target);
  /** 表单草稿（临时）：树与原始视图都改它，保存才写盘。null = 与 view.values 一致。 */
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // 默认只看已配置的（文件里真有 key 的）；「全部」才把词表里没配的键亮出来
  const [filter, setFilter] = useState<ConfigFilter>('set');
  /** 每个对象节点的展/收（没记过就看默认：里面有已配置的值就展开）。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** 「全部展开/收起」广播（行内 map/array 编辑器的展开态不受 expanded 表管，见 ConfigValueRow）。 */
  const [collapseSignal, setCollapseSignal] = useState<{ value: boolean; nonce: number }>({ value: true, nonce: 0 });
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState('');
  const [diffState, setDiffState] = useState<ConfigDiffState | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setDraft(null);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['harness-config-catalog', target ?? null, file] }),
      queryClient.invalidateQueries({ queryKey: ['harness-config', target ?? null, file, projectId] }),
    ]);
  }, [queryClient, target, file, projectId]);

  useEffect(() => {
    setRawMode(false);
    setExpanded({});
  }, [file, target]);

  const values = draft ?? view?.values ?? {};
  const managed = view?.managedKeys ?? [];

  const modelOptions: ConfigModelOption[] = useMemo(() => {
    const activeGatewayModels =
      stepsQuery.data?.steps.find((s) => s.id === 'authGateway')?.gateway?.gateways.find((g) => g.active)?.models ?? [];
    const out: ConfigModelOption[] = [];
    const seen = new Set<string>();
    for (const m of [...fetchedModelOptions, ...activeGatewayModels]) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push({ id: m.id, ...(m.name && m.name !== m.id ? { name: m.name } : {}) });
    }
    return out;
  }, [fetchedModelOptions, stepsQuery.data]);

  const currentValue = useCallback(
    (dotted: string): unknown => valueAt(values, dotted),
    [values],
  );

  const isManaged = useCallback(
    (dotted: string): boolean =>
      managed.some((m) => dotted === m || dotted.startsWith(`${m}.`)),
    [managed],
  );

  const lockedEntriesOf = useCallback(
    (dotted: string): readonly string[] =>
      (view?.managedEntries ?? []).filter((e) => e.path === dotted).map((e) => e.entry),
    [view],
  );

  const setEdit = (dotted: string, edit: RowEdit): void => {
    setDraft((prev) => withEdit(prev ?? view?.values ?? {}, dotted, edit));
  };

  /** 草稿是否偏离 view.values（决定保存/还原按钮与「N 处待保存」徽标）。 */
  const dirty = useMemo(() => {
    if (!draft || !view) return false;
    return textOf(draft) !== textOf(view.values);
  }, [draft, view]);

  // dirty 变化上提一拍（抽屉头的徽标与关闭确认消费）
  useEffect(() => {
    onDirtyCount?.(dirty ? 1 : null);
  }, [dirty, onDirtyCount]);

  // raw 视图的即时校验：语言随活文件（claude=JSON / codex=TOML），空文本 = 清空不算错
  const rawInvalid = useMemo(() => {
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    if (catalog?.rawFormat === 'toml') {
      try {
        parseToml(trimmed);
        return false;
      } catch {
        return true;
      }
    }
    return valueOfText(rawText).error === 'invalidJson';
  }, [catalog?.rawFormat, rawText]);

  /** raw 文本 → 草稿（进 raw 视图时从草稿序列化，编辑中只改 rawText，切回树时落草稿）。 */
  const rawDirty = useMemo(() => {
    if (!rawMode || !view) return false;
    return rawText !== textOf(values);
  }, [rawMode, rawText, values]);

  // pending：raw 视图的保存按钮在 commitRawToDraft 同一拍调用 save——那时刚 set 的
  // draft 还没落进本轮闭包（dirty 仍是旧值 false），必须把解析结果显式带过来。
  const save = async (pending?: Record<string, unknown>): Promise<void> => {
    const next = pending ?? draft;
    if (!catalog || !view) return;
    if (!pending && (!dirty || !next)) return;
    await fb.run(
      'cfg-save',
      async () => {
        const drifted = view.drifted;
        const res = await api.putConfigValues({ harness: target!, file, projectId, values: next ?? {} });
        queryClient.setQueryData(['harness-config', target ?? null, file, projectId], res);
        setDraft(null);
        // 漂移下保存 = 外部改动连同本次编辑一起进了存档，得说一声
        if (drifted) showToast('info', t('cfg.driftAbsorbed'));
      },
      { fail: (e) => t('cfg.saveFailed', { error: errorText(e) }) },
    );
  };

  /** raw 编辑落回草稿（切回树视图 / 保存前）；返回解析结果（保存按钮要显式传给 save）。 */
  const commitRawToDraft = (): Record<string, unknown> | null => {
    if (!view) return null;
    if (rawText === textOf(values)) return values;
    if (rawInvalid) return null;
    try {
      const parsed = catalog?.rawFormat === 'toml' ? parseToml(rawText) : JSON.parse(rawText);
      setDraft(parsed as Record<string, unknown>);
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const showPendingDiff = async (): Promise<void> => {
    setError(null);
    // raw 模式先把编辑落草稿；commit 的返回值直接用（刚 set 的 draft 还没进闭包）
    const committed = rawMode ? commitRawToDraft() : null;
    if (rawMode && !committed) return;
    try {
      const preview = await api.postConfigPreview({
        harness: target!,
        file,
        projectId,
        values: committed ?? draft ?? view?.values ?? {},
      });
      setDiffState({
        title: t('cfg.pendingDiffTitle'),
        beforeLabel: t('cfg.diffLive'),
        afterLabel: t('cfg.pendingDiffAfter'),
        before: preview.before,
        after: preview.after,
        split: true,
        acceptKey: 'cfg.save',
        onAccept: () => void save(),
      });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const profileAction = (body: Record<string, unknown>, key = 'cfg-profile'): Promise<void> =>
    fb.run(
      key,
      async () => {
        const res = await api.postConfigProfile<ConfigView & Record<string, unknown>>({
          harness: target!,
          file,
          projectId,
          ...body,
        });
        if ('values' in res) {
          // 覆盖类动作后表单草稿基于的是旧文件，留着会让树停在覆盖前的内容
          queryClient.setQueryData(['harness-config', target ?? null, file, projectId], res);
          setDraft(null);
        } else await load();
      },
      { fail: (e) => t('cfg.saveFailed', { error: errorText(e) }) },
    );

  /** 对比页：草稿（缺省 = 磁盘现值）vs 目标原文，弹窗里直接放动作。 */
  const compareTo = (
    target_: 'live' | 'profile' | 'backup',
    ids: { id?: string; backupId?: string },
  ): Promise<void> =>
    fb.run(
      `cfg-compare:${target_}:${ids.id ?? ids.backupId ?? ''}`,
      async () => {
        const [goal, mine] = await Promise.all([
          api.postConfigCompare({ harness: target!, file, projectId, target: target_, ...ids }),
          api.postConfigPreview({
            harness: target!,
            file,
            projectId,
            values: draft ?? view?.values ?? {},
          }),
        ]);
        setDiffState({
          title: t('cfg.compareTitle'),
          beforeLabel: t('cfg.diffForm'),
          afterLabel: t('cfg.diffTarget'),
          before: mine.after,
          after: goal.text,
          acceptKey: 'cfg.applyToForm',
          onAccept: () => {
            // 目标 → 草稿：解析目标原文落进表单，保存才写盘
            try {
              const parsed =
                catalog?.rawFormat === 'toml' ? parseToml(goal.text) : JSON.parse(goal.text);
              setDraft(parsed as Record<string, unknown>);
            } catch {
              setError(t('cfg.invalidJson'));
            }
          },
        });
      },
      { fail: (e) => t('cfg.saveFailed', { error: errorText(e) }) },
    );

  /** 草稿 → 目标（存入配置 / 更新配置）：只写快照，不碰文件。 */
  const saveInto = (id: string | null, name?: string): Promise<void> =>
    fb.run(
      `cfg-saveinto:${id ?? 'new'}`,
      async () => {
        await api.postConfigProfile({
          harness: target!,
          file,
          projectId,
          action: id ? 'save' : 'create',
          ...(id ? { id } : {}),
          ...(name ? { name } : {}),
          values: draft ?? view?.values ?? {},
        });
        await load();
      },
      { fail: (e) => t('cfg.saveFailed', { error: errorText(e) }) },
    );

  /** 漂移反向出口：把基线（活跃快照或自动基线）写回文件，恢复到差异之前（两拍）。 */
  const restoreBaseline = (): Promise<void> =>
    fb.run(
      'cfg-restore-baseline',
      async () => {
        const preview = await api.postConfigProfile<{
          requiresConfirm?: boolean;
          liveText: string;
          baselineText: string;
        }>({ harness: target!, file, projectId, action: 'restoreBaseline' });
        if (!preview.requiresConfirm) return;
        setDiffState({
          title: t('cfg.restoreTitle'),
          beforeLabel: t('cfg.diffLive'),
          afterLabel: t('cfg.diffProfile'),
          before: preview.liveText,
          after: preview.baselineText,
          acceptKey: 'cfg.restoreApply',
          onAccept: () => void profileAction({ action: 'restoreBaseline', confirm: true }),
        });
      },
      { fail: (e) => t('cfg.saveFailed', { error: errorText(e) }) },
    );

  // env 块在树上就是 `env` 这个对象：孩子 = 已设置的那些变量，搜索时再补文档里命中的
  const envSpecs = useMemo<TreeNodeSpec[]>(() => {
    // supported:false 的响应只有这一个字段（server 对无 config 槽的 harness 不带 envVars）
    if (!catalog || !catalog.supported || filter === 'unset') return [];
    const env = valueAt(values, 'env');
    const names = new Set(
      typeof env === 'object' && env !== null && !Array.isArray(env) ? Object.keys(env) : [],
    );
    if (query.trim()) {
      let added = 0;
      for (const envVar of catalog.envVars) {
        if (added >= 50) break;
        if (names.has(envVar.name) || !matchesQuery(envVar.name, envVar.description, query)) continue;
        names.add(envVar.name);
        added += 1;
      }
    }
    const byName = new Map(catalog.envVars.map((v) => [v.name, v]));
    return [...names].map((name) => {
      const spec = byName.get(name);
      return {
        key: `env.${name}`,
        group: 'Environment',
        type: ENV_TYPE[spec?.kind ?? 'string'] ?? 'string',
        options: spec?.options,
        description: spec?.description ?? '',
      };
    });
  }, [catalog, filter, query, values]);

  const tree = useMemo(() => {
    if (!catalog || !catalog.supported) {
      return { nodes: [] as ConfigTreeNode[], byPath: new Map<string, ConfigTreeNode>() };
    }
    const nodes = buildConfigTree([...catalog.keys, ...envSpecs], values);
    const byPath = new Map<string, ConfigTreeNode>();
    const walk = (list: readonly ConfigTreeNode[]): void => {
      for (const node of list) {
        byPath.set(node.path, node);
        walk(node.children);
      }
    };
    walk(nodes);
    const q = query.trim();
    const kept = pruneTree(nodes, (node) => {
      if (node.extra) return filter !== 'unset' && matchesQuery(node.path, '', q);
      if (!node.spec) return false;
      const set = currentValue(node.path) !== undefined;
      if (filter === 'set' && !set) return false;
      if (filter === 'unset' && set) return false;
      return matchesQuery(node.path, node.spec.description, q);
    });
    return { nodes: kept, byPath };
  }, [catalog, currentValue, envSpecs, filter, query, values]);

  const treeHandlers: ConfigTreeHandlers = {
    isOpen: (node) => {
      // 只有搜索强制全开（命中项不能藏在折起来的分支里）；过滤档不影响折叠——
      // 默认档「已配置」下不让折，用户点箭头就没反应
      if (query.trim() !== '') return true;
      const flag = expanded[node.path];
      if (flag !== undefined) return flag;
      return treeHasValue(node, (path) => currentValue(path) !== undefined);
    },
    onToggle: (path) => {
      const node = tree.byPath.get(path);
      const open = node ? treeHandlers.isOpen(node) : false;
      setExpanded((prev) => ({ ...prev, [path]: !open }));
    },
    hasValue: (path) => currentValue(path) !== undefined,
    isManaged,
    lockedEntriesOf,
    valueOf: currentValue,
    onChange: setEdit,
  };

  const setAllOpen = (open: boolean): void => {
    const next: Record<string, boolean> = {};
    for (const node of tree.byPath.values()) if (node.children.length > 0) next[node.path] = open;
    setExpanded(next);
    setCollapseSignal((s) => ({ value: open, nonce: s.nonce + 1 }));
  };

  const displayError =
    error ??
    (catalogQuery.error
      ? String(catalogQuery.error)
      : configQuery.error
        ? String(configQuery.error)
        : null);

  return {
    fb,
    target,
    file,
    setFile,
    manage,
    catalog,
    view,
    draft,
    setDraft,
    error,
    setError,
    query,
    setQuery,
    filter,
    setFilter,
    expanded,
    collapseSignal,
    rawMode,
    setRawMode,
    rawText,
    setRawText,
    diffState,
    setDiffState,
    values,
    modelOptions,
    currentValue,
    setEdit,
    dirty,
    rawInvalid,
    rawDirty,
    save,
    commitRawToDraft,
    showPendingDiff,
    profileAction,
    compareTo,
    saveInto,
    restoreBaseline,
    tree,
    treeHandlers,
    setAllOpen,
    displayError,
    load,
  };
}
