import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useT } from '@/i18n/I18nProvider';
import { useIsCoarsePointer } from '@/lib/use-media-query';
import { navigate } from '@/lib/route';
import { useBackPop } from '@/lib/back-pop';
import { api, type ProjectRow } from '@/lib/api';
import { roomSceneKey } from '../scenes';
import { useRpgData } from '../use-rpg-data';
import { CharacterSprite, GodSprite, spriteSeedOf } from '../CharacterSprite';
import { TrainingPanel } from '../TrainingPanel';
import { PixelScene } from '../PixelScene';
import {
  HOUSE_TILES,
  TILE_PX,
  TRAINING_HOTSPOT,
  WORLD_GOD_SPOT,
  WORLD_HOTSPOTS,
  WORLD_MAP,
  peerGodSeatSpot,
  projectHouseHotspots,
  visitorNpcSpot,
  worldExitSpawnOf,
  type Hotspot,
} from '../worldmap';
import { usePeers, usePeerSessionsMulti, livenessOf } from '../peer-faces';
import { PeerSeatBar, peerSeatRowsOf, visitorLabelOf, visitorRowsOf } from '../peer-camp';
import { triggerHotspotAt, type Cell } from '../walker';
import { HouseTile } from '../tile-decor';
import { useTileSprites } from '../tile-atlas';
import { DetailHud, SpriteHeadBars, headBarsOf, nextSelectedRoleId } from '../hud';
import { latestSessionOf } from '../hud-derive';
import { wandererSpot } from '../wanderer-spot';
import { GodHudStrip } from '../hud-widgets';

/** 室外世界地图（G1 + G3 修炼点 + G2.5 修炼面板 overlay 化）：宅基地（回 Home）/
 *  修炼点（G3 修炼浮层）/ 项目房（有房进房协同棋盘；无房弹建房对话框）。
 *  项目房沿土路一字排开、超出槽位截断展示。 */
