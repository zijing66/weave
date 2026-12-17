import type { ReactNode } from 'react';
import type { ConfigCatalogResponse, ConfigModelOption } from '@/lib/api';
import { textOf, type ConfigTreeNode } from '@/lib/config-form';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import type { ActionFeedback } from '@/lib/action-feedback';
import { ConfigTree, type ConfigTreeHandlers } from './ConfigTree';
import type { RowEdit } from './ConfigValueRow';
import { EnvVarPicker } from './EnvVarPicker';
import type { ConfigFilter } from './use-harness-config';

const FILTERS: { key: ConfigFilter; label: MessageKey }[] = [
  { key: 'set', label: 'cfg.setOnly' },
  { key: 'all', label: 'cfg.all' },
  { key: 'unset', label: 'cfg.unsetOnly' },
];

export function HarnessConfigEditor({
  catalog,
  query,
  setQuery,
  filter,
  setFilter,
  rawMode,
  setRawMode,
  rawText,
  setRawText,
  rawInvalid,
  rawDirty,
  values,
  tree,
  treeHandlers,
  modelOptions,
  collapseSignal,
  setAllOpen,
  commitRawToDraft,
  save,
  fb,
  currentValue,
  setEdit,
}: {
  catalog: ConfigCatalogResponse;
  query: string;
  setQuery: (value: string) => void;
  filter: ConfigFilter;
  setFilter: (filter: ConfigFilter) => void;
  rawMode: boolean;
  setRawMode: (value: boolean) => void;
  rawText: string;
  setRawText: (value: string) => void;
  rawInvalid: boolean;
  rawDirty: boolean;
  values: Record<string, unknown>;
  tree: { nodes: ConfigTreeNode[]; byPath: Map<string, ConfigTreeNode> };
  treeHandlers: ConfigTreeHandlers;
  modelOptions: ConfigModelOption[];
  collapseSignal: { value: boolean; nonce: number };
  setAllOpen: (open: boolean) => void;
  commitRawToDraft: () => Record<string, unknown> | null;
  save: (pending?: Record<string, unknown>) => Promise<void>;
  fb: ActionFeedback;
  currentValue: (dotted: string) => unknown;
  setEdit: (dotted: string, edit: RowEdit) => void;
}) {
  const t = useT();
  /** env 节点底下那行：文档里的变量名当候选（能搜），也允许自己敲一个。 */
  const envFooter = (node: ConfigTreeNode, depth: number): ReactNode =>
    node.path !== 'env' ? null : (
      <EnvVarPicker
        depth={depth}
        envVars={catalog.envVars}
        exists={(name) => currentValue(`env.${name}`) !== undefined}
        onAdd={(name) => setEdit(`env.${name}`, { value: '' })}
      />
    );

  return (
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
                {catalog.rawFormat === 'toml' ? t('cfg.invalidToml') : t('cfg.invalidJson')}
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
  );
}
