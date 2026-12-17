import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileWarning, RefreshCw, SlidersHorizontal } from 'lucide-react';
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
import { harnessUiOf } from '@/lib/harness-meta';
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
import { cn } from '@/lib/utils';
import { useToast } from '@/components/Toast';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { ConfigTree, type ConfigTreeHandlers } from './ConfigTree';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip } from '@/components/ui/tooltip';
import type { RowEdit } from './ConfigValueRow';
import { ConfigVault } from './ConfigVault';
import { DiffDialog } from './DiffDialog';

const FILE_LABEL: Record<ConfigFileId, MessageKey> = {
  user: 'cfg.file.user',
  project: 'cfg.file.project',
  projectLocal: 'cfg.file.projectLocal',
  global: 'cfg.file.global',
};

type Filter = 'set' | 'all' | 'unset';

/** env 变量的文档类型 → 表单类型串（控件种类由 controlOf 从类型串推）。 */
const ENV_TYPE: Record<ConfigEnvVarSpec['kind'], string> = {
  string: 'string',
  boolean: 'Boolean',
  number: 'number',
  list: 'array of strings',
  enum: 'enum',
  path: 'string',
};

const FILTERS: { key: Filter; label: MessageKey }[] = [
  { key: 'set', label: 'cfg.setOnly' },
  { key: 'all', label: 'cfg.all' },
  { key: 'unset', label: 'cfg.unsetOnly' },
];

/**
 * 资源管理 · 配置视图：一个 harness 的配置文件全量接管。
 *
 * 词表（含未设置的键）由服务端按官方文档派生；表单改动先攒成 edits，
 * 一次 PUT 落到活文件并同步激活快照。切换快照与漂移都先弹 diff 再落盘。
 */
