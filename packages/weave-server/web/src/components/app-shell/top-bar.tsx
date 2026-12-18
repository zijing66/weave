import { useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { WeaveLogo } from '@/components/WeaveLogo';
import { navigate } from '@/lib/route';
import { setThemePreference, useThemePreference } from '@/lib/theme';
import { logout } from '@/lib/auth';
import { WEAVE_REPO_URL, formatStars, useRepoStars } from '@/lib/github';
import { cn } from '@/lib/utils';
import {
  FolderTree,
  Gamepad2,
  Github,
  Library,
  LogOut,
  Moon,
  PanelLeft,
  Search,
  Settings,
  Sun,
  SunMoon,
} from 'lucide-react';

function TrafficLight() {
  return (
    <div className="hidden sm:flex gap-1.5 shrink-0">
      <span className="h-3 w-3 rounded-full bg-mac-red" />
      <span className="h-3 w-3 rounded-full bg-mac-yellow" />
      <span className="h-3 w-3 rounded-full bg-mac-green" />
    </div>
  );
}

/** Dashboard 顶栏：移动端项目抽屉入口、品牌、市场/文件浏览器/搜索/RPG/GitHub、
 *  主题三态循环、系统设置、退出登录。 */
export function TopBar({
  isDesktop,
  onOpenMobileProjects,
  onOpenFileBrowser,
  onOpenPalette,
  onOpenSettings,
}: {
  isDesktop: boolean;
  onOpenMobileProjects: () => void;
  onOpenFileBrowser: () => void;
  onOpenPalette: () => void;
  onOpenSettings: () => void;
}) {
  const t = useT();
  const [confirmLogout, setConfirmLogout] = useState(false);
  // 顶栏 GitHub 链接的 star 数（浏览器直取 + localStorage 缓存；未知 = null）
  const stars = useRepoStars();
  const themePref = useThemePreference();
  return (
    <div className="h-11 shrink-0 flex items-center gap-2 lg:gap-3 px-4 border-b border-edge/[0.06] frosted">
      {/* <lg：左右栏收进滑出抽屉，顶栏放两个入口 */}
      <Tooltip label={t('app.mobileProjects')} side="top">
        <button
          onClick={onOpenMobileProjects}
          className={cn(
            'rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors',
            isDesktop && 'hidden',
          )}
        >
          <PanelLeft className="h-4 w-4" />
        </button>
      </Tooltip>
      <TrafficLight />
      {/* 组合标（图形 + 手写 WEAVE 单词）：图形部分固定品牌色，单词吃 currentColor。 */}
      <WeaveLogo className="h-[18px] w-auto text-neutral-200" />
      {/* 资源市场（整页路由 /market，Ctrl/Cmd+P）：安装落点在页内选定，不跟随锚定项目。 */}
      <Tooltip label={`${t('app.openMarket')} (Ctrl+P)`} side="top">
        <button
          onClick={() => navigate({ kind: 'market' })}
          className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
        >
          <Library className="h-4 w-4" />
        </button>
      </Tooltip>
      {/* 全项目文件浏览器（Ctrl/Cmd+B）：进入即文件选择器，中栏第一屏列项目。 */}
      <Tooltip label={`${t('app.openFileBrowser')} (Ctrl+B)`} side="top">
        <button
          onClick={onOpenFileBrowser}
          className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
          aria-label={t('app.openFileBrowser')}
        >
          <FolderTree className="h-4 w-4" />
        </button>
      </Tooltip>
      {/* 全局搜索（Ctrl/Cmd+K；顶栏按钮兼作移动端入口）。 */}
      <Tooltip label={t('search.open')} side="top" className="ml-auto">
        <button
          onClick={onOpenPalette}
          className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
          aria-label={t('search.open')}
        >
          <Search className="h-4 w-4" />
        </button>
      </Tooltip>
      {/* RPG 游戏视图（D1/E4）：路由化入口，/rpg 默认落 Home 准备视图。 */}
      <Tooltip label={t('rpg.entry')} side="top">
        <button
          onClick={() => navigate({ kind: 'rpg', scene: 'home' })}
          className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
          aria-label={t('rpg.entry')}
        >
          <Gamepad2 className="h-4 w-4" />
        </button>
      </Tooltip>
      {/* GitHub 访问链接（含 star 数；取不到就只显示图标）——设置按钮左边。
          不挂 title：图标语义自明，悬停提示属噪音（保留 aria-label 供读屏）。 */}
      <a
        href={WEAVE_REPO_URL}
        target="_blank"
        rel="noreferrer"
        aria-label="GitHub"
        className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
      >
        <Github className="h-4 w-4" />
        {stars !== null && (
          <span className="text-11 tabular-nums">{formatStars(stars)}</span>
        )}
      </a>
      {/* 主题三态循环：dark → light → auto(跟系统) → dark。图标画**当前态**
          （auto 恒 SunMoon 半日半月）——三态图标互不相同，每点一次必变；
          「按下去变成哪个」的画法在 auto+系统深色时会与钉死深色长得一样，
          点一下界面还不变，分不清自己处在哪个态。 */}
      <Tooltip
        label={
          themePref === 'dark'
            ? t('app.themeDark')
            : themePref === 'light'
              ? t('app.themeLight')
              : t('app.themeAuto')
        }
        side="top"
      >
        <button
          onClick={() =>
            setThemePreference(
              themePref === 'dark' ? 'light' : themePref === 'light' ? 'auto' : 'dark',
            )
          }
          className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
          aria-label={
            themePref === 'dark'
              ? t('app.themeDark')
              : themePref === 'light'
                ? t('app.themeLight')
                : t('app.themeAuto')
          }
        >
          {themePref === 'dark' ? (
            <Moon className="h-4 w-4" />
          ) : themePref === 'light' ? (
            <Sun className="h-4 w-4" />
          ) : (
            <SunMoon className="h-4 w-4" />
          )}
        </button>
      </Tooltip>
      <Tooltip label={t('app.settingsTooltip')} side="top">
        <button
          onClick={onOpenSettings}
          className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
        >
          <Settings className="h-4 w-4" />
        </button>
      </Tooltip>
      <Tooltip label={t('auth.logout')} side="top">
        <button
          onClick={() => setConfirmLogout(true)}
          className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </Tooltip>
      <ConfirmDialog
        open={confirmLogout}
        title={t('auth.logoutConfirmTitle')}
        message={t('auth.logoutConfirmMessage')}
        confirmLabel={t('auth.logout')}
        onConfirm={() => void logout()}
        onClose={() => setConfirmLogout(false)}
      />
    </div>
  );
}
