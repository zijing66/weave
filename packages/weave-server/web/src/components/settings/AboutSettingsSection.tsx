import { useT } from '@/i18n/I18nProvider';
import { SettingsSection } from '@/components/SettingsShared';
import { Github, Info } from 'lucide-react';

export function AboutSettingsSection({
  version,
  repoUrl,
}: {
  version: string | null;
  repoUrl: string | null;
}) {
  const t = useT();
  if (!version && !repoUrl) return null;
  return (
    <SettingsSection id="about" icon={Info} title={t('settings.sectionAbout')}>
      <div className="flex items-center gap-2 text-11 text-neutral-400">
        {version && <span className="tabular-nums">weave v{version}</span>}
        {repoUrl && (
          <a
            href={repoUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-neutral-500 hover:text-neutral-200"
          >
            <Github className="h-3 w-3" />
            <span className="truncate">{repoUrl.replace(/^https:\/\/github\.com\//, '')}</span>
          </a>
        )}
      </div>
    </SettingsSection>
  );
}