export function HarnessConfigPanel({
  harness,
  projectId,
  onDirtyCount,
  controlledFile,
  variant = 'full',
  onOpenEditor,
  onFileChange,
}: {
  /** 资源管理页的 harness 页签（'all' 时取第一个有配置面的）。 */
  harness: Harness | 'all';
  /** global 视图没有项目（project 档不出现）。 */
  projectId: number | null;
  /** 未保存草稿处数上提（抽屉头徽标与关闭确认用）；null = 无未保存改动。 */
  onDirtyCount?: (n: number | null) => void;
  /** 受控档位（抽屉跟随主页面档位时下发；undefined = 组件自管，照旧默认）。 */
  controlledFile?: ConfigFileId;
  /**
   * 面板形态：full = 完整编辑（配置树/raw/保存——抽屉用）；manage = 主页面形态，
   * 只管档位、漂移与快照备份，编辑入口收进「查看与编辑」按钮（编辑走抽屉）。
   */
  variant?: 'full' | 'manage';
  /** manage 形态的「查看与编辑」按钮回调。 */
  onOpenEditor?: () => void;
  /** manage 形态受控档位的切换回调（与 controlledFile 配对）。 */
  onFileChange?: (file: ConfigFileId) => void;
}) {
  const t = useT();
  const { show: showToast } = useToast();
  // 按钮本体自持三态反馈（loading 转圈 / success 打勾 / 失败 toast），与全站统一
  const fb = useActionFeedback();
  const queryClient = useQueryClient();
  // 'all' 页签要落到一个真有配置面的 harness 上：面清单由 /capabilities 派生
  const capsQuery = useQuery({
    queryKey: ['capabilities'],
    queryFn: () => api.capabilities(),
    staleTime: Infinity,
    retry: false,
  });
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
  /** 表单草稿（临时）：树与原始视图都改它，保存才写盘。null = 与 view.values 一致。 */
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // 默认只看已配置的（文件里真有 key 的）；「全部」才把词表里没配的键亮出来
  const [filter, setFilter] = useState<Filter>('set');
  /** 每个对象节点的展/收（没记过就看默认：里面有已配置的值就展开）。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** 「全部展开/收起」广播（行内 map/array 编辑器的展开态不受 expanded 表管，见 ConfigValueRow）。 */
  const [collapseSignal, setCollapseSignal] = useState<{ value: boolean; nonce: number }>({ value: true, nonce: 0 });
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState('');
  const [diffState, setDiffState] = useState<{
    title: string;
    beforeLabel: string;
    afterLabel: string;
    before: string;
    after: string;
    split?: boolean;
    acceptKey: string;
    onAccept: () => void;
  } | null>(null);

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

  // 模型候选恒空（模型卡已退役——拉取与配置收进步骤条模型步）；配置树下拉退化为手敲
  const modelOptions: ConfigModelOption[] = [];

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

  /** env 节点底下那行：文档里的变量名当候选（能搜），也允许自己敲一个。 */
  const envFooter = (node: ConfigTreeNode, depth: number): ReactNode =>
    node.path !== 'env' || !catalog ? null : (
      <EnvVarPicker
        depth={depth}
        envVars={catalog.envVars}
        exists={(name) => currentValue(`env.${name}`) !== undefined}
        onAdd={(name) => setEdit(`env.${name}`, { value: '' })}
      />
    );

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

  if (!target) {
    return (
      <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 text-center">
        <FileWarning className="mx-auto h-8 w-8 text-neutral-600" />
        <p className="mt-3 text-sm text-neutral-300">{t('cfg.unsupportedHint')}</p>
      </div>
    );
  }

  if (catalog && !catalog.supported) {
    return (
      <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 text-center">
        <FileWarning className="mx-auto h-8 w-8 text-neutral-600" />
        <p className="mt-3 text-sm text-neutral-300">
          {t('cfg.unsupported', { harness: harnessUiOf(target).label })}
        </p>
        <p className="mt-1 text-xs text-neutral-500">{t('cfg.unsupportedHint')}</p>
      </div>
    );
  }

  if (!catalog || !view) {
    if (displayError) {
      return (
        <div className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-6 text-center text-xs text-neutral-500">
          {displayError}
        </div>
      );
    }
    // 首拉未回 = 同形状骨架：档位 chip 行 + 落点行 + 内容块（不用「…」，形状跳变刺眼）
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <div className="flex gap-1">
            {[0, 1].map((i) => (
              <Skeleton key={i} className="h-7 w-16 rounded-lg" />
            ))}
          </div>
          <Skeleton className="h-3 w-64" />
        </div>
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  // 项目的这一页只管项目自己的两份；用户级与全局键只在全局页里出现
  const inProject = projectId != null;
  const files = catalog.files.filter((f) =>
    inProject ? f.id === 'project' || f.id === 'projectLocal' : f.id === 'user' || f.id === 'global',
  );

  // 该 harness 无项目级配置文件（如 agy 只有 user/global）：占位说明，不摆空面板
  if (inProject && files.length === 0) {
    return (
      <div className="rounded-lg border border-edge/[0.06] bg-neutral-900/40 px-3 py-4 text-center text-xs text-neutral-500">
        {t('cfg.noProjectFiles')}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* 档位 + 落点 + 保存（受控档位的抽屉形态隐藏手动档位栏；manage 形态恒显示并绑定受控切换） */}
      <div className="flex flex-wrap items-center gap-2">
        {(!controlledFile || manage) && (
          <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5 w-fit">
            {files.map((f) => (
              <button
                key={f.id}
                onClick={() => (onFileChange ?? setFile)(f.id)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
                  file === f.id
                    ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                    : 'text-neutral-500 hover:text-neutral-300',
                )}
              >
                {t(FILE_LABEL[f.id])}
              </button>
            ))}
          </div>
        )}
        <Tooltip label={t('cfg.fileHint')} className="min-w-0">
          <span className="block break-all font-mono text-10 text-neutral-600">
            {view.path || '—'}
          </span>
        </Tooltip>
        {!view.exists && <span className="text-10 text-amber-400/80">{t('cfg.notExists')}</span>}
        <div className="ml-auto flex items-center gap-2">
          {manage ? (
            onOpenEditor && (
              <button
                onClick={onOpenEditor}
                className="inline-flex items-center gap-1.5 rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90"
              >
                <SlidersHorizontal className="size-3.5" />
                {t('cfg.setup.openEditor')}
              </button>
            )
          ) : (
            <>
              {dirty && (
                <button
                  onClick={() => void showPendingDiff()}
                  className="text-11 text-amber-300 underline decoration-dotted decoration-amber-300/40 underline-offset-2 hover:text-amber-200"
                >
                  {t('cfg.dirtyBadge')}
                </button>
              )}
              {dirty && (
                <button
                  onClick={() => setDraft(null)}
                  className="rounded-md bg-neutral-800 px-2 py-1 text-11 text-neutral-300 hover:bg-neutral-700"
                >
                  {t('cfg.reset')}
                </button>
              )}
              <button
                disabled={fb.stateOf('cfg-save') === 'loading' || !dirty}
                onClick={() => void save()}
                className="rounded-md bg-mac-accent px-3 py-1 text-11 font-medium text-white hover:opacity-90 disabled:opacity-40"
              >
                <FeedbackIcon state={fb.stateOf('cfg-save')} className="h-3 w-3" />
                {t('cfg.save')}
              </button>
            </>
          )}
          <Tooltip label={t('cfg.reload')} side="top">
            <button
              onClick={() => void load()}
              className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {displayError && <p className="text-11 text-red-400">{t('cfg.saveFailed', { error: displayError })}</p>}

      {/* 漂移：先看差异；两个方向都要过 diff 确认——文件→基线（采纳外部改动）与 基线→文件（恢复到差异之前） */}
      {view.drifted && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2">
          <FileWarning className="h-4 w-4 text-amber-400" />
          <span className="text-xs text-amber-200">{t('cfg.drift')}</span>
          <span className="text-11 text-neutral-500">{t('cfg.driftHint')}</span>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() =>
                setDiffState({
                  title: t('cfg.diffTitle'),
                  beforeLabel: t('cfg.diffProfile'),
                  afterLabel: t('cfg.diffLive'),
                  before: view.activeText ?? '',
                  after: view.liveText,
                  acceptKey: 'cfg.driftAccept',
                  onAccept: () => void profileAction({ action: 'acceptDrift', id: view.activeId }),
                })
              }
              className="rounded-md bg-neutral-800 px-2 py-1 text-11 text-neutral-200 hover:bg-neutral-700"
            >
              {t('cfg.driftDiff')}
            </button>
            <button
              disabled={fb.stateOf('cfg-restore-baseline') === 'loading'}
              onClick={() => void restoreBaseline()}
              className="rounded-md bg-amber-500/20 px-2 py-1 text-11 text-amber-200 hover:bg-amber-500/30 disabled:opacity-40"
            >
              <FeedbackIcon state={fb.stateOf('cfg-restore-baseline')} className="h-3 w-3" />
              {t('cfg.driftRestore')}
            </button>
          </div>
        </div>
      )}

      <ConfigVault
        profiles={view.profiles}
        activeId={view.activeId}
        enabled={files.find((f) => f.id === file)?.profiles ?? false}
        backups={view.backups}
        stateOf={fb.stateOf}
        onCompareProfile={(id) => void compareTo('profile', { id })}
        onCompareBackup={(backupId) => void compareTo('backup', { backupId })}
        onCompareDisk={() => void compareTo('live', {})}
        onSaveInto={(id) => void saveInto(id)}
        onCreate={(name) => void saveInto(null, name)}
        onRename={(id, name) => void profileAction({ action: 'rename', id, name }, `cfg-rename:${id}`)}
        onDuplicate={(id) => void profileAction({ action: 'duplicate', id }, `cfg-dup:${id}`)}
        onRemove={(id) => void profileAction({ action: 'remove', id }, `cfg-remove:${id}`)}
      />

      {/* 编辑区（配置树/raw）只在 full 形态出现——manage 主页面只管档位/漂移/快照备份 */}
      {!manage && (
      <>
      {/* 搜索 / 过滤 / 原始视图 */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('cfg.search')}
          className="w-56 rounded-md bg-neutral-900 border border-edge/[0.08] px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-mac-accent/50"
        />
        <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              className={cn(
                'rounded-md px-2 py-0.5 text-11',
                filter === f.key ? 'bg-neutral-800 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {t(f.label)}
            </button>
          ))}
        </div>
        <button
          onClick={() => setAllOpen(true)}
          className="rounded-md px-2 py-1 text-11 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
        >
          {t('cfg.expandAll')}
        </button>
        <button
          onClick={() => setAllOpen(false)}
          className="rounded-md px-2 py-1 text-11 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
        >
          {t('cfg.collapseAll')}
        </button>
        <Tooltip label={t('cfg.rawHint')} className="ml-auto">
          <button
            onClick={() => {
              if (rawMode) {
                // 切回树：raw 编辑落进草稿（非法文本留在 raw 里不丢）
                if (commitRawToDraft()) setRawMode(false);
                return;
              }
              setRawText(textOf(values));
              setRawMode(true);
            }}
            className={cn(
              'rounded-md px-2 py-1 text-11',
              rawMode ? 'bg-neutral-800 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
            )}
          >
            {t('cfg.raw')}
          </button>
        </Tooltip>
      </div>

      {rawMode ? (
        <div className="space-y-2">
          <textarea
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            spellCheck={false}
            className="w-full min-h-[280px] rounded-xl border border-edge/[0.08] bg-neutral-950/60 p-3 font-mono text-11 leading-5 text-neutral-200 focus:outline-none"
          />
          <div className="flex items-center gap-2">
            <button
              disabled={fb.stateOf('cfg-save') === 'loading' || !rawDirty || rawInvalid}
              onClick={() => {
                const pending = commitRawToDraft();
                if (!pending) return;
                setRawMode(false);
                void save(pending);
              }}
              className="rounded-md bg-mac-accent px-3 py-1 text-11 font-medium text-white hover:opacity-90 disabled:opacity-40"
            >
              {t('cfg.save')}
            </button>
            <button
              disabled={!rawDirty}
              onClick={() => setRawText(textOf(values))}
              className="rounded-md bg-neutral-800 px-2 py-1 text-11 text-neutral-300 hover:bg-neutral-700 disabled:opacity-40"
            >
              {t('cfg.reset')}
            </button>
            {rawInvalid && (
              <span className="text-11 text-red-400">
                {catalog?.rawFormat === 'toml' ? t('cfg.invalidToml') : t('cfg.invalidJson')}
              </span>
            )}
          </div>
        </div>
      ) : (
        <>
          {tree.nodes.length === 0 && <p className="text-11 text-neutral-500">{t('cfg.empty')}</p>}
          {tree.nodes.length > 0 && (
            <section className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-1.5">
              <ConfigTree nodes={tree.nodes} handlers={treeHandlers} modelOptions={modelOptions} collapseSignal={collapseSignal} footer={envFooter} />
            </section>
          )}
        </>
      )}
      </>
      )}

      {diffState && (
        <DiffDialog
          open
          title={diffState.title}
          beforeLabel={diffState.beforeLabel}
          afterLabel={diffState.afterLabel}
          before={diffState.before}
          after={diffState.after}
          split={diffState.split}
          onClose={() => setDiffState(null)}
          footer={
            <>
              <button
                onClick={() => setDiffState(null)}
                className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => {
                  diffState.onAccept();
                  setDiffState(null);
                }}
                className="rounded-lg bg-mac-accent px-3 py-1.5 text-xs text-white hover:opacity-90"
              >
                {t(diffState.acceptKey as MessageKey)}
              </button>
            </>
          }
        />
      )}
    </div>
  );
}

