import { useEffect, useRef, useState } from 'react';
import type { ConfigFileId } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { SlidersHorizontal } from 'lucide-react';
import { HarnessConfigPanel } from './HarnessConfigPanel';

const DRAWER_WIDTH_KEY = 'weave:cfg-drawer-w';

/**
 * 配置查看与编辑抽屉（右锚定，形态同 SkillDetailDrawer）：只有配置树与 raw 编辑，
 * 档位跟随主页面（不出现第二套档位切换）。左缘可拖拽调宽（百分比记忆进
 * localStorage，缺省 720px 上限 88%）。未保存草稿时关闭走二次确认。
 */
export function ConfigEditorDrawer({
  harness,
  projectId,
  file,
  dirtyCount,
  onDirty,
  onClose,
}: {
  harness: Harness;
  projectId: number | null;
  file: ConfigFileId;
  dirtyCount: number | null;
  onDirty: (n: number | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  // 宽度 = 容器宽的百分比（记忆值；缺省 720px 折算）。拖拽只改本地 state，松手落 localStorage。
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [widthPct, setWidthPct] = useState<number>(() => {
    const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
    return saved >= 20 && saved <= 88 ? saved : 0;
  });
  // Esc 关闭（有草稿走确认）；关闭键在头部
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const startDrag = (e: React.PointerEvent): void => {
    e.preventDefault();
    const host = hostRef.current;
    if (!host) return;
    const hostWidth = host.parentElement?.clientWidth ?? window.innerWidth;
    const move = (ev: PointerEvent): void => {
      const pct = Math.min(88, Math.max(20, ((hostWidth - ev.clientX) / hostWidth) * 100));
      setWidthPct(pct);
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setWidthPct((p) => {
        localStorage.setItem(DRAWER_WIDTH_KEY, String(Math.round(p * 10) / 10));
        return p;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div
      ref={hostRef}
      className="absolute right-0 top-0 z-30 flex h-full w-full flex-col frosted-strong border-l border-edge/[0.08] shadow-mac lg:w-[min(720px,88%)]"
      style={widthPct > 0 ? { width: `${widthPct}%` } : undefined}
    >
      {/* 左缘拖拽手柄（窄屏 <lg 恒全宽不出现） */}
      <div
        onPointerDown={startDrag}
        className="absolute inset-y-0 left-0 z-10 hidden w-1.5 cursor-col-resize hover:bg-mac-accent/30 lg:block"
      />
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3">
        <SlidersHorizontal className="size-3.5 text-neutral-500" />
        <span className="text-sm font-semibold text-neutral-200">{t('cfg.setup.drawerTitle')}</span>
        {dirtyCount !== null && dirtyCount > 0 && (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-10 text-amber-300">
            {t('cfg.dirtyBadge')}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            onClick={onClose}
            className="rounded-md bg-neutral-800 px-2.5 py-1 text-11 text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.close')}
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <HarnessConfigPanel harness={harness} projectId={projectId} controlledFile={file} onDirtyCount={onDirty} />
      </div>
    </div>
  );
}
