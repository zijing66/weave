import type { GatewayEntryRow, SetupStep } from '@/lib/api';
import type { ComboboxOption } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { gatewayDraftDirty } from '@/lib/config-form';
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import { ProfileDraftFields } from './ProfileDraftFields';
import type { useGatewayForm } from './use-gateway-form';

/** 一个网关档案折叠条（头行 + 展开态专属编辑器）。 */
export function GatewayProfileRow({
  gateway,
  g,
  form,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  g: GatewayEntryRow;
  form: ReturnType<typeof useGatewayForm>;
}) {
  const t = useT();
  const { editable, expandedProfiles, profileDrafts, profileCandidates, profileBusy, profileTestState, profileTestNotes } = form;
  const expanded = expandedProfiles.has(g.id);
  const draft = profileDrafts[g.id];
  const draftModels = draft?.models ?? [];
  const draftCandidates: ComboboxOption[] | null =
    profileCandidates[g.id]?.map((c) => ({ value: c.id, ...(c.name ? { label: c.name } : {}) })) ?? null;
  const profileSaving = profileBusy[g.id] === true;
  const profileDirty = draft ? gatewayDraftDirty(draft, g, gateway.defaultWireFormat) : false;
  const profileTest = profileTestState[g.id] ?? 'idle';
  const profileTestNote = profileTestNotes[g.id] ?? null;
  // 项目视图里 g.active 是全局激活态；项目没覆盖时开关不能亮（否则读成项目已激活）
  const rowActive = form.projectView ? gateway.state === 'ok' && !form.driftedFromLive(g) : g.active;
  return (
    <div className={cn('rounded-lg border', rowActive ? 'border-emerald-500/30' : 'border-edge/[0.06]')}>
      {/* 收起头：chevron + 概览 + 单选 switch + 删除 */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
        {editable ? (
        <button
          type="button"
          onClick={() => form.toggleProfile(g)}
          className="shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:text-neutral-200"
          aria-label={t('cfg.setup.profileEdit')}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </button>
        ) : (
          <span className="w-4 shrink-0" aria-hidden />
        )}
        <span className="max-w-40 truncate text-11 font-medium text-neutral-200">{g.name}</span>
        <span className="min-w-0 max-w-48 truncate text-10 text-neutral-500">{g.baseUrl}</span>
        {g.model && (
          <span className="max-w-40 truncate rounded bg-neutral-800 px-1.5 py-0.5 font-mono text-10 text-neutral-400">
            {g.model}
          </span>
        )}
        {/* 激活档案与活文件有差异（外部改过配置文件）→ 提示徽标，展开可对照重激活 */}
        {rowActive && form.driftedFromLive(g) && (
          <Tooltip label={t('cfg.setup.profileDrift')}>
            <button
              type="button"
              onClick={() => void form.activate(g.id)}
              className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:bg-amber-500/25"
            >
              {t('cfg.setup.profileDriftBadge')}
            </button>
          </Tooltip>
        )}
        {(g.models?.length ?? 0) > 1 && (
          <Tooltip label={(g.models ?? []).map((m) => m.id).join('、')}>
            <span className="max-w-32 truncate rounded bg-neutral-800/60 px-1.5 py-0.5 text-10 text-neutral-500">
              +{g.models!.length - 1}
            </span>
          </Tooltip>
        )}
        {/* 单选 switch：开 = 激活该档案（互斥；关闭 = 无解激活语义，项目视图禁点） */}
        <Switch
          checked={rowActive}
          disabled={form.saving || (form.projectView && !g.active)}
          title={form.projectView ? t('cfg.setup.activateInProject') : t('cfg.setup.activate')}
          onChange={(on) => {
            if (on) void form.activate(g.id);
          }}
        />
        {editable && (
          <Tooltip label={t('cfg.setup.removeGateway')}>
            <button
              disabled={form.saving}
              onClick={() => form.setRemoveTarget(g)}
              className="shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-red-400 disabled:opacity-40"
            >
              <Trash2 className="size-3" />
            </button>
          </Tooltip>
        )}
      </div>
        {/* 展开态：该档案专属编辑器（草稿预填自档案；未改动收起不落盘） */}
        {expanded && draft && (
          <div className="space-y-1.5 border-t border-edge/[0.06] px-2 py-2">
            {/* 档案名（可改；rename 保留 id/激活态/清单，重名 409 行上提示） */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="w-full shrink-0 text-10 text-neutral-500 sm:w-auto">{t('cfg.setup.fieldName')}</span>
              <Input
                defaultValue={g.name}
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (!v || v === g.name) return;
                  void form.renameProfile(g.id, v, e.target);
                }}
                name={`weaveProfileName_${g.id}`}
                autoComplete="off"
                spellCheck={false}
                className="h-6 min-w-40 flex-1 py-0.5 text-11"
              />
            </div>
            <ProfileDraftFields
              draft={draft}
              gateway={gateway}
              id={g.id}
              showToken={form.showProfileToken[g.id] === true}
              onShowToken={(v) => form.setShowProfileToken((prev) => ({ ...prev, [g.id]: v }))}
              onPatch={(patch) => form.patchProfileDraft(g.id, patch)}
              candidateOptions={draftCandidates}
              onBackfill={
                profileCandidates[g.id] && profileCandidates[g.id]!.length > 0 && !gateway.singleModelField && draftModels.length === 0
                  ? () =>
                      form.patchProfileDraft(g.id, {
                        models: (profileCandidates[g.id] ?? []).map((c, i) => ({
                          id: c.id,
                          ...(c.name && c.name !== c.id ? { name: c.name } : {}),
                          ...(i === 0 ? { tier: 'default' } : {}),
                        })),
                      })
                  : null
              }
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                disabled={profileSaving || profileTest === 'testing'}
                onClick={() => void form.testProfile(g, false)}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.testModel')}
              </button>
              <button
                disabled={profileSaving || profileTest === 'testing'}
                onClick={() => void form.testProfile(g, true)}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.fetchModels')}
              </button>
              <button
                disabled={profileSaving || !profileDirty || !draft.baseUrl || !draft.authToken}
                onClick={() => void form.saveProfile(g)}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.profileSave')}
              </button>
              <button
                disabled={profileSaving || !profileDirty || !draft.baseUrl || !draft.authToken}
                onClick={() => form.saveAndActivateProfile(g)}
                className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {t('cfg.setup.saveActivate')}
              </button>
              {profileDirty && (
                <button
                  disabled={profileSaving}
                  onClick={() => form.resetProfileDraft(g)}
                  className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                >
                  {t('cfg.setup.profileReset')}
                </button>
              )}
              {profileTestNote && (
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-10',
                    profileTest === 'ok' ? 'text-emerald-400' : profileTest === 'fail' ? 'text-red-400' : 'text-neutral-500',
                  )}
                >
                  {profileTestNote}
                </span>
              )}
            </div>
          </div>
        )}
      </div>
  );
}
