import { useState } from 'react';
import type { Harness } from '@weavecode/core/harness';
import {
  api,
  hookEventsOf,
  injectableEventsOf,
  type HandlerConfig,
  type HookRule,
  type HookRuleFilter,
  type HookRuleInput,
  type HookRuleSource,
  type ProjectRow,
} from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { Dialog } from '@/components/ui/dialog';
import { Combobox } from '@/components/ui/combobox';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { harnessUiOf } from '@/lib/harness-meta';
import {
  HANDLER_LABEL_KEYS,
  HANDLER_TIP_KEYS,
  HANDLER_TYPES,
  HARNESS_OPTIONS,
  SOURCE_KINDS,
  emptyForm,
  errMsg,
  formFromRule,
  splitList,
  type FormHandlerType,
  type RuleFormState,
} from './hooks-model';
import type { FlowMode } from './use-hooks-rules';

export interface RuleFormTarget {
  editingId: string | null;
  rule: HookRule | null;
}

/** 规则表单（新建 / 行内编辑共用）— modal；蒙版不绑 onClick：点击不关闭，防编辑丢失。 */
export function RuleFormDialog({
  target,
  mode,
  projectId,
  projects,
  injectable,
  onClose,
  onSaved,
}: {
  target: RuleFormTarget;
  mode: FlowMode;
  projectId: number;
  projects: ProjectRow[];
  injectable: Record<string, readonly string[]>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [form, setForm] = useState<{ editingId: string | null; state: RuleFormState }>(() => {
    if (target.editingId && target.rule) {
      return { editingId: target.editingId, state: formFromRule(target.rule) };
    }
    const projectHarness =
      mode === 'project' ? projects.find((p) => p.id === projectId)?.harnesses?.[0]?.id : undefined;
    return {
      editingId: null,
      state: emptyForm(mode === 'project' ? projectId : null, projectHarness ?? 'any'),
    };
  });
  const [formError, setFormError] = useState<string | null>(null);

  const patchForm = (p: Partial<RuleFormState>): void =>
    setForm((f) => ({ ...f, state: { ...f.state, ...p } }));

  const setHandlerType = (type: FormHandlerType): void =>
    setForm((f) => {
      let event = f.state.event;
      // inject 只允许白名单事件（按 harness 分表）— 切过去时把越界事件拉回第一个可注入项。
      const events = injectableEventsOf(f.state.harness, injectable);
      if (type === 'inject' && !events.includes(event)) {
        event = events[0] ?? event;
      }
      return {
        ...f,
        state: {
          ...f.state,
          handlerType: type,
          event,
          // log 处理器不生成指令 → 强制不写池；其余保留用户当前勾选。
          record: type === 'log' ? false : f.state.record,
        },
      };
    });

  const applyQuickTemplate = (): void => {
    setFormError(null);
    setForm((f) => ({
      ...f,
      state: {
        ...f.state,
        name: t('hooks.quickTemplateName'),
        event: injectableEventsOf(f.state.harness, injectable)[0] ?? f.state.event,
        toolNames: '',
        pathGlobs: '**/*.md',
        crossProjectOnly: false,
        handlerType: 'inject',
        template: t('hooks.quickTemplatePrompt'),
        url: '',
        secret: '',
        record: true,
        enabled: false,
      },
    }));
  };

  const submitForm = async (): Promise<void> => {
    const s = form.state;
    const name = s.name.trim();
    if (!name) {
      setFormError(t('hooks.errNameRequired'));
      return;
    }
    if ((s.handlerType === 'inject' || s.handlerType === 'manual') && !s.template.trim()) {
      setFormError(t('hooks.errTemplateRequired'));
      return;
    }
    if (s.handlerType === 'webhook') {
      try {
        new URL(s.url.trim());
      } catch {
        setFormError(t('hooks.errUrlRequired'));
        return;
      }
    }
    if (s.handlerType === 'plugin' && (!s.pluginId.trim() || !s.pluginHandlerType.trim())) {
      setFormError(t('hooks.errPluginRequired'));
      return;
    }
    const handler: HandlerConfig =
      s.handlerType === 'log'
        ? { type: 'log' }
        : s.handlerType === 'webhook'
          ? {
              type: 'webhook',
              url: s.url.trim(),
              ...(s.secret.trim() ? { secret: s.secret.trim() } : {}),
            }
          : s.handlerType === 'plugin'
            ? {
                type: 'plugin',
                pluginId: s.pluginId.trim(),
                handlerType: s.pluginHandlerType.trim(),
              }
            : { type: s.handlerType, template: s.template.trim() };
    const filter: HookRuleFilter = {};
    const tools = splitList(s.toolNames);
    const globs = splitList(s.pathGlobs);
    if (tools.length) filter.toolNames = tools;
    if (globs.length) filter.pathGlobs = globs;
    if (s.crossProjectOnly) filter.crossProjectOnly = true;
    const source: HookRuleSource =
      s.sourceKind === 'claude-event'
        ? { kind: 'claude-event', event: s.event }
        : { kind: 'hook-event', harness: s.harness, event: s.event };
    const body: HookRuleInput = {
      name,
      enabled: s.enabled,
      projectId: s.projectId,
      source,
      filter,
      handler,
      record: s.record,
    };
    try {
      if (form.editingId) await api.updateHookRule(form.editingId, body);
      else await api.createHookRule(body);
      onSaved();
    } catch (e) {
      setFormError(errMsg(e));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      closeOnBackdrop={false}
      width={672}
      title={form.editingId ? t('hooks.form.editTitle') : t('hooks.form.createTitle')}
      headerExtra={
        !form.editingId && (
          <Tooltip label={t('hooks.quickTemplateTip')}>
            <button
              type="button"
              onClick={applyQuickTemplate}
              className="rounded-md border border-edge/[0.08] px-2 py-1 text-11 text-neutral-300 transition-colors hover:bg-neutral-800"
            >
              {t('hooks.quickTemplate')}
            </button>
          </Tooltip>
        )
      }
      className="max-h-[85%] rounded-lg"
      bodyClassName="space-y-3 px-4 py-3"
    >
      {formError && <p className="text-xs text-red-400">{formError}</p>}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.name')}</span>
          <Input
            className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
            value={form.state.name}
            onChange={(e) => patchForm({ name: e.target.value })}
            placeholder={t('hooks.namePlaceholder')}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.project')}</span>
          <Combobox
            className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
            value={form.state.projectId === null ? '' : String(form.state.projectId)}
            options={[
              { value: '', label: t('hooks.projectGlobal') },
              ...projects.map((p) => ({ value: String(p.id), label: p.name })),
            ]}
            onChange={(v) => patchForm({ projectId: v === '' ? null : Number(v) })}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.sourceKind')}</span>
          <Combobox
            className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
            value={form.state.sourceKind}
            options={SOURCE_KINDS.map((kind) => ({
              value: kind,
              label: kind === 'hook-event' ? t('hooks.sourceKind.hookEvent') : t('hooks.sourceKind.legacy'),
            }))}
            onChange={(v) => patchForm({ sourceKind: v as RuleFormState['sourceKind'] })}
          />
        </label>

        {form.state.sourceKind === 'hook-event' && (
          <label className="block space-y-1">
            <span className="text-11 text-neutral-500">{t('hooks.field.harness')}</span>
            <Combobox
              className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
              value={form.state.harness}
              options={HARNESS_OPTIONS.map((h) => ({
                value: h,
                // harness 名走 meta 单点表（加 harness 自动跟随）；只有 any 是词条。
                label: h === 'any' ? t('hooks.harness.any') : harnessUiOf(h).label,
              }))}
              onChange={(v) => {
                const harness = v as Harness | 'any';
                const events = injectableEventsOf(harness, injectable);
                patchForm({
                  harness,
                  // 换 harness 后原事件可能不在新白名单里（inject 会 400）
                  ...(form.state.handlerType === 'inject' &&
                  !events.includes(form.state.event)
                    ? { event: events[0] ?? form.state.event }
                    : {}),
                });
              }}
            />
          </label>
        )}

        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.event')}</span>
          <Combobox
            className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
            value={form.state.event}
            options={(form.state.handlerType === 'inject'
              ? injectableEventsOf(form.state.harness, injectable)
              : hookEventsOf(form.state.harness)
            ).map((ev) => ({ value: ev }))}
            onChange={(v) => patchForm({ event: v })}
          />
          {form.state.handlerType === 'inject' && (
            <span className="block text-10 text-amber-400/80">
              {t('hooks.eventInjectHint', {
                events: injectableEventsOf(form.state.harness, injectable).join(', '),
              })}
            </span>
          )}
        </label>

        <div className="space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.handler')}</span>
          <div className="flex w-fit max-w-full flex-wrap rounded-lg border border-edge/[0.06] bg-neutral-900/60 p-0.5">
            {HANDLER_TYPES.map((type) => (
              <Tooltip key={type} label={t(HANDLER_TIP_KEYS[type])}>
                <button
                  type="button"
                  onClick={() => setHandlerType(type)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-11 font-medium transition-colors duration-150',
                    form.state.handlerType === type
                      ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                      : 'text-neutral-500 hover:text-neutral-300',
                  )}
                >
                  {t(HANDLER_LABEL_KEYS[type])}
                </button>
              </Tooltip>
            ))}
          </div>
        </div>
      </div>

      {form.state.handlerType === 'webhook' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-11 text-neutral-500">{t('hooks.field.url')}</span>
            <Input
              className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
              value={form.state.url}
              onChange={(e) => patchForm({ url: e.target.value })}
              placeholder={t('hooks.urlPlaceholder')}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-11 text-neutral-500">{t('hooks.field.secret')}</span>
            <Input
              className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
              value={form.state.secret}
              onChange={(e) => patchForm({ secret: e.target.value })}
            />
          </label>
        </div>
      )}

      {form.state.handlerType === 'plugin' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-11 text-neutral-500">{t('hooks.field.pluginId')}</span>
            <Input
              className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
              value={form.state.pluginId}
              onChange={(e) => patchForm({ pluginId: e.target.value })}
              placeholder={t('hooks.pluginIdPlaceholder')}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-11 text-neutral-500">
              {t('hooks.field.pluginHandlerType')}
            </span>
            <Input
              className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
              value={form.state.pluginHandlerType}
              onChange={(e) => patchForm({ pluginHandlerType: e.target.value })}
              placeholder={t('hooks.pluginHandlerPlaceholder')}
            />
          </label>
        </div>
      )}

      {(form.state.handlerType === 'inject' || form.state.handlerType === 'manual') && (
        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.template')}</span>
          <textarea
            rows={3}
            className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
            value={form.state.template}
            onChange={(e) => patchForm({ template: e.target.value })}
            placeholder={t('hooks.templatePlaceholder')}
          />
        </label>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.toolNames')}</span>
          <Input
            className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
            value={form.state.toolNames}
            onChange={(e) => patchForm({ toolNames: e.target.value })}
            placeholder={t('hooks.toolNamesPlaceholder')}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-11 text-neutral-500">{t('hooks.field.pathGlobs')}</span>
          <Input
            className="w-full rounded-lg border border-edge/[0.08] bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
            value={form.state.pathGlobs}
            onChange={(e) => patchForm({ pathGlobs: e.target.value })}
            placeholder={t('hooks.pathGlobsPlaceholder')}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <CheckField
          label={t('hooks.field.crossProjectOnly')}
          checked={form.state.crossProjectOnly}
          onChange={(v) => patchForm({ crossProjectOnly: v })}
        />
        <CheckField
          label={t('hooks.field.record')}
          checked={form.state.record}
          onChange={(v) => patchForm({ record: v })}
        />
        <CheckField
          label={t('hooks.field.enabled')}
          checked={form.state.enabled}
          onChange={(v) => patchForm({ enabled: v })}
        />
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void submitForm()}
          className="rounded-lg bg-blue-600/80 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500"
        >
          {t('hooks.save')}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-edge/[0.08] px-3 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-neutral-800"
        >
          {t('hooks.cancel')}
        </button>
      </div>
    </Dialog>
  );
}

function CheckField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-1.5 text-11 text-neutral-300">
      <input
        type="checkbox"
        className="h-3.5 w-3.5 accent-blue-500"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  );
}
