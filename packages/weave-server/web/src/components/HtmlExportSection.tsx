import { FileCode, Trash2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { FieldHint } from '@/components/ui/field-hint';
import { useT } from '@/i18n/I18nProvider';
import type { HtmlExportProfile, HtmlExportSettings } from '@/lib/api';

/** HTML 导出自定义头：多份保存、一份在用；导出时原样注入到 </head> 前。 */
export function HtmlExportSection(props: {
  value: HtmlExportSettings;
  onChange: (next: HtmlExportSettings) => void;
}) {
  const t = useT();
  const { value, onChange } = props;
  const setActive = (id: string | null): void => onChange({ ...value, activeId: id });
  const patchProfile = (id: string, patch: Partial<HtmlExportProfile>): void =>
    onChange({
      ...value,
      profiles: value.profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });
  const addProfile = (): void => {
    const profile: HtmlExportProfile = {
      id:
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `p-${Date.now().toString(36)}`,
      name: `${t('settings.htmlExportName')} ${value.profiles.length + 1}`,
      head: '',
    };
    onChange({ activeId: profile.id, profiles: [...value.profiles, profile] });
  };
  const removeProfile = (id: string): void => {
    const profiles = value.profiles.filter((p) => p.id !== id);
    onChange({
      profiles,
      activeId: value.activeId === id ? null : value.activeId,
    });
  };

  return (
    <div className="space-y-1.5">
      <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
        <FileCode className="h-3.5 w-3.5 text-neutral-500" />
        {t('settings.htmlExport')}
        <FieldHint>{t('settings.htmlExportHint')}</FieldHint>
      </label>
      <div className="space-y-2">
        {value.profiles.map((profile) => (
          <div
            key={profile.id}
            className="space-y-1.5 rounded-lg border border-edge/[0.08] bg-neutral-900/60 p-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={profile.name}
                onChange={(e) => patchProfile(profile.id, { name: e.target.value })}
                placeholder={t('settings.htmlExportName')}
                className="min-w-[10rem] flex-1 rounded bg-neutral-800 border border-edge/[0.08] px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <label className="flex shrink-0 items-center gap-1 text-11 text-neutral-400">
                <input
                  type="radio"
                  name="htmlExportActive"
                  checked={value.activeId === profile.id}
                  onChange={() => setActive(profile.id)}
                  className="accent-blue-500"
                />
                {t('settings.htmlExportActive')}
              </label>
              <Tooltip label={t('settings.htmlExportDelete')}>
                <button
                  type="button"
                  onClick={() => removeProfile(profile.id)}
                  className="shrink-0 rounded p-1 text-neutral-500 hover:bg-edge/[0.08] hover:text-red-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
            <textarea
              value={profile.head}
              onChange={(e) => patchProfile(profile.id, { head: e.target.value })}
              placeholder={t('settings.htmlExportHead')}
              spellCheck={false}
              rows={6}
              className="w-full resize-y rounded bg-neutral-950 border border-edge/[0.08] px-2 py-1.5 font-mono text-11 text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
        ))}
        {value.profiles.length === 0 && (
          <p className="text-11 text-neutral-600">{t('settings.htmlExportEmpty')}</p>
        )}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={addProfile}
            className="rounded-lg bg-neutral-800 px-2.5 py-1 text-11 text-neutral-200 hover:bg-neutral-700"
          >
            {t('settings.htmlExportAdd')}
          </button>
          <button
            type="button"
            onClick={() => setActive(null)}
            disabled={value.activeId === null}
            className="rounded-lg bg-neutral-800 px-2.5 py-1 text-11 text-neutral-300 hover:bg-neutral-700 disabled:opacity-40"
          >
            {t('settings.htmlExportNone')}
          </button>
        </div>
      </div>
    </div>
  );
}
