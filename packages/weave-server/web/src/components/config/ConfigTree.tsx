import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, Lock } from 'lucide-react';
import type { ConfigTreeNode } from '@/lib/config-form';
import { textOf } from '@/lib/config-form';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfigValueRow, TREE_INDENT, type RowEdit } from './ConfigValueRow';

export interface ConfigTreeHandlers {
  /** 这个节点展不展开（默认展开哪些由调用方定）。 */
  isOpen: (node: ConfigTreeNode) => boolean;
  onToggle: (path: string) => void;
  hasValue: (path: string) => boolean;
  isManaged: (path: string) => boolean;
  /** 这个数组里 weave 自己写进去的条目。 */
  lockedEntriesOf: (path: string) => readonly string[];
  valueOf: (path: string) => unknown;
  onChange: (path: string, edit: RowEdit) => void;
}

function countSet(node: ConfigTreeNode, hasValue: (path: string) => boolean): number {
  if (node.children.length === 0) return hasValue(node.path) ? 1 : 0;
  return node.children.reduce((sum, child) => sum + countSet(child, hasValue), 0);
}

/**
 * 配置树：JSON 的嵌套结构原样摆出来——对象可展开，叶子右边直接出控件，
 * 文件里存在但词表没收的键只读列在后面（那个键只能去原始 JSON 视图改）。
 */
export function ConfigTree({
  nodes,
  depth = 0,
  handlers,
  modelOptions,
  collapseSignal,
  footer,
}: {
  nodes: readonly ConfigTreeNode[];
  depth?: number;
  handlers: ConfigTreeHandlers;
  /** 已拉到的模型候选（`model` 键的下拉数据源，透传给行控件）。 */
  modelOptions?: readonly { id: string; name?: string }[];
  /** 「全部展开/收起」广播（透传给行内 map/array 编辑器，见 ConfigValueRow）。 */
  collapseSignal?: { value: boolean; nonce: number };
  /** 展开对象节点后、子节点下面追加的一行（env 的「加一个变量」就在这儿）。 */
  footer?: (node: ConfigTreeNode, depth: number) => ReactNode;
}) {
  const t = useT();
  return (
    <div>
      {nodes.map((node) => {
        if (node.children.length > 0) {
          const open = handlers.isOpen(node);
          const setCount = countSet(node, handlers.hasValue);
          return (
            <div key={node.path}>
              <Tooltip label={node.path} className="w-full">
                <button
                  onClick={() => handlers.onToggle(node.path)}
                  style={{ paddingLeft: depth * TREE_INDENT }}
                  className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left hover:bg-neutral-800/30"
                >
                <span className="flex w-4 shrink-0 justify-center">
                  {open ? (
                    <ChevronDown className="h-3 w-3 text-neutral-600" />
                  ) : (
                    <ChevronRight className="h-3 w-3 text-neutral-600" />
                  )}
                </span>
                <span
                  className={cn(
                    'shrink-0 truncate font-mono text-11 leading-6',
                    setCount > 0 ? 'text-neutral-200' : 'text-neutral-500',
                  )}
                >
                  {node.segment}
                </span>
                <span className="text-10 text-neutral-600">
                  {setCount}/{node.children.length}
                </span>
                {node.spec?.group && (
                  <span className="truncate text-10 text-neutral-600/70">{node.spec.group}</span>
                )}
                {handlers.isManaged(node.path) && (
                  <span className="flex items-center gap-1 rounded bg-amber-500/10 px-1 text-10 text-amber-300">
                    <Lock className="h-2.5 w-2.5" />
                    {t('cfg.managed')}
                  </span>
                )}
                </button>
              </Tooltip>
              {open && (
                <ConfigTree nodes={node.children} depth={depth + 1} handlers={handlers} modelOptions={modelOptions} collapseSignal={collapseSignal} footer={footer} />
              )}
              {open && footer?.(node, depth + 1)}
            </div>
          );
        }
        if (!node.spec) {
          return (
            <div
              key={node.path}
              style={{ paddingLeft: depth * TREE_INDENT }}
              className="flex items-start gap-1.5 rounded-md px-1 py-1"
            >
              <span className="w-4 shrink-0" />
              <Tooltip label={t('cfg.extraHint')} className="min-w-0 shrink-0">
                <span className="block truncate font-mono text-11 leading-6 text-neutral-500">
                  {node.segment}
                </span>
              </Tooltip>
              <span className="shrink-0 pt-1 text-11 text-neutral-600">=</span>
              <span className="min-w-0 flex-1 truncate font-mono text-11 leading-6 text-neutral-600">
                {textOf(handlers.valueOf(node.path))}
              </span>
              <span className="shrink-0 rounded bg-neutral-800 px-1 py-0.5 text-10 text-neutral-500">
                {t('cfg.extra')}
              </span>
            </div>
          );
        }
        return (
          <ConfigValueRow
            key={node.path}
            spec={node.spec}
            label={node.segment}
            depth={depth}
            value={handlers.valueOf(node.path)}
            managed={handlers.isManaged(node.path)}
            locked={handlers.lockedEntriesOf(node.path)}
            modelOptions={modelOptions}
            collapseSignal={collapseSignal}
            onChange={(edit) => handlers.onChange(node.path, edit)}
          />
        );
      })}
    </div>
  );
}
