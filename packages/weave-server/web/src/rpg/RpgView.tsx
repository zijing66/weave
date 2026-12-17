import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { RPG_SCENES, sceneOf, worldExitHouseIdOf } from './scenes';
import { useRpgData } from './use-rpg-data';
import { HouseCreateDialog } from './HouseCreateDialog';
import { RoutingInbox } from './inbox';
import { GoalsPanel } from './goals';
import { rpgBoot } from './rpg-boot';
import { AlertStrip } from './hud';
import { navigate } from '@/lib/route';
import type { ProjectRow } from '@/lib/api';
import { HomeIndoorScene } from './scenes/home-scene';
import { WorldScene } from './scenes/world-scene';
import { RoomBoard, roomHouseIdOf } from './scenes/room-scene';
import { ClassroomSkin, MeetingSkin, OfficeSkin } from './scenes/scene-skins';
import { RpgBootSplash, ClockRateBadge, SceneHotkeysHint } from './hud-widgets';
import { useRpgBootProgress } from './use-rpg-boot-progress';

export { wandererSpot } from './wanderer-spot';
export { useRpgBootProgress } from './use-rpg-boot-progress';

/**
 * RPG 游戏视图（G1 骨架 + G2.5 全屏世界）：主区 100% 给满屏场景，管理面全部
 * 变画布上的浮层（HUD overlay：半透明表面、按需弹、Esc/✕ 关、移动端返回键
 * useBackPop）——不再占布局位。场景切换只走门/热点（G4 双通道唯一正门），
 * 键盘党保留数字键 1-6 直跳（全局 keydown、仅本视图生效）。位置即 URL；
 * 进场景 = 淡出过渡（`.rpg-scene-fade`）。tile 槽位表/命中判定归 worldmap.ts。
 */

