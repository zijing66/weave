import { useState } from 'react';
import type { ProcessInjectRule, ProcessInjectSettings } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useT, type TFunc } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tooltip } from '@/components/ui/tooltip';
import { Plus, RotateCcw, Trash2 } from 'lucide-react';

interface ProcessInjectSectionProps {
  value: ProcessInjectSettings;
  onChange: (next: ProcessInjectSettings) => void;
  builtins?: ProcessInjectRule[];
}

interface RuleDraft {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  builtin?: boolean;
  command: string;
  argsAll: string;
  argsNone: string;
  matchEnv: string;
  injectArgs: string;
  injectEnv: string;
}

const linesOf = (value: string): string[] =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

const mapToLines = (map: Record<string, string> | undefined): string =>
  Object.entries(map ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

function parseEnvLines(value: string): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const line of linesOf(value)) {
    const idx = line.indexOf('=');
    if (idx <= 0) return line;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1);
  }
  return out;
}

function draftOf(rule: ProcessInjectRule): RuleDraft {
  return {
    id: rule.id,
    name: rule.name,
    description: rule.description ?? '',
    enabled: rule.enabled,
    builtin: rule.builtin,
    command: rule.match.command ?? '',
    argsAll: (rule.match.argsAll ?? []).join('\n'),
    argsNone: (rule.match.argsNone ?? []).join('\n'),
    matchEnv: mapToLines(rule.match.env),
    injectArgs: (rule.inject.args ?? []).join('\n'),
    injectEnv: mapToLines(rule.inject.env),
  };
}

function emptyDraft(): RuleDraft {
  return {
    id: `rule-${Date.now().toString(36)}`,
    name: '',
    description: '',
    enabled: true,
    command: '',
    argsAll: '',
    argsNone: '',
    matchEnv: '',
    injectArgs: '',
    injectEnv: '',
  };
}

