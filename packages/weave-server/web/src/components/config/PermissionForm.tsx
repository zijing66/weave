import { useState } from 'react';
import { api, type SetupStep } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Combobox } from '@/components/ui/combobox';
import { DiffDialog } from './DiffDialog';

/** 步 · 默认权限（可选）：下拉切档（默认 = 当前值 ?? 推荐档，推荐档标徽），
 * 切换即走两拍确认（写前 diff 弹层，取消不落盘）；清除回宿主默认；可选步不挡
 * next。档位词表随步下发（web 零键形）。项目视图：面支持项目级覆盖 = 独立设档
 *（落项目档），否则只读展示全局态（操作去全局视图）。 */
export function PermissionForm({
  step,
  harness,
  projectId,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const perms = step.permissions!;
  const projectView = projectId != null && perms.projectFile != null;
  const globalOnly = projectId != null && perms.projectFile == null;
  // 已配置 = 跟随现值；未配置 = 空选项（''，预选推荐档但未落盘——预选值直接
  // 点选会被同值短路，永远写不进去，2026-12-08 实测）。setMode 只在确认落定后调——
  // 确认弹层取消时受控下拉自动回显旧值。
  const [mode, setMode] = useState<string>(perms.current ?? '');
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<{ before: string; after: string } | null>(null);
  const [pendingRun, setPendingRun] = useState<(() => Promise<void>) | null>(null);
  const [clearConfirm, setClearConfirm] = useState(false);

  /** 两拍公共路径：先探 before/after，无变化直接执行，有变化弹 diff。 */
  const previewThen = async (run: () => Promise<void>, body: Record<string, unknown>): Promise<void> => {
    setSaving(true);
    try {
      const r = await api.postConfigPermissions({ harness, projectId: projectView ? projectId : null, ...body });
      if (!r.requiresConfirm) {
        await run();
        return;
      }
      setPendingRun(() => run);
      setPreview({ before: r.before ?? '', after: r.after ?? '' });
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  /** 下拉切档即触发：两拍确认后才改受控值（取消 = 下拉回显旧档）。空选项 = 仅
   * 展示推荐档，选定即写（未配置态也一条路落盘）。 */
  const switchTo = (modeId: string): void => {
    if (modeId !== '' && modeId === mode) return;
    if (modeId === '') return;
    void previewThen(
      async () => {
        setSaving(true);
        try {
          await api.postConfigPermissions({ harness, projectId, mode: modeId, confirm: true });
          show('success', t('cfg.setup.permissionsApplied'));
          setMode(modeId);
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      { mode: modeId },
    );
  };

  const clear = (): void => {
    void previewThen(
      async () => {
        setSaving(true);
        try {
          await api.postConfigPermissions({ harness, projectId, action: 'reset', confirm: true });
          show('success', t('cfg.setup.permissionsCleared'));
          setMode('');
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      { action: 'reset' },
    );
  };

  return (
    <div className="space-y-2">
      <p className="text-10 leading-relaxed text-neutral-600">
        {projectView ? t('cfg.setup.permissionsHintProject') : t('cfg.setup.permissionsHint')}
      </p>
      {projectView && perms.inherited && (
        <p className="text-10 text-neutral-500">
          {perms.globalCurrent != null
            ? t('cfg.setup.permissionsInherited', {
                mode:
                  perms.modes.find((m) => m.id === perms.globalCurrent)?.label ?? perms.globalCurrent,
              })
            : t('cfg.setup.permissionsInheritedUnset')}
        </p>
      )}
      {/* 全局配置面（项目视图且不支持项目级）：只读展示全局态，操作去全局视图 */}
      {globalOnly && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5">
          <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.globalConfigTag')}</span>
          {perms.current != null ? (
            <span className="text-11 text-neutral-300">{perms.modes.find((m) => m.id === perms.current)?.label ?? perms.current}</span>
          ) : (
            <span className="text-11 text-neutral-500">{t('cfg.setup.permissionsUnset')}</span>
          )}
          <span className="text-10 text-neutral-600">{t('cfg.setup.globalOnlyHint')}</span>
        </div>
      )}
      {/* 恒下拉（未配置 = 空选项显示推荐档占位；选定即两拍确认落盘；全局配置面只读不出现） */}
      {!globalOnly && (
      <div className="flex flex-wrap items-center gap-2">
        <Combobox
          value={mode}
          options={[
            ...(perms.current == null
              ? [{ value: '', label: t('cfg.setup.permissionsUnset'), hint: t('cfg.setup.permissionsUnsetHint') }]
              : []),
            ...perms.modes.map((m) => ({
              value: m.id,
              label: m.id === perms.recommended ? `${m.label} (${t('cfg.setup.permissionsRecommended')})` : m.label,
              hint: m.description,
            })),
          ]}
          onChange={switchTo}
          searchPlaceholder={t('cfg.setup.permissionsPick')}
          className="max-w-md min-w-56"
        />
        {perms.current != null && (
          <span className="text-10 text-neutral-500">{t('cfg.setup.permissionsCurrent')}</span>
        )}
      </div>
      )}
      {perms.current != null && !globalOnly && (
        <button
          disabled={saving}
          onClick={() => setClearConfirm(true)}
          className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-300 transition-colors hover:bg-neutral-700 disabled:opacity-40"
        >
          {t('cfg.setup.permissionsClear')}
        </button>
      )}

      <ConfirmDialog
        open={clearConfirm}
        title={t('cfg.setup.permissionsClear')}
        message={t('cfg.setup.permissionsClearConfirm')}
        confirmLabel={t('cfg.setup.permissionsClear')}
        onConfirm={() => {
          setClearConfirm(false);
          clear();
        }}
        onClose={() => setClearConfirm(false)}
      />
      <DiffDialog
        open={preview != null}
        title={t('cfg.setup.previewTitle')}
        beforeLabel={t('cfg.setup.previewBefore')}
        afterLabel={t('cfg.setup.previewAfter')}
        before={preview?.before ?? ''}
        after={preview?.after ?? ''}
        split
        footer={
          <>
            <button
              onClick={() => {
                setPreview(null);
                setPendingRun(null);
              }}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700"
            >
              {t('cfg.setup.previewCancel')}
            </button>
            <button
              onClick={() => {
                setPreview(null);
                void pendingRun?.();
              }}
              className="rounded-md bg-mac-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
            >
              {t('cfg.setup.previewConfirm')}
            </button>
          </>
        }
        onClose={() => {
          setPreview(null);
          setPendingRun(null);
        }}
      />
    </div>
  );
}
