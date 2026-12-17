import { Eraser, Eye, MessageSquare, MonitorCog, Moon, SquareTerminal, Sun } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { setThemePreference, type ThemePreference } from '@/lib/theme';
import { Tooltip } from '@/components/ui/tooltip';
import type { ShareMeta } from './share-data';

export function ShareHeader({ meta, themePref }: { meta: ShareMeta; themePref: ThemePreference }) {
  const t = useT();
  return (
    <header className="flex shrink-0 items-center gap-2 border-b border-edge/[0.08] px-3 py-2">
      <Eye className="h-4 w-4 shrink-0 text-sky-400" />
      <span className="min-w-0 truncate text-sm font-medium">{meta.title}</span>
      {meta.projectName && <span className="shrink-0 text-xs text-neutral-500">{meta.projectName}</span>}
      <span className="ml-auto shrink-0 text-[10px] text-neutral-600">{t('share.guestReadonly')}</span>
      {/* 三态循环（dark→light→auto）与 dashboard 顶栏同款；偏好同 key 互通 */}
      <Tooltip label={themePref === 'dark' ? t('app.themeDark') : themePref === 'light' ? t('app.themeLight') : t('app.themeAuto')} side="bottom">
        <button
          type="button"
          onClick={() => setThemePreference(themePref === 'dark' ? 'light' : themePref === 'light' ? 'auto' : 'dark')}
          className="rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
          aria-label={themePref === 'dark' ? t('app.themeDark') : themePref === 'light' ? t('app.themeLight') : t('app.themeAuto')}
        >
          {themePref === 'light' ? <Sun className="h-3.5 w-3.5" /> : themePref === 'dark' ? <Moon className="h-3.5 w-3.5" /> : <MonitorCog className="h-3.5 w-3.5" />}
        </button>
      </Tooltip>
    </header>
  );
}

export function ShareTabBar({
  tab,
  onTab,
  canTerminal,
  onClearHistory,
}: {
  tab: 'chat' | 'terminal';
  onTab: (tab: 'chat' | 'terminal') => void;
  canTerminal: boolean;
  onClearHistory: () => void;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.08] px-3 py-1.5">
      <TabButton active={tab === 'chat'} onClick={() => onTab('chat')} icon={<MessageSquare className="h-3 w-3" />}>
        {t('share.tabChat')}
      </TabButton>
      <TabButton
        active={tab === 'terminal'}
        onClick={() => onTab('terminal')}
        icon={<SquareTerminal className="h-3 w-3" />}
        disabled={!canTerminal}
      >
        {t('share.tabTerminal')}
      </TabButton>
      {/* 手动清理消息历史（IndexedDB 缓存不自动清——用户裁决）：只清本分享 */}
      <Tooltip label={t('share.clearHistory')} className="ml-auto">
        <button
          type="button"
          onClick={onClearHistory}
          className="rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
          aria-label={t('share.clearHistory')}
        >
          <Eraser className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  disabled,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs transition-colors ${
        active
          ? 'border-blue-500/40 bg-blue-500/10 text-blue-300'
          : 'border-edge/[0.08] text-neutral-400 hover:text-neutral-200 disabled:opacity-30'
      }`}
    >
      {icon}
      {children}
    </button>
  );
}
