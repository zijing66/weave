import { useT } from '@/i18n/I18nProvider';
import { Switch } from '@/components/ui/switch';
import { SettingsSection } from '@/components/SettingsShared';
import { NotifyChannelsSection } from '@/components/NotifyChannelsSection';
import { Bell } from 'lucide-react';
import type { PushChannelState } from '@/lib/push';

export function NotifySettingsSection({
  pushState,
  onTogglePush,
}: {
  pushState: PushChannelState | null;
  onTogglePush: (on: boolean) => void;
}) {
  const t = useT();
  return (
    <SettingsSection id="notify" icon={Bell} title={t('settings.sectionNotify')}>

      {/* 推送通道（本浏览器开关，非 daemon 配置）：页面关掉后提醒仍能到达。 */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Bell className="h-3.5 w-3.5 text-neutral-500" />
          <label className="text-xs font-medium text-neutral-300">{t('settings.push')}</label>
          <span className="ml-auto">
            <Switch
              checked={pushState === 'on'}
              disabled={pushState == null || pushState === 'insecure' || pushState === 'unsupported'}
              onChange={onTogglePush}
              title={t('settings.push')}
            />
          </span>
        </div>
        <p className="text-11 text-neutral-500">
          {pushState === 'insecure'
            ? t('settings.pushInsecure')
            : pushState === 'unsupported'
              ? t('settings.pushUnsupported')
              : t('settings.pushHint')}
        </p>
      </div>

      {/* 外发提醒通道（企微/飞书/钉钉/邮件/微信转发）：与 Web Push 并行的一条腿。 */}
      <NotifyChannelsSection />
    </SettingsSection>
  );
}
