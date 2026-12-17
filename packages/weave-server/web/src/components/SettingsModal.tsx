import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Dialog } from '@/components/ui/dialog';
import { BackupSection } from '@/components/BackupSection';
import { useToast } from '@/components/Toast';
import { Settings } from 'lucide-react';
import { GeneralSettingsSection } from './settings/GeneralSettingsSection';
import { ServiceSettingsSection } from './settings/ServiceSettingsSection';
import { DataSettingsSection } from './settings/DataSettingsSection';
import { NotifySettingsSection } from './settings/NotifySettingsSection';
import { AboutSettingsSection } from './settings/AboutSettingsSection';
import { useSettingsForm } from './settings/use-settings-form';
import { useStorageCleanup } from './settings/use-storage-cleanup';
import { usePushToggle } from './settings/use-push-toggle';
import { ABOUT_SECTION, SECTIONS } from './settings/settings-model';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  initialSection?: string;
}

/**
 * 系统设置（右上角齿轮）：语言/缩放、终端与服务行为、数据保留与清理、每日备份、
 * 通知通道、关于。功能类设置（进程注入/实时预览/会话/宠物/联邦/AI/导出）在
 * GlobalSettingsModal（全局管理卡片配置入口）。两页各自只提交自己拥有的段。
 */
export function SettingsModal({ open, onClose, initialSection }: SettingsModalProps) {
  const { locale, t } = useI18n();
  const { show } = useToast();
  const form = useSettingsForm({ open, onClose });
  const cleanup = useStorageCleanup({ open });
  const { pushState, onTogglePush } = usePushToggle({ open });
  const {
    settings,
    setSettings,
    presets,
    webShells,
    platform,
    urls,
    version,
    repoUrl,
    displayError,
    saving,
    copiedUrl,
    setCopiedUrl,
    scaleDraft,
    setScaleDraft,
    dirtySections,
    anyDirty,
    handleSave,
  } = form;
  /** 左栏导航高亮：滚动跟随——最后一个越过容器顶部阈值的分段；触底则钉在最后一段。 */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [activeSection, setActiveSection] = useState('general');
  const onContentScroll = useCallback(() => {
    const root = scrollRef.current;
    if (!root) return;
    const rootTop = root.getBoundingClientRect().top;
    let current = 'general';
    for (const s of SECTIONS) {
      const el = root.querySelector<HTMLElement>(`[data-settings-section="${s.id}"]`);
      if (el && el.getBoundingClientRect().top - rootTop <= 24) current = s.id;
    }
    if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4) {
      current = SECTIONS[SECTIONS.length - 1]?.id ?? current;
    }
    setActiveSection(current);
  }, []);
  const jumpToSection = useCallback((id: string) => {
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-settings-section="${id}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  useEffect(() => {
    if (!open) return;
    setActiveSection('general');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const target = initialSection ?? 'general';
    setActiveSection(target);
    const timer = window.setTimeout(() => jumpToSection(target), 0);
    return () => window.clearTimeout(timer);
  }, [open, initialSection, jumpToSection]);

  // 移动端返回键/侧滑 = 关闭设置（层退完才落回路由）
  if (!open) return null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={640}
      icon={<Settings className="h-4 w-4 text-blue-400" />}
      title={t('settings.systemTitle')}
      className="max-h-full"
      bodyClassName="min-h-0 flex-1 flex overflow-hidden p-0"
      footer={
        <>
          <span className="flex-1 text-11 text-neutral-500">
            {settings === null && !displayError
              ? t('common.loading')
              : anyDirty
                ? t('settings.unsavedChanges')
                : ''}
          </span>
          <button
            onClick={onClose}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => void handleSave()}
            disabled={settings === null || saving || !anyDirty}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </>
      }
    >
      <div className="min-h-0 flex-1 flex overflow-hidden">
          <nav className="hidden lg:flex w-32 shrink-0 flex-col gap-0.5 border-r border-edge/[0.06] p-2">
            {[
              ...SECTIONS,
              // 「关于」恒排最后；旧 daemon 不带版本字段时不进导航。
              ...(version || repoUrl ? [ABOUT_SECTION] : []),
            ].map((s) => {
              const Icon = s.icon;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => jumpToSection(s.id)}
                  className={cn(
                    'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs',
                    activeSection === s.id
                      ? 'bg-edge/[0.08] text-neutral-100'
                      : 'text-neutral-500 hover:text-neutral-200 hover:bg-edge/[0.04]',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t(s.key)}
                  {dirtySections.has(s.id) && (
                    <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
                  )}
                </button>
              );
            })}
          </nav>
          <div ref={scrollRef} onScroll={onContentScroll} className="min-w-0 flex-1 overflow-y-auto p-4 space-y-6">
            <GeneralSettingsSection
              settings={settings}
              setSettings={setSettings}
              locale={locale}
              scaleDraft={scaleDraft}
              setScaleDraft={setScaleDraft}
              dirty={dirtySections.has('general')}
            />

            <ServiceSettingsSection
              settings={settings}
              setSettings={setSettings}
              presets={presets}
              webShells={webShells}
              platform={platform}
              urls={urls}
              copiedUrl={copiedUrl}
              setCopiedUrl={setCopiedUrl}
              show={show}
              dirty={dirtySections.has('service')}
            />

            <DataSettingsSection
              settings={settings}
              setSettings={setSettings}
              dirty={dirtySections.has('data')}
              cleanup={cleanup}
            />

            {/* 每日自动备份：设置 + 手动触发 + 包列表；备份中全屏 loading 由 App 层盖 */}
            <BackupSection
              value={settings?.backup ?? { enabled: true, hour: 1, includeHistory: false, retentionDays: 7 }}
              onChange={(next) => setSettings((s) => (s ? { ...s, backup: next } : s))}
              dirty={dirtySections.has('backup')}
            />

            <NotifySettingsSection pushState={pushState} onTogglePush={onTogglePush} />

            {/* 关于：版本号 + 仓库主页（服务端随 GET /settings 下发，只读展示）——恒排最后。 */}
            <AboutSettingsSection version={version} repoUrl={repoUrl} />

            {displayError && <p className="text-11 text-red-400 break-all">{displayError}</p>}
          </div>
        </div>
    </Dialog>
  );
}
