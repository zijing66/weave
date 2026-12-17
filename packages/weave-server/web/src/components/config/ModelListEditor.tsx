import type { GatewayModelRow, SetupStep } from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { joinModelValue, splitModelValue, modelNameAfterChange } from '@/lib/config-form';
import { Trash2 } from 'lucide-react';

/**
 * 模型展示名输入（默认与模型名相同——留空即同 id）：窄格贴在模型选择器后；
 * 值等于裸名时视为「未自定义」，落 undefined（server/harness 缺省 = 同 id）。
 */
function ModelNameInput({
  row,
  bareId,
  onChange,
}: {
  row: GatewayModelRow | undefined;
  bareId: string;
  onChange: (name: string | undefined) => void;
}) {
  const t = useT();
  const custom = row?.name && row.name !== bareId ? row.name : '';
  return (
    <Tooltip label={t('cfg.setup.modelNameHint')}>
      <Input
        value={custom}
        onChange={(e) => {
          const v = e.target.value.trim();
          onChange(v && v !== bareId ? v : undefined);
        }}
        placeholder={bareId || t('cfg.setup.modelNamePlaceholder')}
        name={`weaveSetupModelName_${bareId}`}
        autoComplete="off"
        spellCheck={false}
        className="w-24 shrink-0 sm:w-36"
      />
    </Tooltip>
  );
}

/**
 * 模型清单编辑器（三形态随面下发词表分流，web 零 harness 名）：单值制 = 一格输入；
 * 槽位制 = 每槽一行；逐项制 = 键值行（radio 默认位 + 删除）。测过连通（有候选）=
 * Combobox 下拉（候选外值 creatable 落 = 手输两用）；没测过 = 纯手输 Input。
 * 新建表单与档案折叠条展开态共用。候选选入时 display_name（label）随行落 name
 * ——档案没存过 name 的话激活投影就出不了 _MODEL_NAME 行。
 */
