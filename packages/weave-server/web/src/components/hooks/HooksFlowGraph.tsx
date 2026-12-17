import { useEffect, useMemo } from 'react';
import {
  Controls,
  Handle,
  Position,
  ReactFlow,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  hookEventsOf,
  normalizeHookRuleSource,
  type HandlerConfig,
  type HookRule,
} from '@/lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { ScrollText, Workflow, Zap, type LucideIcon } from 'lucide-react';
import { CanvasBackground, useCanvasTintClass } from '@/components/CanvasBackground';
import { HANDLER_ICONS, HANDLER_LABEL_KEYS, HANDLER_TYPES } from './hooks-model';

type SourceData = { event: string };
type RuleData = {
  rule: HookRule;
  scopeLabel: string;
};
type HandlerData = { handlerType: HandlerConfig['type']; count: number };

type SourceFlowNode = Node<SourceData, 'source'>;
type RuleFlowNode = Node<RuleData, 'rule'>;
type HandlerFlowNode = Node<HandlerData, 'handler'>;
type FlowNode = SourceFlowNode | RuleFlowNode | HandlerFlowNode;
type FlowEdge = Edge<{ ruleId: string }>;

function SourceNode({ data }: NodeProps<SourceFlowNode>) {
  return (
    <div className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-neutral-900/90 px-2.5 py-1.5 shadow-mac-sm">
      <Zap className="h-3 w-3 shrink-0 text-amber-400" />
      <span className="text-11 font-medium text-neutral-200">{data.event}</span>
      <Handle type="source" position={Position.Right} className="!bg-amber-400/80" />
    </div>
  );
}

function RuleNode({ data }: NodeProps<RuleFlowNode>) {
  const t = useT();
  const rule = data.rule;
  const HandlerIcon = HANDLER_ICONS[rule.handler.type];
  const src = normalizeHookRuleSource(rule.source);
  const eventLabel = src.kind === 'webhook' ? src.routeId : src.event;
  return (
    <div
      className={cn(
        'w-[220px] rounded-lg border bg-neutral-900/90 px-3 py-2 shadow-mac-sm transition-opacity',
        rule.enabled ? 'border-blue-500/40' : 'border-edge/[0.08] opacity-60',
      )}
    >
      <Handle type="target" position={Position.Left} className="!bg-blue-400/80" />
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-100">
          {rule.name}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <Badge variant="command" className="gap-1">
          <HandlerIcon className="h-3 w-3" />
          {t(HANDLER_LABEL_KEYS[rule.handler.type])}
        </Badge>
        <span className="truncate text-10 text-neutral-500" title={data.scopeLabel}>
          {eventLabel} · {data.scopeLabel}
        </span>
      </div>
      <Handle type="source" position={Position.Right} className="!bg-blue-400/80" />
    </div>
  );
}

function HandlerNode({ data }: NodeProps<HandlerFlowNode>) {
  const t = useT();
  const Icon = HANDLER_ICONS[data.handlerType];
  return (
    <div className="flex w-[170px] items-center gap-2 rounded-lg border border-edge/[0.08] bg-neutral-900/90 px-3 py-2 shadow-mac-sm">
      <Handle type="target" position={Position.Left} className="!bg-blue-400/80" />
      <Icon className="h-3.5 w-3.5 shrink-0 text-purple-300" />
      <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-200">
        {t(HANDLER_LABEL_KEYS[data.handlerType])}
      </span>
      <span className="text-10 text-neutral-500">{data.count}</span>
      <Handle type="source" position={Position.Right} className="!bg-blue-400/80" />
    </div>
  );
}

const nodeTypes = {
  source: SourceNode,
  rule: RuleNode,
  handler: HandlerNode,
};

const NO_FLOW_EDGES: FlowEdge[] = [];

const COL_X = { source: 0, rule: 320, handler: 640 };
const ROW_Y = 100;

