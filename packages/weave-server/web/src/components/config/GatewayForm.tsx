import type { SetupStep } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DiffDialog } from './DiffDialog';
import { FILE_LABEL } from './config-labels';
import { GatewayProfileRow } from './GatewayProfileRow';
import { GatewayNewProfile } from './GatewayNewProfile';
import { useGatewayForm } from './use-gateway-form';

/** 网关表单：档案行（一键激活/删除）+ 表单（名字/地址/Key/线格式/模型清单）+ 恢复官方
 * 默认；项目视图（支持项目级的 harness）= 全局只读 + 此项目覆盖两段式，激活只经档案行。
 * 模型清单三形态按面下发词表分流（槽位制/逐项制/单值制，web 零 harness 名）；
 * 保存并激活与档案行激活走两段式（preview → DiffDialog 确认 → 才落盘）。 */
export function GatewayForm({
  gateway,
  harness,
  projectId,
  onDone,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  harness: Harness;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const form = useGatewayForm({ gateway, harness, projectId, onDone });
  const {
    projectView,
    globalOnlyView,
    saving,
    removeTarget,
    setRemoveTarget,
    editable,
    newProfileDraft,
    preview,
    setPreview,
    pendingAction,
    setPendingAction,
    cur,
  } = form;

  return (
    <div className="space-y-2">
      <span className="block text-10 font-semibold uppercase tracking-wide text-neutral-500">
        {t('cfg.setup.gatewaySection')}
      </span>

      {/* 项目视图（支持项目级）：全局只读态 + 此项目覆盖态两段式 */}
      {projectView && gateway.user && (
        <div className="space-y-1 rounded-lg border border-edge/[0.06] bg-neutral-900/40 p-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.gatewayUserSection')}</span>
            {gateway.user.state === 'ok' ? (
              <span className="min-w-0 break-all text-11 text-neutral-300">{gateway.user.current?.baseUrl}</span>
            ) : (
              <span className="text-11 text-neutral-600">{t('cfg.setup.statePending')}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.gatewayProjectSection')}</span>
            {gateway.state === 'ok' ? (
              <>
                <span className="min-w-0 break-all text-11 font-medium text-emerald-400">{cur?.baseUrl}</span>
                <button
                  disabled={saving}
                  onClick={() => void form.reset()}
                  className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                >
                  {t('cfg.setup.clearOverride')}
                </button>
              </>
            ) : (
              <>
                <span className="text-11 text-neutral-500">{t('cfg.setup.projectFollowGlobal')}</span>
                {gateway.user.current != null && (
                  <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-400">
                    {t('cfg.setup.inheritGlobalTag')}
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* 项目视图但不支持项目级（codex/agy）：网关为全局配置——整体只读，操作去全局视图 */}
      {globalOnlyView && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5">
          <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.globalConfigTag')}</span>
          {gateway.state === 'ok' && cur?.baseUrl ? (
            <span className="min-w-0 break-all text-11 text-neutral-300">{cur.baseUrl}</span>
          ) : (
            <span className="text-11 text-neutral-500">{t('cfg.setup.gatewayPending')}</span>
          )}
          <span className="text-10 text-neutral-600">{t('cfg.setup.globalOnlyHint')}</span>
        </div>
      )}

      {/* 档案折叠条 = 唯一视图（radio 单选）：switch 开 = 该档案激活（互斥，走两段式
          确认），chevron 展开 = 该档案专属编辑器（地址/Key/线格式/模型清单，单独测
          连通与保存——save 按名字 upsert，只存不解激活）。新建 = 尾部虚拟展开条。
          项目视图（支持覆盖）：switch 可点 = 项目级激活，chevron/删除/新建不出现。
          全局配置面（codex/agy 项目视图）：档案区整体只读不出现。 */}
      {!globalOnlyView && (
      <>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-10 text-neutral-600">{t('cfg.onboard.gatewayFootnote')}</span>
        {editable && (
          <button
            disabled={newProfileDraft != null}
            onClick={form.openNewProfile}
            className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-11 text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
          >
            {t('cfg.setup.profileNew')}
          </button>
        )}
      </div>
      <div className="space-y-1">
        {gateway.gateways.map((g) => (
          <GatewayProfileRow key={g.id} gateway={gateway} g={g} form={form} />
        ))}
      </div>

      {/* 新建虚拟档案条（名字 + 空白草稿，形态同档案展开态；保存后落具名档案） */}
      {editable && newProfileDraft && <GatewayNewProfile gateway={gateway} form={form} />}
      </>
      )}

      <ConfirmDialog
        open={removeTarget != null}
        title={t('cfg.setup.removeGateway')}
        message={t('cfg.setup.removeConfirm', { name: removeTarget?.name ?? '' })}
        confirmLabel={t('cfg.setup.removeGateway')}
        onConfirm={() => {
          if (removeTarget) void form.remove(removeTarget.id);
        }}
        onClose={() => setRemoveTarget(null)}
      />

      {/* 写前预览（两段式的确认拍：确认才落盘） */}
      <DiffDialog
        open={preview != null}
        title={t('cfg.setup.previewTitle')}
        beforeLabel={t('cfg.setup.previewBefore')}
        afterLabel={t('cfg.setup.previewAfter')}
        before=""
        after=""
        split
        sections={preview?.map((s) => ({ label: t(FILE_LABEL[s.file]), before: s.before, after: s.after }))}
        footer={
          <>
            <button
              onClick={() => {
                setPreview(null);
                setPendingAction(null);
              }}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700"
            >
              {t('cfg.setup.previewCancel')}
            </button>
            <button
              onClick={() => {
                setPreview(null);
                void pendingAction?.();
              }}
              className="rounded-md bg-mac-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
            >
              {t('cfg.setup.previewConfirm')}
            </button>
          </>
        }
        onClose={() => {
          setPreview(null);
          setPendingAction(null);
        }}
      />
    </div>
  );
}
