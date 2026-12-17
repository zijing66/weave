import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ProjectRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { menuPos } from '@/lib/font-scale';
import { Tooltip } from '@/components/ui/tooltip';
import { Archive, Bell, FolderInput, Sparkles } from 'lucide-react';
import type { ProjectMenu } from './use-project-context-menu';

function MenuButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]"
    >
      {/* 图标自居中：span 走 flex 后 svg 不再骑在文字 baseline 上（右键菜单两行图标不齐的真因） */}
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-neutral-400">
        {icon}
      </span>
      {label}
    </button>
  );
}

/**
 * 项目右键菜单 — portal 到 body：侧栏的 .frosted（backdrop-filter）会成为
 * fixed 后代的 containing block，留在组件树里会被裁剪在侧栏内。
 */
export function ProjectContextMenu({
  menu,
  menuRef,
  onClose,
  onArchive,
  onNotifyChannels,
  onMigrate,
  onInitHarness,
}: {
  menu: ProjectMenu | null;
  menuRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onArchive: (p: ProjectRow) => void;
  onNotifyChannels: (p: ProjectRow) => void;
  onMigrate: (p: ProjectRow) => void;
  onInitHarness?: (p: ProjectRow) => void;
}) {
  const t = useT();
  if (!menu) return null;
  return createPortal(
    <div
      ref={menuRef}
      style={{
        // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）——与 termMenu 同一口径。
        ...menuPos(menu.x, menu.y, 208, 168),
      }}
      className="fixed z-50 w-48 rounded-lg border border-edge/[0.08] bg-neutral-900 shadow-mac py-1"
      onContextMenu={(e) => e.preventDefault()}
    >
      <Tooltip label={menu.project.path} className="block px-3 pb-1 pt-0.5">
        <p className="truncate text-10 text-neutral-500">{menu.project.name}</p>
      </Tooltip>
      {/* 右键只留归档：开目录/开终端与行内按钮簇重复，行内是快捷路径。
          破坏性动作（历史会话即清空）：应用内 ConfirmDialog 确认再交 App 执行。
          超级代理项目（上帝）不参与归档（server 409，入口同步收掉）。
          「初始化 harness」是配置/装接类中性动作，垫底不改变既有两项的序。 */}
      {!menu.project.superagent && (
        <MenuButton
          icon={<Archive className="h-3.5 w-3.5" />}
          label={t('project.archive')}
          onClick={() => {
            onArchive(menu.project);
            onClose();
          }}
        />
      )}
      <MenuButton
        icon={<Bell className="h-3.5 w-3.5" />}
        label={t('project.notifyChannelsMenu')}
        onClick={() => {
          onNotifyChannels(menu.project);
          onClose();
        }}
      />
      <MenuButton
        icon={<FolderInput className="h-3.5 w-3.5" />}
        label={t('project.move')}
        onClick={() => {
          onMigrate(menu.project);
          onClose();
        }}
      />
      <MenuButton
        icon={<Sparkles className="h-3.5 w-3.5" />}
        label={t('project.initHarnessMenu')}
        onClick={() => {
          onInitHarness?.(menu.project);
          onClose();
        }}
      />
      {menu.project.superagent && (
        <p className="px-3 py-1 text-10 text-neutral-500">{t('project.superagentProtected')}</p>
      )}
    </div>,
    document.body,
  );
}
