import { useState, type Dispatch, type SetStateAction } from 'react';
import { FileText, Plus, X } from 'lucide-react';
import type { DaemonSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { SettingsSection } from '@/components/SettingsShared';
import { FieldHint } from '@/components/ui/field-hint';
import { Input } from '@/components/ui/input';

const DEFAULT_EXTENSIONS = ['md', 'docx', 'pdf'];

export function GlobalArtifactsSection({
  settings,
  setSettings,
  dirty,
}: {
  settings: DaemonSettings | null;
  setSettings: Dispatch<SetStateAction<DaemonSettings | null>>;
  dirty: boolean;
}) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const extensions = settings?.artifacts?.extensions ?? DEFAULT_EXTENSIONS;
  const setExtensions = (next: string[]): void => {
    setSettings((s) => (s ? { ...s, artifacts: { extensions: next } } : s));
  };
  const add = (): void => {
    const ext = draft.trim().toLowerCase().replace(/^\.+/, '');
    setDraft('');
    if (!ext || !/^[a-z0-9][a-z0-9+_-]{0,15}$/.test(ext) || extensions.includes(ext) || extensions.length >= 30) return;
    setExtensions([...extensions, ext]);
  };
  return (
    <SettingsSection id="artifacts" icon={FileText} title={t('settings.sectionArtifacts')} dirty={dirty}>
      <div className="space-y-2">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <FileText className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.artifactsExtensions')}
          <FieldHint>{t('settings.artifactsExtensionsHint')}</FieldHint>
        </label>
        <div className="flex flex-wrap items-center gap-1.5">
          {extensions.map((ext) => (
            <span
              key={ext}
              className="inline-flex items-center gap-1 rounded border border-edge/[0.12] bg-neutral-800/70 px-2 py-0.5 text-11 text-neutral-200"
            >
              .{ext}
              <button
                type="button"
                aria-label={t('settings.artifactsRemove', { ext })}
                onClick={() => setExtensions(extensions.filter((item) => item !== ext))}
                className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.1] hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {extensions.length === 0 && (
            <span className="text-11 text-neutral-500">{t('settings.artifactsDisabled')}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
            placeholder={t('settings.artifactsAddPlaceholder')}
            className="w-40"
          />
          <button
            type="button"
            onClick={add}
            disabled={!draft.trim()}
            className="inline-flex items-center gap-1 rounded-md border border-edge/[0.12] px-2 py-1 text-11 text-neutral-200 hover:bg-edge/[0.06] disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            {t('settings.artifactsAdd')}
          </button>
        </div>
      </div>
    </SettingsSection>
  );
}
