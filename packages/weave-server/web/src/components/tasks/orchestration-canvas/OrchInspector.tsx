import { Panel } from '@xyflow/react';
import { Copy, Link2, MessageSquare, Trash2, X } from 'lucide-react';
import type {
  NotifyChannelRow,
  OrchestrationEdge,
  OrchestrationNodeKind,
  SessionRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import type { ActionFeedback } from '@/lib/action-feedback';
import { sessionLabel } from '@/lib/hook-payload';
import { graphDirections, removeEdge, removeNode, type OrchDraft } from '../orchestration-graph';
import type { Editing } from '../orchestration-canvas-nodes';

/** 编辑画布右侧贴屏检查器：选中节点/边的就地编辑。 */
export function OrchInspector({
  draft,
  editing,
  selNode,
  selNodeKind,
  selEdge,
  selNodeOut,
  nodeLabel,
  sessionById,
  openMessages,
  patch,
  setSel,
  decisionConfigured,
  notifyChannels,
  fb,
  rotate,
  copyEndpoint,
}: {
  draft: OrchDraft;
  editing: Editing;
  selNode: string | null;
  selNodeKind: OrchestrationNodeKind | null;
  selEdge: OrchestrationEdge | null;
  selNodeOut: OrchestrationEdge[];
  nodeLabel: (nodeId: string) => string;
  sessionById: ReadonlyMap<string, SessionRow>;
  openMessages: (sessionId: string) => void;
  patch: (fn: (d: OrchDraft) => OrchDraft) => void;
  setSel: (s: { kind: 'node' | 'edge'; id: string } | null) => void;
  decisionConfigured: boolean | null;
  notifyChannels: NotifyChannelRow[] | null;
  fb: ActionFeedback;
  rotate: (nodeId: string) => void;
  copyEndpoint: (token: string) => void;
}) {
  const t = useT();
  return (
    <Panel
      position="top-right"
      className="nopan !m-0 w-80 overflow-y-auto rounded-none border-l border-edge/[0.12] bg-neutral-900/95 !bottom-0 p-2.5 shadow-mac"
      onClick={(e) => e.stopPropagation()}
    >
      {selNode && draft && selNodeKind === 'session' && (
        <div className="space-y-1.5 border-b border-edge/[0.08] pb-2.5">
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {sessionLabel(sessionById.get(selNode)?.title ?? null, selNode)}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setSel(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => openMessages(selNode)}
              className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06]"
            >
              <MessageSquare className="h-3 w-3" />
              {t('orch.openChat')}
            </button>
            <button
              type="button"
              onClick={() => {
                patch((d) => removeNode(d, selNode));
                setSel(null);
              }}
              className="inline-flex items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40"
            >
              <Trash2 className="h-3 w-3" />
              {t('orch.removeNode')}
            </button>
          </div>
          {/* 中间节点可勾「自然回合触发下游」（入口恒可，不用勾）。 */}
          {!graphDirections(draft.nodes, draft.edges).entries.some((n) => n.id === selNode) && (
            <Tooltip label={t('orch.autoFireHint')}>
              <button
                type="button"
                onClick={() =>
                  patch((d) => ({
                    ...d,
                    nodes: d.nodes.map((n) =>
                      n.id === selNode ? { ...n, autoFire: !n.autoFire } : n,
                    ),
                  }))
                }
                className={cn(
                  'w-full rounded border px-1.5 py-1 text-11 transition-colors',
                  draft.nodes.find((n) => n.id === selNode)?.autoFire
                    ? 'border-teal-400/40 bg-teal-500/10 text-teal-200'
                    : 'border-edge/[0.1] text-neutral-400 hover:bg-edge/[0.06]',
                )}
              >
                {t(
                  draft.nodes.find((n) => n.id === selNode)?.autoFire
                    ? 'orch.autoFireOn'
                    : 'orch.autoFireOff',
                )}
              </button>
            </Tooltip>
          )}
          {/* 挂起等人触发下游（入口也勾）：任何有出边的 session 节点可开。 */}
          {draft.nodes.find((n) => n.id === selNode)?.kind === 'session' && selNodeOut.length > 0 && (
            <Tooltip label={t('orch.onBlockedHint')}>
              <button
                type="button"
                onClick={() =>
                  patch((d) => ({
                    ...d,
                    nodes: d.nodes.map((n) =>
                      n.id === selNode ? { ...n, onBlocked: !n.onBlocked } : n,
                    ),
                  }))
                }
                className={cn(
                  'w-full rounded border px-1.5 py-1 text-11 transition-colors',
                  draft.nodes.find((n) => n.id === selNode)?.onBlocked
                    ? 'border-amber-400/40 bg-amber-500/10 text-amber-200'
                    : 'border-edge/[0.1] text-neutral-400 hover:bg-edge/[0.06]',
                )}
              >
                {t(
                  draft.nodes.find((n) => n.id === selNode)?.onBlocked
                    ? 'orch.onBlockedOn'
                    : 'orch.onBlockedOff',
                )}
              </button>
            </Tooltip>
          )}
          <div className="space-y-1 border-t border-edge/[0.06] pt-1">
            <span className="text-11 text-neutral-500">{t('orch.edgesLabel')}</span>
            {selNodeOut.length === 0 ? (
              <p className="text-11 text-neutral-600">{t('orch.nodeNoEdges')}</p>
            ) : (
              <ul className="space-y-0.5">
                {selNodeOut.map((edge) => (
                  <li key={edge.id}>
                    <button
                      type="button"
                      onClick={() => setSel({ kind: 'edge', id: edge.id })}
                      className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-11 text-neutral-300 hover:bg-edge/[0.08]"
                    >
                      <Link2 className="h-2.5 w-2.5 shrink-0 text-neutral-600" />
                      <span className="min-w-0 flex-1 truncate">{nodeLabel(edge.to)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {selEdge && (
        <div className="space-y-1.5 border-b border-edge/[0.08] pb-2.5">
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {nodeLabel(selEdge.from)}
              {' → '}
              {nodeLabel(selEdge.to)}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setSel(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          <textarea
            value={selEdge.text}
            onChange={(e) => {
              const text = e.target.value;
              patch((d) => ({
                ...d,
                edges: d.edges.map((x) => (x.id === selEdge.id ? { ...x, text } : x)),
              }));
            }}
            rows={5}
            placeholder={t('orch.edgeText')}
            className="w-full resize-y rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
          <p className="text-10 leading-relaxed text-neutral-600">{t('orch.edgeVars')}</p>
          <textarea
            value={selEdge.extract ?? ''}
            onChange={(e) => {
              const extract = e.target.value;
              patch((d) => ({
                ...d,
                edges: d.edges.map((x) =>
                  x.id === selEdge.id ? { ...x, extract: extract || undefined } : x,
                ),
              }));
            }}
            rows={3}
            placeholder={t('orch.edgeExtractHint')}
            className="w-full resize-y rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
          <textarea
            value={selEdge.when ?? ''}
            onChange={(e) => {
              const when = e.target.value;
              patch((d) => ({
                ...d,
                edges: d.edges.map((x) =>
                  x.id === selEdge.id ? { ...x, when: when || undefined } : x,
                ),
              }));
            }}
            rows={2}
            placeholder={t('orch.edgeWhenHint')}
            className="w-full resize-y rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
          <textarea
            value={selEdge.condition ?? ''}
            onChange={(e) => {
              const condition = e.target.value;
              patch((d) => ({
                ...d,
                edges: d.edges.map((x) =>
                  x.id === selEdge.id ? { ...x, condition: condition || undefined } : x,
                ),
              }));
            }}
            rows={4}
            placeholder={t('orch.edgeConditionHint')}
            className="w-full resize-y rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
          {/* 判定引擎信号：谁在判这条边（决策模型配了先问它，判不准回落 fork）。 */}
          {decisionConfigured !== null && (
            <p className="text-10 leading-relaxed text-neutral-600">
              {t('orch.judgeEngine')}:{' '}
              <span className={decisionConfigured ? 'text-teal-400/80' : 'text-neutral-500'}>
                {decisionConfigured ? t('orch.judgeEngineDecision') : t('orch.judgeEngineFork')}
              </span>
            </p>
          )}
          <button
            type="button"
            onClick={() => {
              patch((d) => removeEdge(d, selEdge.id));
              setSel(null);
            }}
            className="inline-flex items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40"
          >
            <Trash2 className="h-3 w-3" />
            {t('orch.removeEdge')}
          </button>
        </div>
      )}
      {selNode && draft && selNodeKind === 'trigger' && (
        <div className="space-y-1.5 border-b border-edge/[0.08] pb-2.5">
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {t('orch.triggerNode')}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setSel(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          <p className="text-10 leading-relaxed text-neutral-600">
            {t('orch.triggerNodeHint')}
          </p>
          <button
            type="button"
            onClick={() => {
              patch((d) => removeNode(d, selNode));
              setSel(null);
            }}
            className="inline-flex items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40"
          >
            <Trash2 className="h-3 w-3" />
            {t('orch.removeNode')}
          </button>
        </div>
      )}
      {selNode && draft && selNodeKind === 'memory' && (
        <div className="space-y-1.5 border-b border-edge/[0.08] pb-2.5">
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {t('orch.memoryNode')}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setSel(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          <p className="text-10 leading-relaxed text-neutral-600">
            {t('orch.memoryNodeHint')}
          </p>
          <button
            type="button"
            onClick={() => {
              patch((d) => removeNode(d, selNode));
              setSel(null);
            }}
            className="inline-flex items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40"
          >
            <Trash2 className="h-3 w-3" />
            {t('orch.removeNode')}
          </button>
        </div>
      )}
      {/* webhook 节点检查器：入口管端点（复制/轮换），出口填 url/secret。 */}
      {selNode && draft && selNodeKind === 'webhook' && (
        <div className="space-y-1.5 pb-2.5">
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {nodeLabel(selNode)}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setSel(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          {graphDirections(draft.nodes, draft.edges).entries.some((n) => n.id === selNode) ? (
            <>
              {(() => {
                const node = draft.nodes.find((n) => n.id === selNode);
                const token = node?.webhookToken ?? null;
                return (
                  <>
                    <code className="block truncate rounded bg-neutral-950 px-1.5 py-1 font-mono text-11 text-neutral-400">
                      {token
                        ? `${window.location.origin}/webhooks/orchestrate/${token}`
                        : t('orch.endpointMissing')}
                    </code>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        disabled={!token}
                        onClick={() => token && copyEndpoint(token)}
                        className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
                      >
                        <Copy className="h-2.5 w-2.5" />
                        {t('orch.copyEndpoint')}
                      </button>
                      {editing?.id != null && (
                        <button
                          type="button"
                          disabled={fb.stateOf('orch:rotate') === 'loading'}
                          onClick={() => rotate(selNode)}
                          className="rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
                        >
                          {t('orch.rotate')}
                        </button>
                      )}
                    </div>
                  </>
                );
              })()}
            </>
          ) : (
            (() => {
              const node = draft.nodes.find((n) => n.id === selNode);
              const channelId = node?.channelId ?? '';
              return (
                <>
                  <label className="flex flex-col gap-1 text-10 text-neutral-500">
                    {t('orch.webhookSource')}
                    <Combobox
                      value={channelId}
                      options={[
                        { value: '', label: t('orch.webhookCustomUrl') },
                        ...(notifyChannels ?? []).map((c) => ({ value: c.id, label: c.name })),
                      ]}
                      onChange={(v) =>
                        patch((d) => ({
                          ...d,
                          nodes: d.nodes.map((n) =>
                            n.id === selNode ? { ...n, channelId: v || undefined } : n,
                          ),
                        }))
                      }
                    />
                  </label>
                  {channelId ? (
                    <p className="text-10 leading-relaxed text-neutral-600">
                      {t('orch.webhookChannelHint')}
                    </p>
                  ) : (
                    <>
                      <Input
                        value={node?.url ?? ''}
                        onChange={(e) => {
                          const url = e.target.value;
                          patch((d) => ({
                            ...d,
                            nodes: d.nodes.map((n) => (n.id === selNode ? { ...n, url } : n)),
                          }));
                        }}
                        placeholder={t('orch.webhookUrlHint')}
                        className="w-full rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-1 font-mono text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
                      />
                      <Input
                        value={node?.secret ?? ''}
                        onChange={(e) => {
                          const secret = e.target.value;
                          patch((d) => ({
                            ...d,
                            nodes: d.nodes.map((n) =>
                              n.id === selNode ? { ...n, secret: secret || undefined } : n,
                            ),
                          }));
                        }}
                        placeholder={t('orch.webhookSecretHint')}
                        className="w-full rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-1 font-mono text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
                      />
                    </>
                  )}
                </>
              );
            })()
          )}
          <button
            type="button"
            onClick={() => {
              patch((d) => removeNode(d, selNode));
              setSel(null);
            }}
            className="inline-flex items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40"
          >
            <Trash2 className="h-3 w-3" />
            {t('orch.removeNode')}
          </button>
        </div>
      )}
    </Panel>
  );
}