function validRegex(pattern: string): boolean {
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

function ruleOfDraft(draft: RuleDraft): ProcessInjectRule | string {
  const matchEnv = parseEnvLines(draft.matchEnv);
  if (typeof matchEnv === 'string') return matchEnv;
  const injectEnv = parseEnvLines(draft.injectEnv);
  if (typeof injectEnv === 'string') return injectEnv;
  const command = draft.command.trim();
  const argsAll = linesOf(draft.argsAll);
  const argsNone = linesOf(draft.argsNone);
  const injectArgs = linesOf(draft.injectArgs);
  for (const pattern of [command, ...argsAll, ...argsNone].filter(Boolean)) {
    if (!validRegex(pattern)) return `regex:${pattern}`;
  }
  const hasMatch = Boolean(command || argsAll.length > 0 || Object.keys(matchEnv).length > 0);
  const hasInject = injectArgs.length > 0 || Object.keys(injectEnv).length > 0;
  if (!hasMatch || !hasInject) return 'incomplete';
  return {
    id: draft.id,
    name: draft.name.trim() || draft.id,
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    enabled: draft.enabled,
    ...(draft.builtin ? { builtin: true } : {}),
    match: {
      ...(command ? { command } : {}),
      ...(argsAll.length > 0 ? { argsAll } : {}),
      ...(argsNone.length > 0 ? { argsNone } : {}),
      ...(Object.keys(matchEnv).length > 0 ? { env: matchEnv } : {}),
    },
    inject: {
      ...(injectArgs.length > 0 ? { args: injectArgs } : {}),
      ...(Object.keys(injectEnv).length > 0 ? { env: injectEnv } : {}),
    },
  };
}

function RuleSummary({ rule, t }: { rule: ProcessInjectRule; t: TFunc }) {
  const parts: string[] = [];
  if (rule.match.command) parts.push(`${t('processInject.commandShort')}: ${rule.match.command}`);
  if (rule.match.argsAll?.length) parts.push(`${t('processInject.argsAllShort')}: ${rule.match.argsAll.join(' / ')}`);
  if (rule.match.argsNone?.length) parts.push(`${t('processInject.argsNoneShort')}: ${rule.match.argsNone.join(' / ')}`);
  if (rule.match.env) parts.push(`${t('processInject.matchEnvShort')}: ${mapToLines(rule.match.env).replace(/\n/g, ', ')}`);
  const injectParts: string[] = [];
  if (rule.inject.args?.length) injectParts.push(rule.inject.args.join(' '));
  if (rule.inject.env) injectParts.push(mapToLines(rule.inject.env).replace(/\n/g, ', '));
  return (
    <div className="space-y-0.5 text-10 leading-relaxed text-neutral-500">
      {parts.length > 0 && <p className="break-all">match · {parts.join(' · ')}</p>}
      {injectParts.length > 0 && <p className="break-all text-neutral-400">inject · {injectParts.join(' · ')}</p>}
    </div>
  );
}

/** 进程注入规则编辑段（受控草稿：改动只进父级表单，统一保存后生效）。 */
export function ProcessInjectSection({ value, onChange, builtins }: ProcessInjectSectionProps) {
  const t = useT();
  const { show } = useToast();
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const { enabled, rules } = value;

  const saveRule = (): void => {
    if (!draft) return;
    const result = ruleOfDraft(draft);
    if (typeof result === 'string') {
      if (result === 'incomplete') {
        show('error', t('processInject.invalidRule'));
      } else if (result.startsWith('regex:')) {
        show('error', t('processInject.invalidRegex', { pattern: result.slice(6) }));
      } else {
        show('error', t('processInject.invalidEnv', { line: result }));
      }
      return;
    }
    const nextRules = rules.some((r) => r.id === result.id)
      ? rules.map((r) => (r.id === result.id ? result : r))
      : [...rules, result];
    onChange({ ...value, rules: nextRules });
    setDraft(null);
  };

  const resetBuiltins = (): void => {
    const source = builtins ?? [];
    const ids = new Set(rules.map((rule) => rule.id));
    const next = [...rules];
    for (const builtin of source) {
      if (ids.has(builtin.id)) continue;
      next.push({
        ...builtin,
        match: {
          ...builtin.match,
          ...(builtin.match.argsAll ? { argsAll: [...builtin.match.argsAll] } : {}),
          ...(builtin.match.argsNone ? { argsNone: [...builtin.match.argsNone] } : {}),
          ...(builtin.match.env ? { env: { ...builtin.match.env } } : {}),
        },
        inject: {
          ...builtin.inject,
          ...(builtin.inject.args ? { args: [...builtin.inject.args] } : {}),
          ...(builtin.inject.env ? { env: { ...builtin.inject.env } } : {}),
        },
      });
    }
    onChange({ ...value, rules: next });
  };

  const toggleRule = (id: string): void => {
    onChange({
      ...value,
      rules: rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)),
    });
  };

  const removeRule = (id: string): void => {
    onChange({ ...value, rules: rules.filter((r) => r.id !== id) });
    setDraft((d) => (d?.id === id ? null : d));
  };

  return (
    <div className="space-y-4">
      <p className="text-11 leading-relaxed text-neutral-500">{t('processInject.intro')}</p>

      <label className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-neutral-300">{t('processInject.enabled')}</span>
        <Switch checked={enabled} onChange={(v) => onChange({ ...value, enabled: v })} title={t('processInject.enabled')} />
      </label>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-neutral-300">{t('processInject.rules')}</span>
          <button
            type="button"
            onClick={() => setDraft(emptyDraft())}
            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-edge/[0.08] bg-edge/[0.02] px-2 py-1 text-11 text-neutral-300 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08]"
          >
            <Plus className="h-3 w-3" />
            {t('processInject.addRule')}
          </button>
          <button
            type="button"
            onClick={resetBuiltins}
            className="inline-flex items-center gap-1 rounded-lg border border-edge/[0.08] bg-edge/[0.02] px-2 py-1 text-11 text-neutral-300 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08]"
          >
            <RotateCcw className="h-3 w-3" />
            {t('processInject.resetBuiltins')}
          </button>
        </div>

        {rules.length === 0 ? (
          <p className="rounded-lg border border-dashed border-edge/[0.08] px-3 py-4 text-center text-11 text-neutral-600">
            {t('processInject.empty')}
          </p>
        ) : (
          <div className="space-y-1.5">
            {rules.map((rule) => (
              <div key={rule.id} className="rounded-lg border border-edge/[0.06] bg-neutral-900/60 px-3 py-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={rule.enabled}
                    aria-label={t('processInject.ruleEnabled')}
                    onClick={() => toggleRule(rule.id)}
                    className={cn(
                      'flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px] transition-colors',
                      rule.enabled
                        ? 'border-blue-500 bg-blue-600 text-white'
                        : 'border-edge/[0.16] bg-transparent text-transparent',
                    )}
                  >
                    ✓
                  </button>
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-200">{rule.name}</span>
                  {rule.builtin && (
                    <span className="shrink-0 rounded bg-blue-500/10 px-1.5 py-0.5 text-9 text-blue-300">
                      {t('processInject.builtin')}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setDraft(draftOf(rule))}
                    className="shrink-0 rounded px-1.5 py-0.5 text-11 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
                  >
                    {t('processInject.edit')}
                  </button>
                  <Tooltip label={t('processInject.delete')}>
                    <button
                      type="button"
                      onClick={() => removeRule(rule.id)}
                      className="shrink-0 rounded p-1 text-neutral-500 hover:bg-red-500/10 hover:text-red-300"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </Tooltip>
                </div>
                {rule.description && (
                  <p className="mt-0.5 pl-5 text-10 text-neutral-500">{rule.description}</p>
                )}
                <div className="mt-0.5 pl-5">
                  <RuleSummary rule={rule} t={t} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {draft && (
        <div className="space-y-2.5 rounded-xl border border-blue-500/20 bg-blue-500/[0.03] p-3">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-neutral-200">{t('processInject.editRule')}</span>
            <button
              type="button"
              onClick={() => setDraft(null)}
              className="ml-auto rounded px-1.5 py-0.5 text-11 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
            >
              {t('processInject.cancelEdit')}
            </button>
          </div>
          <Field label={t('processInject.name')}>
            <Input
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              spellCheck={false}
              className="rounded-lg border border-edge/[0.08] bg-neutral-900 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
            />
          </Field>
          <Field label={t('processInject.description')}>
            <Input
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              spellCheck={false}
              className="rounded-lg border border-edge/[0.08] bg-neutral-900 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
            />
          </Field>
          <Field label={t('processInject.command')} hint={t('processInject.commandHint')}>
            <Input
              value={draft.command}
              onChange={(e) => setDraft({ ...draft, command: e.target.value })}
              spellCheck={false}
              placeholder="(chrome|msedge|chromium)"
              className="rounded-lg border border-edge/[0.08] bg-neutral-900 px-2.5 py-1.5 font-mono text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
            />
          </Field>
          <div className="grid grid-cols-2 gap-2.5 max-lg:grid-cols-1">
            <Field label={t('processInject.argsAll')}>
              <TextArea
                value={draft.argsAll}
                onChange={(v) => setDraft({ ...draft, argsAll: v })}
                placeholder="--remote-debugging-pipe"
              />
            </Field>
            <Field label={t('processInject.argsNone')}>
              <TextArea
                value={draft.argsNone}
                onChange={(v) => setDraft({ ...draft, argsNone: v })}
                placeholder="--remote-debugging-port"
              />
            </Field>
          </div>
          <Field label={t('processInject.matchEnv')}>
            <TextArea
              value={draft.matchEnv}
              onChange={(v) => setDraft({ ...draft, matchEnv: v })}
              placeholder="KEY=VALUE"
            />
          </Field>
          <div className="grid grid-cols-2 gap-2.5 max-lg:grid-cols-1">
            <Field label={t('processInject.injectArgs')}>
              <TextArea
                value={draft.injectArgs}
                onChange={(v) => setDraft({ ...draft, injectArgs: v })}
                placeholder="--remote-debugging-port=0"
              />
            </Field>
            <Field label={t('processInject.injectEnv')}>
              <TextArea
                value={draft.injectEnv}
                onChange={(v) => setDraft({ ...draft, injectEnv: v })}
                placeholder="KEY=VALUE"
              />
            </Field>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-11 text-neutral-400">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              {t('processInject.ruleEnabled')}
            </label>
            <button
              type="button"
              onClick={saveRule}
              className="ml-auto rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500"
            >
              {t('processInject.saveRule')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1">
      <span className="flex items-baseline gap-1.5 text-11 font-medium text-neutral-300">
        {label}
        {hint && <span className="text-10 font-normal text-neutral-600">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

function TextArea({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      spellCheck={false}
      rows={2}
      className="w-full resize-y rounded-lg border border-edge/[0.08] bg-neutral-900 px-2.5 py-1.5 font-mono text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
    />
  );
}
