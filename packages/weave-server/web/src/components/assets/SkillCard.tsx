import { useState } from 'react';
import type { AssetAgent, AssetScope, SkillUpdate } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Trash2, FileCode } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import type { OpenDetailFn, SkillRow } from './skill-grid-model';

export function SkillCard({
  row,
  update,
  canUninstall,
  readOnly,
  onUninstallSkill,
  onOpenDetail,
}: {
  row: SkillRow;
  update: SkillUpdate | undefined;
  canUninstall: boolean;
  /** Read-only context (project view showing global skills): show a 全局 tag,
   * never an uninstall button. */
  readOnly?: boolean;
  onUninstallSkill: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onOpenDetail: OpenDetailFn;
}) {
  const t = useT();
  // 卸载按钮本体自持三态反馈（同 FileAssetTree 行节点）：loading 转圈 + 防重入，
  // 成功/失败一律 toast——handler（App）失败必抛，文案在按钮这里给。
  const { show } = useToast();
  const fb = useActionFeedback();
  const uninstallKey = `skill-uninstall:${row.scope}:${row.harness ?? ''}:${row.name}`;
  const uninstallState = fb.stateOf(uninstallKey);
  // 全局卸载删的是用户技能位上的真文件（副本会递归删），破坏性 → 先确认；
  // 项目卸载维持现状直删。
  const [confirming, setConfirming] = useState(false);
  const runUninstall = () =>
    void fb.run(
      uninstallKey,
      async () => {
        await onUninstallSkill(row.name, row.scope, row.harness!);
        show('success', t('skillGrid.uninstalled', { name: row.name }));
      },
      { fail: (e) => t('errors.uninstallFailed', { error: errorText(e) }) },
    );
  // 装面形态只在全局位置有意义，且只在 weave 自己铺的个人技能根（`<h>-personal`）——
  // 项目技能按设计一律是副本，插件缓存是 CC 的，都不该标「副本」让人以为可改。
  const personal = row.source?.endsWith('-personal') ?? false;
  const showForm = row.scope === 'user' && personal && row.form !== undefined;
  return (
    <Card>
      <CardHeader className="items-center gap-2">
        <Tooltip label={t('skillGrid.openDetail', { name: row.name })} className="flex-1 min-w-0">
          <button
            onClick={() =>
              onOpenDetail(row.name, row.scope, row.source, row.pluginKey, row.harness)
            }
            className="flex w-full items-center gap-2 text-left min-w-0 max-lg:flex-wrap"
          >
          <FileCode className="h-3.5 w-3.5 shrink-0 text-blue-400" />
          <CardTitle className="truncate">{row.name}</CardTitle>
          <AgentBadge agent={row.harness} className="ml-1" />
          {readOnly ? (
            <Badge variant="settings" className="ml-1">
              {t('skillGrid.globalTag')}
            </Badge>
          ) : (
            row.scope === 'project' && (
              <Badge variant="settings" className="ml-1">
                {t('library.scopeProject')}
              </Badge>
            )
          )}
          {row.files.length > 0 && (
            <Badge variant="skill" className="ml-1">
              {row.files.length}
            </Badge>
          )}
          {update?.outdated && (
            <Badge variant="warning" className="ml-1">
              {t('skillGrid.update')}
            </Badge>
          )}
          {update?.custom && (
            <Badge variant="other" className="ml-1">
              {t('skillGrid.custom')}
            </Badge>
          )}
          {showForm && (
            <Tooltip label={t('repo.formTip')}>
              <span
                className={cn(
                  'ml-1 shrink-0 rounded px-1 py-0.5 text-10',
                  row.form === 'link'
                    ? 'bg-neutral-800 text-neutral-400'
                    : 'bg-amber-900/30 text-amber-300',
                )}
              >
                {row.form === 'link' ? t('repo.formLink') : t('repo.formCopy')}
              </span>
            </Tooltip>
          )}
          </button>
        </Tooltip>
        {canUninstall && !readOnly && (
          <Tooltip label={t('skillGrid.uninstall', { name: row.name })}>
            <button
              type="button"
              disabled={uninstallState === 'loading'}
              onClick={() => (row.scope === 'user' ? setConfirming(true) : runUninstall())}
              className="text-neutral-500 hover:text-red-400 shrink-0 disabled:cursor-not-allowed [&_svg]:pointer-events-none"
            >
              <FeedbackIcon
                state={uninstallState}
                className="h-3.5 w-3.5"
                icon={<Trash2 className="h-3.5 w-3.5" />}
              />
            </button>
          </Tooltip>
        )}
      </CardHeader>
      {row.description && (
        <Tooltip label={row.description} side="top" className="w-full min-w-0">
          <p className="block w-full truncate px-4 pb-2 text-11 text-neutral-500 -mt-1">
            {row.description}
          </p>
        </Tooltip>
      )}
      {row.scope === 'user' && (
        <ConfirmDialog
          open={confirming}
          title={t('skillGrid.uninstallGlobalTitle')}
          message={t('skillGrid.uninstallGlobalConfirm', { name: row.name })}
          confirmLabel={t('common.confirm')}
          onConfirm={runUninstall}
          onClose={() => setConfirming(false)}
        />
      )}
    </Card>
  );
}
