import type { SetupStep } from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import type { ComboboxOption } from '@/components/ui/combobox';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Eye, EyeOff } from 'lucide-react';
import { ModelListEditor } from './ModelListEditor';
import type { ProfileDraft } from './gateway-model';

/** 档案展开态的字段区（地址/Key 掩码/线格式/模型清单——档案编辑与新建草稿共用）。 */
export function ProfileDraftFields({
  draft,
  gateway,
  id,
  showToken,
  onShowToken,
  onPatch,
  candidateOptions,
  onBackfill,
}: {
  draft: ProfileDraft;
  gateway: NonNullable<SetupStep['gateway']>;
  id: string;
  showToken: boolean;
  onShowToken: (v: boolean) => void;
  onPatch: (patch: Partial<ProfileDraft>) => void;
  candidateOptions: ComboboxOption[] | null;
  onBackfill: (() => void) | null;
}) {
  const t = useT();
  return (
    <>
      {/* 地址与 Key 各占一行（label 在上、输入框在下；掩码眼睛钮钉在框内右侧） */}
      <div className="space-y-1.5">
        <label className="block space-y-0.5">
          <span className="text-10 text-neutral-500">{t('cfg.onboard.fieldBaseUrl')}</span>
          <Input
            value={draft.baseUrl}
            onChange={(e) => onPatch({ baseUrl: e.target.value.trim() })}
            placeholder={t('cfg.onboard.fieldBaseUrlPlaceholder')}
            name={`weaveProfileBaseUrl_${id}`}
            autoComplete="off"
            spellCheck={false}
            className="w-full"
          />
        </label>
        <label className="relative block space-y-0.5">
          <span className="text-10 text-neutral-500">{t('cfg.onboard.fieldToken')}</span>
          <Input
            type="text"
            value={draft.authToken}
            onChange={(e) => onPatch({ authToken: e.target.value.trim() })}
            placeholder={t('cfg.onboard.fieldTokenPlaceholder')}
            name={`weaveProfileToken_${id}`}
            autoComplete="one-time-code"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            className={cn('w-full pr-7', !showToken && 'masked-input')}
          />
          <Tooltip label={showToken ? t('cfg.setup.tokenHide') : t('cfg.setup.tokenShow')} className="absolute right-1.5 top-[calc(50%+7px)] -translate-y-1/2">
            <button
              type="button"
              onClick={() => onShowToken(!showToken)}
              className="rounded p-0.5 text-neutral-500 transition-colors hover:text-neutral-200"
            >
              {showToken ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
            </button>
          </Tooltip>
        </label>
        <label className="block space-y-0.5">
          <span className="text-10 text-neutral-500">{t('cfg.setup.modelsUrl')}</span>
          <Input
            value={draft.modelsUrl ?? ''}
            onChange={(e) => onPatch({ modelsUrl: e.target.value.trim() })}
            placeholder={t('cfg.setup.modelsUrlPlaceholder')}
            name={`weaveProfileModelsUrl_${id}`}
            autoComplete="off"
            spellCheck={false}
            className="w-full"
          />
        </label>
      </div>
      {(gateway.wireFormats?.length ?? 0) > 1 && (
        <div className="flex items-center gap-1.5">
          <span className="text-10 text-neutral-600">{t('cfg.setup.wireFormat')}</span>
          {gateway.wireFormats?.map((wf) => (
            <button
              key={wf.id}
              onClick={() => onPatch({ wireFormat: wf.id })}
              className={cn(
                'rounded-md px-2 py-0.5 text-10',
                draft.wireFormat === wf.id
                  ? 'bg-neutral-800 text-neutral-100'
                  : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {wf.label}
            </button>
          ))}
        </div>
      )}
      <ModelListEditor
        gateway={gateway}
        models={draft.models}
        onChange={(next) => onPatch({ models: next })}
        candidateOptions={candidateOptions}
        onBackfill={onBackfill}
      />
    </>
  );
}
