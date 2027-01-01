import type { SetupStep } from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { Combobox } from '@/components/ui/combobox';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { ChevronDown, X } from 'lucide-react';
import { ProfileDraftFields } from './ProfileDraftFields';
import { NEW_PROFILE_ID } from './gateway-model';
import type { useGatewayForm } from './use-gateway-form';

/** 新建虚拟档案条（名字 + 空白草稿，形态同档案展开态；保存后落具名档案）。 */
export function GatewayNewProfile({
  gateway,
  form,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  form: ReturnType<typeof useGatewayForm>;
}) {
  const t = useT();
  const newProfileDraft = form.newProfileDraft!;
  const profileBusy = form.profileBusy;
  const profileTestState = form.profileTestState;
  const profileTestNotes = form.profileTestNotes;
  const profileCandidates = form.profileCandidates;
  return (
    <div className="rounded-lg border border-dashed border-edge/[0.14]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
        <ChevronDown className="size-3 shrink-0 text-neutral-500" />
        <Input
          value={form.newProfileName}
          onChange={(e) => form.setNewProfileName(e.target.value)}
          placeholder={t('cfg.setup.fieldName')}
          name="weaveNewProfileName"
          autoComplete="off"
          spellCheck={false}
          className="h-6 min-w-40 flex-1 py-0.5 text-11"
        />
        {gateway.shared.length > 0 && (
          <Combobox
            value=""
            options={gateway.shared.map((g) => ({ value: g.id, label: g.name, hint: g.baseUrl }))}
            onChange={(id) => {
              const hit = gateway.shared.find((g) => g.id === id);
              if (!hit) return;
              form.setNewProfileDraft((d) =>
                d
                  ? {
                      ...d,
                      baseUrl: hit.baseUrl,
                      authToken: hit.authToken,
                      wireFormat: hit.wireFormat && gateway.wireFormats.some((wf) => wf.id === hit.wireFormat) ? hit.wireFormat : d.wireFormat,
                      modelsUrl: hit.modelsUrl ?? '',
                    }
                  : d,
              );
            }}
            placeholder={t('cfg.setup.reusedPick')}
            searchPlaceholder={t('cfg.setup.reusedPick')}
            className="min-w-40 flex-1 sm:max-w-52"
          />
        )}
        <Tooltip label={t('cfg.setup.profileDismiss')}>
          <button
            type="button"
            onClick={form.dismissNewProfile}
            className="ml-auto shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-neutral-200"
          >
            <X className="size-3" />
          </button>
        </Tooltip>
      </div>
      <div className="space-y-1.5 border-t border-edge/[0.06] px-2 py-2">
        <ProfileDraftFields
          draft={newProfileDraft}
          gateway={gateway}
          id={NEW_PROFILE_ID}
          showToken={form.showProfileToken[NEW_PROFILE_ID] === true}
          onShowToken={(v) => form.setShowProfileToken((prev) => ({ ...prev, [NEW_PROFILE_ID]: v }))}
          onPatch={(patch) => form.setNewProfileDraft((d) => (d ? { ...d, ...patch } : d))}
          candidateOptions={
            profileCandidates[NEW_PROFILE_ID]?.map((c) => ({ value: c.id, ...(c.name ? { label: c.name } : {}) })) ?? null
          }
          onBackfill={
            profileCandidates[NEW_PROFILE_ID] && profileCandidates[NEW_PROFILE_ID]!.length > 0 && !gateway.singleModelField && newProfileDraft.models.length === 0
              ? () =>
                  form.setNewProfileDraft((d) =>
                    d
                      ? {
                          ...d,
                          models: (profileCandidates[NEW_PROFILE_ID] ?? []).map((c, i) => ({
                            id: c.id,
                            ...(c.name && c.name !== c.id ? { name: c.name } : {}),
                            ...(i === 0 ? { tier: 'default' } : {}),
                          })),
                        }
                      : d,
                  )
              : null
          }
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            disabled={profileBusy[NEW_PROFILE_ID] === true || profileTestState[NEW_PROFILE_ID] === 'testing'}
            onClick={() => void form.testNewProfile(false)}
            className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
          >
            {t('cfg.setup.testModel')}
          </button>
          <button
            disabled={profileBusy[NEW_PROFILE_ID] === true || profileTestState[NEW_PROFILE_ID] === 'testing'}
            onClick={() => void form.testNewProfile(true)}
            className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
          >
            {t('cfg.setup.fetchModels')}
          </button>
          <button
            disabled={profileBusy[NEW_PROFILE_ID] === true || !form.newProfileName.trim() || !newProfileDraft.baseUrl || !newProfileDraft.authToken}
            onClick={() => void form.saveNewProfile()}
            className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
          >
            {t('cfg.setup.profileSave')}
          </button>
          <button
            disabled={profileBusy[NEW_PROFILE_ID] === true || !form.newProfileName.trim() || !newProfileDraft.baseUrl || !newProfileDraft.authToken}
            onClick={form.saveAndActivateNewProfile}
            className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {t('cfg.setup.saveActivate')}
          </button>
          {profileTestNotes[NEW_PROFILE_ID] && (
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-10',
                profileTestState[NEW_PROFILE_ID] === 'ok' ? 'text-emerald-400' : profileTestState[NEW_PROFILE_ID] === 'fail' ? 'text-red-400' : 'text-neutral-500',
              )}
            >
              {profileTestNotes[NEW_PROFILE_ID]}
            </span>
          )}
          {/* 当前在用自定义网关 → 可切回官方默认 */}
          {gateway.state === 'ok' && (
            <button
              disabled={form.saving}
              onClick={() => void form.reset()}
              className="ml-auto rounded-md border border-edge/[0.12] px-2.5 py-1 text-xs font-medium text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40"
            >
              {t('cfg.setup.resetOfficial')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