export function WorldScene({
  projects,
  exitHouseId,
  onOpenSession,
  onNoHouse,
}: {
  projects: ProjectRow[];
  /** 出房上下文（`world-exit-<houseId>`）：非空 = 落该房门外一格；查房数据
   *  未到 = 暂不挂化身（挂上再落初始格，不闪错位）。 */
  exitHouseId: number | null;
  onOpenSession: (projectId: number, sessionId: string) => void;
  onNoHouse: (p: ProjectRow) => void;
}) {
  const t = useT();
  void onOpenSession;
  const data = useRpgData();
  const coarse = useIsCoarsePointer();
  const [trainingOpen, setTrainingOpen] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState<number | null>(null);
  // G5 联机席位：客席区选中（对等上帝席 / 来访 NPC 共用一条只读详情条）。
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const houses = useQuery({ queryKey: ['rpg-houses'], queryFn: () => api.listHouses(), staleTime: 15_000 });
  // F1 面：peers 注册表判在线（90s 心跳窗）→ 对等上帝席位。
  const peers = usePeers();
  // F2 面：在线对端的只读 sessions 代理（来访 NPC + 跨机原语重放的数据源）。
  const onlinePeerKeys = useMemo(
    () => peers.filter((p) => p.enabled && livenessOf(p.lastSeenAt)).map((p) => ({ id: p.id, name: p.name })),
    [peers],
  );
  const peerViews = usePeerSessionsMulti(onlinePeerKeys);
  // 世界项目房不含超级代理项目（2026-11-11 裁决：上帝 = coordinator 本身，
  // 不是一座房——它自由行走全图，不占项目房槽位，用户项目房序号不变）。
  const activeProjects = useMemo(
    () => projects.filter((p) => !p.archivedAt && !p.superagent),
    [projects],
  );
  const houseHotspots = useMemo(() => projectHouseHotspots(activeProjects), [activeProjects]);
  // 出房落点：houses 落地才算得出（房槽位按项目序）；查不到 = 回默认安全格，
  //  普通世界入口沿 WORLD_GOD_SPOT。落点随场景键重算（key 化身重挂）。
  const exitSpawn = useMemo(() => {
    if (exitHouseId == null) return null;
    if (houses.data == null) return undefined;
    return worldExitSpawnOf(exitHouseId, houses.data.houses, activeProjects);
  }, [exitHouseId, houses.data, activeProjects]);
  // G2.6 资产化：房体九宫用单 tile data URL（加载失败退色块）
  const tileSprites = useTileSprites();
  const hotspots = useMemo(() => [...WORLD_HOTSPOTS, ...houseHotspots], [houseHotspots]);
  const selectedRole = useMemo(
    () => data.roles?.find((r) => r.id === selectedRoleId) ?? null,
    [data.roles, selectedRoleId],
  );

  // 修炼浮层：Esc / 移动端返回键收起（G2.5 overlay 纪律）。
  useBackPop(trainingOpen, () => {
    setTrainingOpen(false);
    return true;
  });
  useEffect(() => {
    if (!trainingOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setTrainingOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [trainingOpen]);

  // G2.6 交互补齐：[空格] 选中最近角色 / 循环切换；[E] 触发脚下/面前热点
  // （与走到格触发同管道 triggerHotspotAt）。浮层开着（修炼）时不抢键。
  const fireHotspotRef = useRef<(h: Hotspot) => void>(() => {});
  useEffect(() => {
    if (coarse || trainingOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        setSelectedRoleId((cur) => nextSelectedRoleId(data.roles ?? [], cur));
      } else if (e.code === 'KeyE') {
        e.preventDefault();
        godPosRef.current?.((pos) => {
          if (!pos) return;
          // 脚格锚定（G2.6 复测裁决）：E = 脚格本身 + 脚格四邻——「面前」无朝向
          // 态，四邻全覆盖（命中哪个热点触发哪个，与走到格触发同管道）。
          const foot = { x: pos.x, y: pos.y + 1 };
          const near = [foot, { x: foot.x, y: foot.y - 1 }, { x: foot.x, y: foot.y + 1 }, { x: foot.x - 1, y: foot.y }, { x: foot.x + 1, y: foot.y }];
          const h = near.map((p) => triggerHotspotAt(hotspots, { x: p.x, y: p.y - 1 })).find(Boolean);
          if (h) fireHotspotRef.current(h);
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [coarse, trainingOpen, data.roles, hotspots]);

  const onHotspot = (h: Hotspot): void => {
    fireHotspotRef.current(h);
  };
  fireHotspotRef.current = (h: Hotspot): void => {
    if (h.action.type === 'scene') navigate({ kind: 'rpg', scene: h.action.scene });
    else if (h.action.type === 'project') {
      // 项目房 → 进房协同棋盘（G2）：house 存在即进房间场景；没建房的项目
      // 弹组建流（核心预填该项目，「直接进项目视图」保留老出口）。
      const projectId = h.action.type === 'project' ? h.action.projectId : 0;
      const house = houses.data?.houses.find((x) => x.coreProjectId === projectId);
      if (house) navigate({ kind: 'rpg', scene: roomSceneKey(house.id) });
      else {
        const target = activeProjects.find((p) => p.id === projectId);
        if (target) onNoHouse(target);
      }
    } else if (h.action.type === 'training') {
      // 修炼点（G3 点亮）：开修炼动作浮层（种田/钓鱼/锻造三入口）
      setTrainingOpen((cur) => !cur);
    }
  };

  // 化身实时格（E 键读面前热点用）：PixelScene 不外吐 pos，这里用同步快照
  // （god 起始格起步，行走由 walker 判——E 只读不写）。
  const godPosRef = useRef<((read: (pos: Cell | null) => void) => void) | null>(null);

  // G2.5 三件套①③ + G2.6 选中青色标记：在野角色静态摆位 + 头顶状态条 +
  // 被选中者脚下青描边；点选 sprite 展开底部详情 HUD（点空处/✕ 收起）。
  const now = Date.now();
  const roleSprites = useMemo(
    () =>
      (data.roles ?? []).map((role, i) => {
        const spot = wandererSpot(i);
        if (!spot) return null;
        const bars = headBarsOf(role, data, now);
        const selected = role.id === selectedRoleId;
        return {
          key: `wanderer-${role.id}`,
          x: spot.x,
          y: spot.y,
          node: (
            <div
              className={
                'relative flex cursor-pointer flex-col items-center' +
                (selected ? ' rpg-selected-mark' : '')
              }
              title={role.name}
              onClick={(e) => {
                e.stopPropagation();
                setSelectedPeerId(null);
                setSelectedRoleId((cur) => (cur === role.id ? null : role.id));
              }}
            >
              <SpriteHeadBars bars={bars} />
              <CharacterSprite
                archetype={role.archetype}
                status="idle"
                size={0.75}
                gender={role.gender}
                appearanceSeed={role.appearanceSeed}
              />
              <span
                className={
                  'whitespace-nowrap rounded-sm px-1 text-[9px] ' +
                  (selected ? 'bg-[#4ec9b0]/25 text-[#4ec9b0]' : 'bg-[var(--w-surface-1)]/70 text-[var(--w-text-dim)]')
                }
              >
                {role.name}
              </span>
            </div>
          ),
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data.roles, data.sessionById, data.statuses, data.runs, selectedRoleId],
  );

  // G5 联机席位（只摆有数据：无在线对端 = 客席区整块不出现）：
  //  席位排 = 对等上帝（机器）；来访 NPC 排 = 对端真在跑的会话（只读），
  //  NPC 状态徽章重放对端回合忙态（turnOpen → battle 帧）。
  const peerSeats = useMemo(() => peerSeatRowsOf(peers), [peers]);
  const visitorRows = useMemo(() => visitorRowsOf(peers, peerViews), [peers, peerViews]);
  const campSprites = useMemo(() => {
    if (peerSeats.length === 0 && visitorRows.length === 0) return [];
    const nodes: Array<{ key: string; x: number; y: number; node: React.ReactNode }> = [];
    for (const seat of peerSeats) {
      const spot = peerGodSeatSpot(seat.spotIndex)!;
      // 对等上帝 = 另一台机的上帝：其外貌种子在本机读不到，按 peer id 派生
      //  确定性外貌（刷新不变，不蹭本机上帝的脸）。
      const seed = spriteSeedOf(seat.peer.id);
      nodes.push({
        key: `peer-seat-${seat.peer.id}`,
        x: spot.x,
        y: spot.y,
        node: (
          <div
            className="flex cursor-pointer flex-col items-center"
            title={t('rpg.peerGodSeat', { name: seat.peer.name })}
            onClick={(e) => {
              e.stopPropagation();
              setSelectedRoleId(null);
              setSelectedPeerId(seat.peer.id);
            }}
          >
            <CharacterSprite
              archetype={null}
              status="idle"
              size={0.75}
              god
              bar="ok"
              gender={seed % 2 ? 'female' : 'male'}
              appearanceSeed={seed}
            />
            <span className="flex items-center gap-1 rounded-sm bg-[var(--w-surface-1)]/70 px-1 text-[9px] text-[var(--w-text-dim)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#4ec9b0]" />
              {seat.peer.name}
            </span>
          </div>
        ),
      });
    }
    for (const v of visitorRows) {
      const spot = visitorNpcSpot(v.spotIndex)!;
      nodes.push({
        key: `visitor-${v.peer.id}-${v.sessionId}`,
        x: spot.x,
        y: spot.y,
        node: (
          <div
            className="flex cursor-pointer flex-col items-center opacity-95"
            title={`${v.peer.name} · ${visitorLabelOf(v)}`}
            onClick={(e) => {
              e.stopPropagation();
              setSelectedRoleId(null);
              setSelectedPeerId(v.peer.id);
            }}
          >
            <CharacterSprite
              archetype="适配"
              status={v.turnOpen ? 'battle' : 'idle'}
              size={0.75}
              bar="ok"
              gender={spriteSeedOf(v.sessionId) % 2 ? 'female' : 'male'}
              appearanceSeed={spriteSeedOf(v.sessionId)}
            />
            <span className="whitespace-nowrap rounded-sm bg-[var(--w-surface-1)]/70 px-1 text-[9px] text-[var(--w-text-dim)]">
              {visitorLabelOf(v)}
            </span>
          </div>
        ),
      });
    }
    return nodes;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerSeats, visitorRows]);
  const selectedPeer = useMemo(
    () => peers.find((p) => p.id === selectedPeerId) ?? null,
    [peers, selectedPeerId],
  );

  // ④ 最近回合摘要：该角色项目下最近 runs（≤3 行，真实账派生）。
  const recentRuns = useMemo(() => {
    if (!selectedRole) return [];
    return (data.runs ?? [])
      .filter((r) => r.projectId === selectedRole.projectId)
      .slice(0, 3)
      .map((r) => `${r.status === 'failed' ? '✕' : r.status === 'done' ? '✓' : '▶'} #${r.id} ${r.orchestrationName}`);
  }, [selectedRole, data.runs]);
  const behavior = recentRuns[0] != null ? t('rpg.behaviorLastRun', { name: recentRuns[0] }) : null;
  const statusLabel = useMemo(() => {
    if (!selectedRole) return '';
    const row = latestSessionOf(selectedRole.projectId, data.sessionById);
    const st = row ? (data.statuses.get(row.sessionId) ?? 'open') : 'open';
    return st === 'running' || st === 'compacting'
      ? t('rpg.statusBattle')
      : st === 'failed'
        ? t('rpg.statusDefeated')
        : t('rpg.statusIdle');
  }, [selectedRole, data.sessionById, data.statuses, t]);
  const progress = useQuery({
    queryKey: ['rpg-progress', selectedRoleId],
    queryFn: () => api.progressOf(selectedRoleId!),
    enabled: selectedRoleId != null,
    staleTime: 15_000,
  });

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <PixelScene
        map={WORLD_MAP}
        hotspots={hotspots}
        onHotspot={onHotspot}
        onEmptyClick={() => {
          setSelectedRoleId(null);
          setSelectedPeerId(null);
        }}
        sprites={[...roleSprites.filter((s): s is NonNullable<typeof s> => s != null), ...campSprites]}
        godPosProbe={godPosRef}
        viewportOverlay={
          /* G2.6 底部字幕：贴视口底（不随镜头/控制带平移）；无选中才摆
              （选中时详情条占位，不叠两行）；常驻上帝条在场时垫高一档。 */
          selectedRoleId == null ? (
            <div className="rpg-hud-anchor pointer-events-none absolute inset-x-0 bottom-14 z-10 flex justify-center">
              <span className="rpg-subtitle text-sm">{t('rpg.worldSubtitle')}</span>
            </div>
          ) : null
        }
        god={
          exitSpawn === undefined
            ? undefined
            : {
                start: exitSpawn?.start ?? WORLD_GOD_SPOT,
                facing: exitSpawn?.facing,
                node: (facing: 'up' | 'down' | 'left' | 'right') => (
                  <div title={t('rpg.godAvatar')}>
                    <GodSprite size={0.75} facing={facing} />
                  </div>
                ),
              }
        }
      >
        {/* G2.6 参考图：项目房 tile 级房体（坡屋顶+窗光+门前小牌+投影），
            seed 派生窗位微差连排不呆板；画在热点之下、label 之上。 */}
        {houseHotspots.map((h, i) => (
          <div
            key={`house-body-${h.id}`}
            className="pointer-events-none absolute"
            style={{ left: h.x * TILE_PX, top: h.y * TILE_PX, width: HOUSE_TILES * TILE_PX, height: HOUSE_TILES * TILE_PX, zIndex: (h.y + HOUSE_TILES - 1) * 2 + 1 }}
            aria-hidden
          >
            <HouseTile seed={i} sprites={tileSprites} />
          </div>
        ))}
        {hotspots.map((h) => (
          <span
            key={`label-${h.id}`}
            className="pointer-events-none absolute whitespace-nowrap text-[9px] text-[rgba(242,237,228,0.5)] [text-shadow:0_1px_2px_rgba(0,0,0,0.8)]"
            style={{ left: h.x * TILE_PX, top: h.y * TILE_PX - 14 }}
          >
            {t(h.labelKey as 'rpg.doorExit')}
          </span>
        ))}
        {/* G2.6 灵田灵气：修炼点四周低亮度青色发光（克制的呼吸，参考图 A 灵气感）。 */}
        <div
          className="rpg-aura pointer-events-none"
          style={{
            left: (TRAINING_HOTSPOT.x - 1) * TILE_PX,
            top: (TRAINING_HOTSPOT.y - 1) * TILE_PX,
            width: (TRAINING_HOTSPOT.w + 2) * TILE_PX,
            height: (TRAINING_HOTSPOT.h + 2) * TILE_PX,
          }}
        />
        {/* G5 客席区铭牌（只摆有数据：一个席位/来访都没有 = 不渲染） */}
        {campSprites.length > 0 && (
          <span
            className="pointer-events-none absolute whitespace-nowrap text-[11px] text-[var(--w-text-dim)]"
            style={{ left: 13 * TILE_PX, top: 4 * TILE_PX - 12 }}
          >
            {t('rpg.peerGuestZone')}
          </span>
        )}
      </PixelScene>
      {activeProjects.length === 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-10 flex justify-center">
          <span className="rounded bg-[var(--w-surface-1)]/85 px-3 py-1 text-xs text-[var(--w-text-dim)]">
            {t('rpg.worldNoProjects')}
          </span>
        </div>
      )}
      {trainingOpen && data.roles != null && (
        <div className="rpg-overlay-surface absolute inset-x-2 bottom-2 z-20 max-h-[70%] overflow-auto rounded-lg border border-[var(--w-border)] p-3 shadow-xl sm:inset-x-auto sm:right-2 sm:w-[480px]">
          <TrainingPanel roles={data.roles} onClose={() => setTrainingOpen(false)} />
        </div>
      )}
      {/* G2.6 五区详情 HUD（选中真实角色才摆；派生不出的区不摆） */}
      {selectedRole != null && (
        <DetailHud
          role={selectedRole}
          statusLabel={statusLabel}
          behavior={behavior}
          progress={progress.data?.progress ?? null}
          recentRuns={recentRuns}
          compact={coarse}
          onClose={() => setSelectedRoleId(null)}
        />
      )}
      {/* G5 客席只读详情条（对等上帝席 / 来访 NPC 选中才摆；写操作永远落本机） */}
      {selectedPeer != null && (
        <PeerSeatBar
          peer={selectedPeer}
          view={selectedPeerId != null ? peerViews.get(selectedPeerId) ?? null : null}
          onClose={() => setSelectedPeerId(null)}
        />
      )}
      {/* 底部常驻上帝条（G2.6 收尾裁决：详情 HUD 常驻，不点选也有底座）——
          无选中才摆；角色/客席选中时由对应详情条占位。不造假数据：上帝没有
          六维/修为账，只摆化身 + 指引。 */}
      {selectedRole == null && selectedPeer == null && <GodHudStrip />}
    </div>
  );
}
