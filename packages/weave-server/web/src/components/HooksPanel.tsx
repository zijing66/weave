import { useCallback, useState } from 'react';
import { api, type HookRule } from '@/lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SkeletonRows } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { FieldHint } from '@/components/ui/field-hint';
import { HooksPluginsSection } from '@/components/HooksPluginsSection';
import { useT } from '@/i18n/I18nProvider';
import { FileCode, Plus, X } from 'lucide-react';
import { CaptureSection } from './hooks/CaptureSection';
import { HooksFlowGraph } from './hooks/HooksFlowGraph';
import { RuleRow } from './hooks/RuleRow';
import { RuleFormDialog, type RuleFormTarget } from './hooks/RuleFormDialog';
import { useHooksRules, type FlowMode } from './hooks/use-hooks-rules';
import { errMsg, notifyRulesChanged } from './hooks/hooks-model';

/**
 * Weave 分类卡 = 纯配置状态视图：插件区 + 规则表单/列表 + 静态拓扑画布
 * （事件源 → 规则 → 处理器）。运行时内容（指令投送、会话、生命周期视图、
 * 执行确认与 SSE 高亮）归任务视图。
 * 双形态：全局 = 插件管理（安装/卸载 + 默认启用开关）；项目 = 项目启用列表（effective）。
 */
export function HooksPanel({
  projectId,
  mode,
}: {
  /** Anchor project id（项目模式下用于规则过滤与表单默认值）。 */
  projectId: number;
  mode: FlowMode;
}) {
  const t = useT();
  const { rules, injectable, projects, projectById, isActiveRule, rulesError } = useHooksRules(
    projectId,
    mode,
  );
  const [error, setError] = useState<string | null>(null);
  const [formTarget, setFormTarget] = useState<RuleFormTarget | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const openCreate = (): void => {
    setFormTarget({ editingId: null, rule: null });
  };
  const openEdit = (rule: HookRule): void => {
    setFormTarget({ editingId: rule.id, rule });
  };
  const closeForm = (): void => {
    setFormTarget(null);
  };

  // ---- 规则操作 ----
  const deleteRule = useCallback(
    async (id: string) => {
      // 两段式确认：第一次点击进入确认态，再次点击才删除。
      if (confirmDeleteId !== id) {
        setConfirmDeleteId(id);
        return;
      }
      try {
        await api.deleteHookRule(id);
        setConfirmDeleteId(null);
        if (formTarget?.editingId === id) setFormTarget(null);
        notifyRulesChanged(); // 监听器统一重拉（画布随规则集合更新）
      } catch (e) {
        setError(errMsg(e));
      }
    },
    [confirmDeleteId, formTarget],
  );

  const renderRule = (rule: HookRule) => (
    <RuleRow
      key={rule.id}
      rule={rule}
      projectById={projectById}
      confirming={confirmDeleteId === rule.id}
      onEdit={openEdit}
      onDelete={(id) => void deleteRule(id)}
    />
  );

  // 规则按归属分桶：plugin_id 有值 = 该插件包的规则（随包成块展示与编辑），
  // 无值 = 「本地规则」（新建的规则都落这里）。
  const localRules = (rules ?? []).filter((r) => !r.pluginId);
  const pluginRules = new Map<string, HookRule[]>();
  for (const r of rules ?? []) {
    if (!r.pluginId) continue;
    const list = pluginRules.get(r.pluginId) ?? [];
    list.push(r);
    pluginRules.set(r.pluginId, list);
  }

  const displayError = error ?? rulesError;

  return (
    <div className="space-y-3">
      {displayError && (
        <p className="rounded-lg border border-red-500/30 bg-red-950/30 px-3 py-2 text-xs text-red-300">
          {displayError}
        </p>
      )}

      {/* user 档采集：全局配置区独占（项目模式不渲染——采集是跨项目地基） */}
      {mode === 'global' && <CaptureSection />}

      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold tracking-tight">{t('hooks.title')}</h3>
        <span className="text-11 text-neutral-500">
          {rules === null ? t('hooks.loading') : t('catbar.items', { n: rules.length })}
        </span>
        {/* 项目级不能新增规则：隐藏新建入口（启用走编辑表单的 enabled 开关） */}
        {mode === 'global' && (
          <button
            type="button"
            onClick={() => (formTarget && formTarget.editingId === null ? closeForm() : openCreate())}
            className="ml-auto inline-flex items-center gap-1 rounded-lg bg-blue-600/80 px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500"
          >
            {formTarget && formTarget.editingId === null ? (
              <>
                <X className="h-3.5 w-3.5" />
                {t('hooks.cancel')}
              </>
            ) : (
              <>
                <Plus className="h-3.5 w-3.5" />
                {t('hooks.newRule')}
              </>
            )}
          </button>
        )}
      </div>

      {/* 插件与规则合并成一块（批 6）：SPI 规则本就隶属某个插件包，原先「插件卡 +
          规则卡」是同一份数据读两遍。块内同时承载「包的开停」与「包的规则 + 编辑」；
          无归属插件的裸规则（新建的规则都落这里）归「本地规则」一块。
          插件扫描 = 内置仓/全局/项目三根（热重载自动刷新） */}
      <Card>
        <CardHeader className="flex-row items-center gap-2 space-y-0">
          <CardTitle className="text-sm">{t('hooks.pluginsAndRules')}</CardTitle>
          <FieldHint>
            {mode === 'project' ? t('hooks.plugins.projectHint') : t('hooks.plugins.hint')}
          </FieldHint>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* 本地规则：无插件归属的裸规则 */}
          <div className="rounded-md border border-edge/[0.06] bg-edge/[0.015]">
            <div className="flex items-center gap-2 px-3 py-2">
              <FileCode className="h-3.5 w-3.5 shrink-0 text-blue-400" />
              <span className="text-xs font-medium text-neutral-200">{t('hooks.localRules')}</span>
              <Badge variant="skill">{localRules.length}</Badge>
            </div>
            <div className="space-y-2 px-3 pb-3">
              {rules === null ? (
                <SkeletonRows rows={6} className="p-0" />
              ) : localRules.length === 0 ? (
                <p className="py-2 text-center text-xs text-neutral-500">{t('hooks.rulesEmpty')}</p>
              ) : (
                localRules.map(renderRule)
              )}
            </div>
          </div>
          <HooksPluginsSection
            projectId={mode === 'project' ? projectId : undefined}
            renderRules={(p) =>
              (pluginRules.get(p.id) ?? []).length === 0 ? null : (
                <div className="space-y-2">{(pluginRules.get(p.id) ?? []).map(renderRule)}</div>
              )
            }
          />
        </CardContent>
      </Card>

      {/* 链路图：事件源 → 规则 → 处理器 */}
      <HooksFlowGraph rules={rules} isActiveRule={isActiveRule} projectById={projectById} />

      {/* 规则表单（新建 / 行内编辑共用）— modal；蒙版不绑 onClick：点击不关闭，防编辑丢失 */}
      {formTarget && (
        <RuleFormDialog
          key={formTarget.editingId ?? 'new'}
          target={formTarget}
          mode={mode}
          projectId={projectId}
          projects={projects}
          injectable={injectable}
          onClose={closeForm}
          onSaved={() => {
            closeForm();
            setError(null);
            notifyRulesChanged(); // 监听器统一重拉（启用/停用后画布随之更新）
          }}
        />
      )}
    </div>
  );
}
