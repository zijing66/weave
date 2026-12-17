import { useCallback, useEffect, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Combobox } from '@/components/ui/combobox';
import { FieldHint } from '@/components/ui/field-hint';
import { sessionLabel } from '@/lib/hook-payload';
import type { SessionRow } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import type { LifecycleGroup } from '@/components/tasks/build-lifecycle-groups';
import { useCanvasTintClass } from '@/components/CanvasBackground';
import { layoutMindmap, type LaidNode } from './lifecycle-mindmap/layout';
import { useMindmapData } from './lifecycle-mindmap/use-mindmap-data';
import { MindmapCanvas } from './lifecycle-mindmap/MindmapCanvas';
import { MindmapDetailPanel } from './lifecycle-mindmap/MindmapDetailPanel';

export {
  layoutMindmap,
  type LaidEdge,
  type LaidNode,
  type MindmapKind,
  type RuleInfo,
} from './lifecycle-mindmap/layout';

/**
 * 生命周期思维导图（Weave 画布第二视图，项目形态）：每个折叠根 = 一次
 * prompt（lifecycle 组）；展开 → 组内 hook 事件（时序，SubagentStop 打
 * subagent tag）→ 事件触发的指令 → 指令执行详情，层级如思维导图。
 * 父节点挂 tag（未正常结束 / subagent×n / 指令×n）；链路上存在 pending
 * 指令的节点常亮 amber 高光，新建指令入场闪烁（weave-node-flash）。
 */
export function LifecycleMindmap({
  projectId,
  sessionId,
  sessions,
  harness,
  onSelect,
  focusGroupId,
  focusGroup,
  running,
  answerable,
  onOpenAnswer,
}: {
  projectId: number;
  sessionId: string;
  sessions?: SessionRow[];
  /** 会话归属 harness——分组/画布生命周期表按它取（D7 表驱动）；缺省回落名表首项。 */
  harness?: Harness | null;
  onSelect?: (sessionId: string) => void;
  /**
   * 单组模式（任务视图组展开）：只渲染该 prompt 组、根默认展开，隐藏会话下拉
   * ——「思维导图与事件链的一个 prompt 放在一起」的合体形态。
   */
  focusGroupId?: string;
  /**
   * 单组模式的权威组切片（调用方分组结果直传）：组内事件可能整段早于本组件
   * 自拉的最新 300 窗口（历史 turn / 会话引导组），按 id 过滤会落空误报空态。
   */
  focusGroup?: LifecycleGroup;
  /** 会话正在干活（最新 turn 未 Stop = 执行中）：组头 tag 显「执行中」而非「未正常结束」。 */
  running?: boolean;
  /** 该组根节点是否挂「待答」tag（调用方按会话待答态 + 该组是否被阻塞的
   *  当前组判定；点击 tag 打开调用方的作答弹窗——组件不自持问答面）。 */
  answerable?: boolean;
  /** 点根节点待答 tag 的回调（打开远程作答弹窗）。 */
  onOpenAnswer?: () => void;
}) {
  const t = useT();
  const tintClass = useCanvasTintClass();
  const catalog = useHarnessCatalog();
  /** 生命周期表按会话 harness 取（D7——分组差异是 harness 知识，不写死 claude）。 */
  const lifecycle = catalog.get(harness)?.lifecycle ?? null;
  const { events, ruleInfo, groups, runningGroups, sessionModel, flashKey } = useMindmapData({
    projectId,
    sessionId,
    focusGroupId,
    focusGroup,
    lifecycle,
    running,
  });

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  /** 点击节点打开的右上角明细面板（点面板外关闭）。 */
  const [detailNode, setDetailNode] = useState<LaidNode | null>(null);

  useEffect(() => {
    // 单组模式根默认展开（进入即见该 prompt 的事件序）；会话模式全折叠。
    setExpanded(focusGroupId ? new Set([`g:${focusGroupId}`]) : new Set());
    setDetailNode(null);
  }, [focusGroupId]);

  const onToggle = useCallback((key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const openDetail = useCallback((n: LaidNode) => setDetailNode(n), []);

  const laid = useMemo(
    () =>
      lifecycle
        ? layoutMindmap(groups, expanded, ruleInfo, sessionModel, lifecycle)
        : { nodes: [], edges: [] },
    [groups, expanded, ruleInfo, sessionModel, lifecycle],
  );

  return (
    <div className={cn('space-y-2', focusGroupId && 'h-full')}>
      {!focusGroupId && (
        <div className="flex items-center gap-2">
          <label className="text-11 text-neutral-500">{t('hooks.mindmap.pickSession')}</label>
          <Combobox
            value={sessionId}
            onChange={(v) => onSelect?.(v)}
            className="rounded-md bg-neutral-900 px-2 py-1 text-xs"
            options={(sessions ?? []).map((s) => ({
              value: s.sessionId,
              label: sessionLabel(s.title, s.sessionId),
            }))}
          />
          <span className="text-11 text-neutral-500">
            {events === null ? t('hooks.loading') : t('catbar.items', { n: groups.length })}
          </span>
          <FieldHint className="ml-auto">{t('hooks.mindmap.hint')}</FieldHint>
        </div>
      )}

      <div
        className={cn(
          'relative rounded-lg',
          tintClass,
          focusGroupId ? 'h-full border-0' : 'h-96 border border-edge/[0.06]',
        )}
        onClick={() => setDetailNode(null)}
      >
        {events === null && !focusGroup ? (
          <div className="flex h-full items-center justify-center text-xs text-neutral-500">
            {t('hooks.loading')}
          </div>
        ) : laid.nodes.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-neutral-500">
            {t('hooks.mindmap.empty')}
          </div>
        ) : (
          <MindmapCanvas
            laid={laid}
            onToggle={onToggle}
            flashKey={flashKey}
            ruleInfo={ruleInfo}
            runningGroups={runningGroups}
            answerable={answerable}
            onOpenAnswer={onOpenAnswer}
            onOpenDetail={openDetail}
            focusGroupId={focusGroupId}
          />
        )}

        {detailNode && (
          <MindmapDetailPanel
            node={detailNode}
            runningGroups={runningGroups}
            onClose={() => setDetailNode(null)}
          />
        )}
      </div>
    </div>
  );
}