/**
 * env 底下「加一个变量」：候选是文档里的变量名（可搜），也允许自己敲一个——
 * 值先进 edits 再照常保存。
 */
function EnvVarPicker({
  depth,
  envVars,
  exists,
  onAdd,
}: {
  depth: number;
  envVars: readonly ConfigEnvVarSpec[];
  exists: (name: string) => boolean;
  onAdd: (name: string) => void;
}) {
  const t = useT();
  const [picked, setPicked] = useState('');
  const spec = envVars.find((v) => v.name === picked);
  return (
    <div style={{ paddingLeft: depth * 14 }} className="flex items-start gap-1.5 rounded-md px-1 py-1">
      {/* 391 个候选走统一 Combobox（虚拟滚动 + 可搜）；词表是建议不是白名单，creatable 兜自由输入。
          选定即落进表单（待保存行），不再要一次「写入」——值下一步就能填。 */}
      <Combobox
        value={picked}
        options={envVars.map((v) => ({ value: v.name, hint: v.description }))}
        onChange={(name) => {
          if (!name) {
            setPicked('');
            return;
          }
          if (exists(name)) {
            setPicked(name);
            return;
          }
          onAdd(name);
          setPicked('');
        }}
        placeholder={t('cfg.addEnvVar')}
        searchPlaceholder={t('cfg.search')}
        creatable
        className="w-[38%] shrink-0 font-mono text-11"
      />
      <div className="min-w-0 flex-1">
        {spec && <p className="truncate text-11 text-neutral-500">{spec.description}</p>}
        {spec && exists(picked) && (
          <p className="text-11 text-neutral-600">{t('cfg.alreadySet')}</p>
        )}
      </div>
    </div>
  );
}