export function RpgView({
  sceneKey,
  onOpenSession,
  projects,
  onBack,
}: {
  sceneKey: string | undefined;
  onOpenSession: (projectId: number, sessionId: string) => void;
  projects: ProjectRow[];
  /** 返回项目视图（App 层给：选中项目 → 项目任务页，无选中 → 全局任务页）。 */
  onBack: () => void;
}) {
  const t = useT();
  const scene = sceneOf(sceneKey);
  const rpgData = useRpgData();
  const [housePending, setHousePending] = useState<ProjectRow | null>(null);
  const [consoleOpen, setConsoleOpen] = useState(false);
  // 决策路由信箱（G6）：全场景顶层 overlay，警报带「级2 待批」点开。
  const [inboxOpen, setInboxOpen] = useState(false);
  // 任务沙盘全局面板（G6 批4c）：任意场景可唤起，不锁 Home；入口常驻 HUD。
  const [goalsOpen, setGoalsOpen] = useState(false);
  useRpgBootProgress();
  const boot = useSyncExternalStore(rpgBoot.subscribe, rpgBoot.snapshot, rpgBoot.snapshot);
  // 启动浮层满格判据：全清即淡出退场；失败项停住等重试，不假满格。
  const bootDone = boot.done >= boot.total && !boot.failed;
  const [entered, setEntered] = useState(false);
  // 进场淡入（门切换过渡：场景键变化时重放一次 transition）
  useEffect(() => {
    setEntered(false);
    const id = window.setTimeout(() => setEntered(true), 30);
    return () => window.clearTimeout(id);
  }, [scene.key]);

  // 场景切换（门/快捷键共路）：进房间/换场景，浮层全部收起。
  const navigateScene = useCallback((next: string): void => {
    setConsoleOpen(false);
    navigate({ kind: 'rpg', scene: next });
  }, []);

  // 数字键 1-6 直跳场景（键盘党通道）：仅本视图生效；输入面（输入框/文本域/
  // contentEditable）不打断；场景切换条已拆，这是唯一的快捷键门。
  const sceneCount = RPG_SCENES.length;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      const n = /^Digit([1-9])$/.exec(e.code);
      if (!n) return;
      const idx = Number(n[1]) - 1;
      if (idx >= sceneCount) return;
      navigateScene(RPG_SCENES[idx]!.key);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sceneCount, navigateScene]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* 场景层（满屏世界，G2.5 铺满主区） */}
      <div className={'rpg-scene-fade flex min-h-0 flex-1 flex-col' + (entered ? ' rpg-entered' : '')}>
        {scene.kind === 'home' ? (
          <HomeIndoorScene projects={projects} consoleOpen={consoleOpen} onConsole={setConsoleOpen} />
        ) : scene.kind === 'world' ? (
          <WorldScene
            key={sceneKey ?? 'world'}
            exitHouseId={worldExitHouseIdOf(sceneKey)}
            projects={projects}
            onOpenSession={onOpenSession}
            onNoHouse={setHousePending}
          />
        ) : scene.kind === 'room' ? (
          <RoomBoard houseId={roomHouseIdOf(sceneKey)} />
        ) : scene.kind === 'classroom' ? (
          <ClassroomSkin onOpenSession={onOpenSession} />
        ) : scene.kind === 'meeting' ? (
          <MeetingSkin onOpenSession={onOpenSession} />
        ) : (
          <OfficeSkin onOpenSession={onOpenSession} />
        )}
      </div>

      {/* 启动装载浮层（G2.6 收尾，对齐首屏 BootSplash 口径）：进入游戏 = 全屏
          深底 + 六格真实进度满格前盖住世界（此前数据被 dashboard 预热时六格
          瞬时满格、顶条一闪即逝，用户看不到任何装载过程）；失败停住重试。 */}
      <RpgBootSplash done={bootDone} />
      <div className="rpg-hud-anchor pointer-events-none absolute left-0 top-0 z-10 flex items-start gap-2 p-2">
        <div className="rpg-hud-face pointer-events-auto flex flex-col gap-0.5 px-2 py-1 text-xs">
          <div className="flex items-center gap-1">
            <span className="font-semibold">{t('rpg.entry')}</span>
            <span className="text-[var(--w-text-dim)]">·</span>
            <span className="text-[var(--w-text-dim)]">{t(scene.titleKey)}</span>
            <button
              type="button"
              onClick={onBack}
              className="rpg-back-btn rounded px-1.5 py-0.5 text-[11px] text-[var(--w-text-dim)] hover:bg-[var(--w-surface-2)] hover:text-[#4ec9b0]"
            >
              {t('rpg.back')}
            </button>
          </div>
          <SceneHotkeysHint />
          <button
            type="button"
            onClick={() => setGoalsOpen(true)}
            className="mt-0.5 w-fit rounded border border-[var(--w-border)] px-1.5 py-0.5 text-[11px] text-[var(--w-text-dim)] hover:bg-[var(--w-surface-2)] hover:text-[#ffd166]"
          >
            ⚑ {t('rpg.goalsEntry')}
            {(rpgData.goals ?? []).some((g) => g.status === 'active') && (
              <span className="ml-1 rounded bg-sky-900/70 px-1 text-[10px] tabular-nums text-sky-200">
                {(rpgData.goals ?? []).filter((g) => g.status === 'active').length}
              </span>
            )}
          </button>
        </div>
      </div>
      <AlertStrip data={rpgData} onOpenRouting={() => setInboxOpen(true)} />
      <ClockRateBadge />

      {/* 决策路由信箱（G6）：顶部警报带「级2 待批」点开；Esc/返回键收起。 */}
      <RoutingInbox open={inboxOpen} onClose={() => setInboxOpen(false)} data={rpgData} />

      {/* 任务沙盘全局面板（G6 批4c）：goal 列表 + 立项 + 状态动作；Esc/返回键收起。 */}
      <GoalsPanel open={goalsOpen} onClose={() => setGoalsOpen(false)} data={rpgData} />

      {housePending != null && (
        <HouseCreateDialog
          coreProject={housePending}
          projects={projects.filter((p) => !p.archivedAt)}
          roles={rpgData.roles ?? []}
          onClose={() => setHousePending(null)}
        />
      )}
    </div>
  );
}
