import { useEffect } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { useRpgData } from '../use-rpg-data';
import { navigate } from '@/lib/route';
import { useBackPop } from '@/lib/back-pop';
import { PixelScene } from '../PixelScene';
import { GodSprite } from '../CharacterSprite';
import { HomeConsole } from '../HomeConsole';
import { GOD_SPOT, HOME_HOTSPOTS, HOME_MAP, TILE_PX, type Hotspot } from '../worldmap';
import type { ProjectRow } from '@/lib/api';

/**
 * Home 室内（G1 骨架 + G2 统一控制台 + G2.5 overlay 化）：tile 俯瞰 + 南墙门
 * （出室外）+ 上帝化身自由走动；统一控制台（Home 管理面唯一形态）变画布上的
 * 浮层——门旁热点/ HUD 入口按需弹，弹时世界画面仍可见底下。
 */
export function HomeIndoorScene({
  projects,
  consoleOpen,
  onConsole,
}: {
  projects: ProjectRow[];
  consoleOpen: boolean;
  onConsole: (open: boolean) => void;
}) {
  const t = useT();
  const data = useRpgData();

  const onHotspot = (h: Hotspot): void => {
    if (h.action.type === 'scene') navigate({ kind: 'rpg', scene: h.action.scene });
    else if (h.action.type === 'console') onConsole(true);
  };

  if (data.roles == null) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PixelScene
          map={HOME_MAP}
          indoor
          hotspots={HOME_HOTSPOTS}
          onHotspot={onHotspot}
          god={{ start: GOD_SPOT, node: (facing) => <GodSprite size={1.25} facing={facing} /> }}
        />
        <div className="p-8 text-sm text-[var(--w-text-dim)]">…</div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <PixelScene
        map={HOME_MAP}
        indoor
        hotspots={HOME_HOTSPOTS}
        onHotspot={onHotspot}
        god={{
          start: GOD_SPOT,
          node: (facing) => (
            <div title={t('rpg.godAvatar')}>
              <GodSprite size={0.75} facing={facing} />
            </div>
          ),
        }}
      >
        {/* 门牌 */}
        <span
          className="pointer-events-none absolute whitespace-nowrap text-[11px] text-[var(--w-text-dim)]"
          style={{ left: 8 * TILE_PX, top: 11 * TILE_PX - 26 }}
        >
          {t('rpg.doorExit')} ↓
        </span>
        {/* 上帝自由区铭牌 */}
        <span
          className="pointer-events-none absolute whitespace-nowrap text-[11px] text-[var(--w-text-dim)]"
          style={{ left: GOD_SPOT.x * TILE_PX + TILE_PX * 3, top: GOD_SPOT.y * TILE_PX }}
        >
          {t('rpg.godZone')}
        </span>
      </PixelScene>

      {/* 统一控制台浮层入口（HUD 右上角、时钟位下方错开）：hud-anchor 是
          「容器 none + 子元素 auto」的透传模式——按钮必须作子元素挂，不能
          自己扛 hud-anchor 类（pointer-events:none 会让点击穿透）。 */}
      <div className="rpg-hud-anchor absolute right-2 top-11 z-10">
        <button
          type="button"
          onClick={() => onConsole(!consoleOpen)}
          className="rpg-console-entry rounded border border-[var(--w-border)] bg-[var(--w-surface-1)]/85 px-3 py-1.5 text-xs text-[var(--w-text)] backdrop-blur-sm hover:bg-[var(--w-surface-2)]"
        >
          {t('rpg.consoleTitle')}
        </button>
      </div>

      {/* 统一控制台（G2，G2.5 变浮层）：画布上的半透明面板，Esc/✕ 关 */}
      {consoleOpen && (
        <HomeConsoleOverlay projects={projects} onClose={() => onConsole(false)} />
      )}
    </div>
  );
}

/** 统一控制台浮层壳（G2.5）：HomeConsole 内容原样搬进浮层表面。 */
function HomeConsoleOverlay({ projects, onClose }: { projects: ProjectRow[]; onClose: () => void }) {
  useBackPop(true, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="rpg-overlay-surface absolute inset-2 z-20 flex min-h-0 flex-col overflow-auto rounded-lg border border-[var(--w-border)] p-3 shadow-xl">
      <button
        type="button"
        onClick={onClose}
        aria-label="close"
        className="absolute right-2 top-2 z-10 rounded px-2 py-0.5 text-xs text-[var(--w-text-dim)] hover:bg-[var(--w-surface-2)]"
      >
        ✕
      </button>
      <HomeConsole projects={projects} />
    </div>
  );
}