function candidateNameOf(options: ComboboxOption[] | null, value: string): string | undefined {
  const label = options?.find((o) => o.value === value)?.label;
  return label && label !== value ? label : undefined;
}
export function ModelListEditor({
  gateway,
  models,
  onChange,
  candidateOptions,
  onBackfill,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  models: GatewayModelRow[];
  onChange: (next: GatewayModelRow[]) => void;
  candidateOptions: ComboboxOption[] | null;
  /** 测过连通后的一键回填（null = 无回填钮，如槽位制）。 */
  onBackfill?: (() => void) | null;
}) {
  const t = useT();
  const touch = (next: GatewayModelRow[]): void => onChange(next);

  if (gateway.singleModelField) {
    const row = models[0];
    const { model: bareId, oneM } = row ? splitModelValue(row.id) : { model: '', oneM: false };
    const setOneM = (on: boolean): void => touch(models.map((m) => ({ ...m, id: joinModelValue(splitModelValue(m.id).model, on) })));
    return (
      <div className="flex items-center gap-1.5">
        {candidateOptions ? (
          <Combobox
            value={bareId}
            options={candidateOptions}
            creatable
            onChange={(v) => touch(v ? [{ id: joinModelValue(v, oneM) }] : [])}
            placeholder={t('cfg.setup.fieldBindModel')}
            searchPlaceholder={t('cfg.setup.modelsPick')}
            className="max-w-md flex-1"
          />
        ) : (
          <Input
            value={bareId}
            onChange={(e) => {
              const v = e.target.value.trim();
              touch(v ? [{ id: joinModelValue(v, oneM) }] : []);
            }}
            placeholder={t('cfg.setup.fieldBindModel')}
            name="weaveSetupGatewayModel"
            autoComplete="off"
            spellCheck={false}
            className="max-w-md flex-1"
          />
        )}
        <OneMToggle disabled={!row} checked={oneM} onChecked={setOneM} />
      </div>
    );
  }

  if (gateway.modelSlots) {
    return (
      <div className="space-y-1">
        {gateway.modelSlots.map((slot) => {
          const hit = models.find((m) => m.tier === slot.id);
          const { model: bareId, oneM } = hit ? splitModelValue(hit.id) : { model: '', oneM: false };
          const put = (nextBare: string, nextOneM: boolean, candName?: string): void => {
            const without = models.filter((m) => m.tier !== slot.id);
            const id = joinModelValue(nextBare, nextOneM);
            if (!id) {
              touch(without);
              return;
            }
            const keptName = modelNameAfterChange(hit, id, candName);
            touch([...without, { id, tier: slot.id, ...(keptName ? { name: keptName } : {}) }]);
          };
          return (
            <div key={slot.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="w-full truncate text-10 text-neutral-500 sm:w-48 sm:shrink-0" title={slot.label}>
                {slot.label}
              </span>
              {candidateOptions ? (
                <Combobox
                  value={bareId}
                  options={candidateOptions}
                  creatable
                  onChange={(v) => put(v, oneM, candidateNameOf(candidateOptions, v))}
                  placeholder={slot.optional ? t('cfg.setup.modelsSlotOptional') : t('cfg.setup.modelsPick')}
                  searchPlaceholder={t('cfg.setup.modelsPick')}
                  className="flex-1"
                />
              ) : (
                <Input
                  value={bareId}
                  onChange={(e) => put(e.target.value.trim(), oneM)}
                  placeholder={slot.optional ? t('cfg.setup.modelsSlotOptional') : ''}
                  name={`weaveSetupGatewaySlot_${slot.id}`}
                  autoComplete="off"
                  spellCheck={false}
                  className="flex-1"
                />
              )}
              {slot.supportsName !== false && (
                <ModelNameInput row={hit} bareId={bareId} onChange={(name) => touch(models.map((mm) => (mm.tier === slot.id ? { ...mm, name } : mm)))} />
              )}
              <OneMToggle disabled={!hit} checked={oneM} onChecked={(v) => put(bareId, v)} />
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {models.map((m, idx) => {
        const { model: bareId, oneM } = splitModelValue(m.id);
        const put = (nextBare: string, nextOneM: boolean, candName?: string): void => {
          const id = joinModelValue(nextBare, nextOneM);
          const keptName = modelNameAfterChange(m, id, candName);
          touch(
            models.map((row, i) =>
              i === idx ? { ...row, id, ...(keptName ? { name: keptName } : { name: undefined }) } : row,
            ),
          );
        };
        return (
        <div key={idx} className="flex items-center gap-1.5">
          {candidateOptions ? (
            <Combobox
              value={bareId}
              options={candidateOptions}
              creatable
              onChange={(v) => put(v, oneM, candidateNameOf(candidateOptions, v))}
              placeholder={t('cfg.setup.fieldBindModel')}
              searchPlaceholder={t('cfg.setup.modelsPick')}
              className="flex-1"
            />
          ) : (
            <Input
              value={bareId}
              onChange={(e) => put(e.target.value, oneM)}
              placeholder={t('cfg.setup.fieldBindModel')}
              name={`weaveSetupGatewayModel_${idx}`}
              autoComplete="off"
              spellCheck={false}
              className="flex-1"
            />
          )}
          <ModelNameInput row={m} bareId={bareId} onChange={(name) => touch(models.map((row, i) => (i === idx ? { ...row, name } : row)))} />
          <OneMToggle checked={oneM} onChecked={(v) => put(bareId, v)} />
          <label className="flex shrink-0 items-center gap-1 text-10 text-neutral-500">
            <input
              type="radio"
              name="weaveSetupGatewayDefault"
              checked={m.tier === 'default'}
              onChange={() => touch(models.map((row, i) => (i === idx ? { ...row, tier: 'default' } : { ...row, tier: undefined })))}
            />
            {t('cfg.setup.modelsDefault')}
          </label>
          <Tooltip label={t('common.delete')}>
            <button
              onClick={() => touch(models.filter((_, i) => i !== idx))}
              className="shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-red-400"
            >
              <Trash2 className="size-3" />
            </button>
          </Tooltip>
        </div>
        );
      })}
      <div className="flex items-center gap-1.5">
        <button
          onClick={() => touch([...models, { id: '' }])}
          className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-10 text-neutral-300 transition-colors hover:bg-neutral-700"
        >
          {t('cfg.setup.modelsAddRow')}
        </button>
        {onBackfill && (
          <button
            onClick={onBackfill}
            className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-10 text-neutral-300 transition-colors hover:bg-neutral-700"
          >
            {t('cfg.setup.modelsBackfill')}
          </button>
        )}
      </div>
    </div>
  );
}

/** 1m 勾选（小格 checkbox；模型值变体组后缀的 web 侧变换，server/harness 不感知）。 */
function OneMToggle({
  checked,
  disabled,
  onChecked,
}: {
  checked: boolean;
  disabled?: boolean;
  onChecked: (v: boolean) => void;
}) {
  return (
    <label className={cn('flex shrink-0 items-center gap-1 text-10 text-neutral-500', disabled && 'opacity-40')}>
      <input
        type="checkbox"
        disabled={disabled}
        checked={checked}
        onChange={(e) => onChecked(e.target.checked)}
        className="h-3 w-3 accent-[var(--w-mac-accent)]"
      />
      1m
    </label>
  );
}