function buildGraph(
  rules: HookRule[],
  projectById: Map<number, string>,
  t: ReturnType<typeof useT>,
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];

  // 事件源列：core 事件词表并集顺序，只画被规则引用的事件。
  const used = new Set<string>();
  for (const r of rules) {
    const src = normalizeHookRuleSource(r.source);
    if (src.kind === 'hook-event') used.add(src.event);
  }
  hookEventsOf('any').filter((e) => used.has(e)).forEach((event, i) => {
    nodes.push({
      id: `src:${event}`,
      type: 'source',
      position: { x: COL_X.source, y: i * ROW_Y },
      data: { event },
    });
  });

  // 规则列 + 源→规则、规则→处理器 两条边。
  rules.forEach((rule, i) => {
    const scopeLabel =
      rule.projectId === null
        ? t('hooks.scopeGlobal')
        : (projectById.get(rule.projectId) ?? t('hooks.scopeProjectId', { id: rule.projectId }));
    nodes.push({
      id: `rule:${rule.id}`,
      type: 'rule',
      position: { x: COL_X.rule, y: i * ROW_Y },
      data: { rule, scopeLabel },
    });
    const src = normalizeHookRuleSource(rule.source);
    if (src.kind === 'hook-event') {
      edges.push({
        id: `e:${src.event}->${rule.id}`,
        source: `src:${src.event}`,
        target: `rule:${rule.id}`,
        data: { ruleId: rule.id },
      });
    }
    edges.push({
      id: `e:${rule.id}->${rule.handler.type}`,
      source: `rule:${rule.id}`,
      target: `h:${rule.handler.type}`,
      data: { ruleId: rule.id },
    });
  });

  // 处理器列：按 handler.type 去重。
  HANDLER_TYPES.filter((type) => rules.some((r) => r.handler.type === type)).forEach(
    (type, i) => {
      nodes.push({
        id: `h:${type}`,
        type: 'handler',
        position: { x: COL_X.handler, y: i * ROW_Y },
        data: {
          handlerType: type,
          count: rules.filter((r) => r.handler.type === type).length,
        },
      });
    },
  );

  return { nodes, edges };
}

/** 链路图：事件源 → 规则 → 处理器（静态拓扑 + 可拖拽节点位置）。 */
export function HooksFlowGraph({
  rules,
  isActiveRule,
  projectById,
}: {
  rules: HookRule[] | null;
  isActiveRule: (rule: HookRule) => boolean;
  projectById: Map<number, string>;
}) {
  const t = useT();
  const tintClass = useCanvasTintClass();
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([]);
  // 数据流画布只展示当前生效的规则：项目模式的插件规则随项目级开关
  // （effective：项目显式启用可复活全局停用、显式停用否决全局启用）；
  // 其余（非插件规则 / 全局模式）看规则级 enabled。停用规则留在列表里管理。
  const built = useMemo(
    () => (rules ? buildGraph(rules.filter(isActiveRule), projectById, t) : null),
    [rules, isActiveRule, projectById, t],
  );
  // edges 无拖拽编辑（未接 onEdgesChange）→ 纯派生，不进 state；nodes 要保留拖拽位置。
  const edges = built?.edges ?? NO_FLOW_EDGES;

  useEffect(() => {
    if (!built) return;
    // 保留用户拖出来的节点位置，只更新数据 / 集合。
    setNodes((prev) => {
      const pos = new Map(prev.map((n) => [n.id, n.position]));
      return built.nodes.map((n) => {
        const p = pos.get(n.id);
        return p ? ({ ...n, position: p } as FlowNode) : n;
      });
    });
  }, [built, setNodes]);

  return (
    <Card>
      <CardHeader className="flex-col gap-1.5">
        <div className="flex w-full items-center gap-2">
          <CardTitle>{t('hooks.flowTitle')}</CardTitle>
          {rules && rules.length === 0 && (
            <span className="text-11 text-neutral-500">{t('hooks.emptyFlow')}</span>
          )}
          {rules && rules.length > 0 && !rules.some(isActiveRule) && (
            <span className="text-11 text-neutral-500">{t('hooks.emptyFlowDisabled')}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-11 text-neutral-500">
          <LegendChip icon={Zap} tone="text-amber-400" label={t('hooks.colSource')} />
          <LegendChip icon={Workflow} tone="text-blue-400" label={t('hooks.colRule')} />
          <LegendChip icon={ScrollText} tone="text-purple-300" label={t('hooks.colHandler')} />
        </div>
      </CardHeader>
      <CardContent className="p-2">
        <div className={cn('h-80 rounded-lg border border-edge/[0.06]', tintClass)}>
          {/* 数据到位后才挂 ReactFlow — fitView 首帧就能对上铺满的图。 */}
          {nodes.length > 0 ? (
            <ReactFlow
              nodes={nodes}
              onNodesChange={onNodesChange}
              edges={edges}
              nodeTypes={nodeTypes}
              fitView
              minZoom={0.15}
              maxZoom={1.5}
              nodesDraggable
              nodesConnectable={false}
              deleteKeyCode={null}
              defaultEdgeOptions={{
                type: 'smoothstep',
                style: { stroke: 'rgb(var(--w-edge) / 0.25)', strokeWidth: 1.5 },
              }}
            >
              <CanvasBackground />
              <Controls showInteractive={false} />
            </ReactFlow>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-neutral-500">
              {rules !== null && !rules.some(isActiveRule)
                ? t(rules.length === 0 ? 'hooks.emptyFlow' : 'hooks.emptyFlowDisabled')
                : t('hooks.loading')}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function LegendChip({
  icon: Icon,
  tone,
  label,
}: {
  icon: LucideIcon;
  tone: string;
  label: string;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <Icon className={cn('h-3 w-3', tone)} />
      {label}
    </span>
  );
}
