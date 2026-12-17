import type { WeaveServerDeps } from '../../server.js';
import { readDaemonSettings } from '../../settings.js';
import { defaultProjectOpener } from '../../opener.js';

/** 项目配置（projects.meta.storage）：存储目录 + 终端窗口行为。 */
export interface ProjectStorage {
  images?: string | null;
  files?: string | null;
  /** 打开/唤出终端窗口后是否顺手系统级隐藏（SW_HIDE）。未设置 = 默认隐藏。 */
  hideWindow?: boolean;
}

/** hideWindow 判据（唯一出处）：未设置 = 默认隐藏（2026-11-13 用户裁决：默认都开）。 */
export function hideWindowOf(storage: ProjectStorage | undefined): boolean {
  return storage?.hideWindow !== false;
}

/**
 * 项目配置 hideWindow：终端窗口落定后系统级隐藏。「打开终端 / new-session /
 * ensureOpen 自动拉起」三处共用；尽力而为，失败静默。
 *
 * 精确通道优先：spawn 落子时已按 HWND 差集认出新窗（见 hideSpawnedWindow），
 * 直接按 HWND 直打——不读窗口标题。标题认窗的病根是宿主 OSC 持续改写标题
 * （spinner / 会话名），加上 cwd 进 mux 枚举有延迟，固定延迟一枪时常打空或认错
 * 窗，表现为「设置过却没藏」时灵时不灵。差集拿不到（复用窗 / legacy start /
 * 认窗超时）才退老路径：延迟一拍枚举 + 标题认窗。
 */
export function scheduleHideWindow(
  deps: WeaveServerDeps,
  projectId: number,
  cwd: string,
  delayMs = 2500,
  /** MCP 建会话强制隐藏（2026-11-13 用户裁决：批量建会话不刷一排窗）。 */
  force = false,
): void {
  const hideWindow =
    force ||
    hideWindowOf(
      (deps.projects.getMeta(projectId) as { storage?: ProjectStorage } | null)?.storage,
    );
  if (!hideWindow) return;
  void (async () => {
    const opener = deps.opener ?? defaultProjectOpener;
    let settings: Awaited<ReturnType<typeof readDaemonSettings>> | null = null;
    try {
      settings = await readDaemonSettings();
      // 精确通道自带轮询（认窗差集要一拍），命中即藏——比固定延迟更早，闪烁更少
      const hideExact = opener.hideSpawnedWindow ?? defaultProjectOpener.hideSpawnedWindow;
      if (hideExact && (await hideExact(cwd, settings.terminal))) return;
    } catch {
      // 精确通道失败 = 退老路径，不算错
    }
    setTimeout(() => {
      void (async () => {
        try {
          const terminal = (settings ?? (await readDaemonSettings())).terminal;
          const list = opener.listTerminals ?? defaultProjectOpener.listTerminals!;
          const targets = await list(cwd, terminal);
          const setVis = opener.setTerminalVisibility ?? defaultProjectOpener.setTerminalVisibility;
          if (targets[0] && setVis) {
            await setVis(cwd, targets[0].id, 'hide', terminal);
          }
        } catch {
          // 尽力而为：藏不成就保持可见
        }
      })();
    }, delayMs);
  })();
}
