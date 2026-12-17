import { getTerminalVisLedgerPath } from '../../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../../db/json-ledger.js';
import {
  parseAttachTargetId,
  weztermMuxKey,
} from './wezterm-panes.js';
import {
  weztermCli,
  weztermGuiPidOf,
  weztermLiveMuxesCached,
  weztermMuxForId,
  weztermStepError,
  SLOW_ACTION_TIMEOUT_MS,
  type WeztermMux,
} from './wezterm-probe.js';
import {
  matchWindowsToMuxIds,
  normTitle,
  winListOwnedWindows,
  winRaiseOnce,
  winRaiseTerminalWindow,
  winSetVisibilityByHwnd,
  winWindowVisibility,
} from './win-raise.js';

/** 可见性账面读盘（坏值/缺文件 = 空账；key = `<muxKey>:<windowId>`，windowId 从
 *  0 起编号——历史版的纯数字 key（跨实例互染）读不匹配即弃，靠重探重建）。 */
function loadVisLedger(): Map<string, 'visible' | 'hidden'> {
  const out = new Map<string, 'visible' | 'hidden'>();
  const raw = readJsonLedger<Record<string, unknown>>(getTerminalVisLedgerPath());
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const m = /^([0-9a-f]{8}):(\d+)$/.exec(k);
      if (m && (v === 'visible' || v === 'hidden')) {
        out.set(k, v);
      }
    }
  }
  return out;
}

/**
 * wezterm 窗口可见性服务：持有落盘的可见性账（`<muxKey>:<windowId>` → 上次已知
 * 可见性），负责标题认窗、HWND 消歧与系统级显隐/查询。
 */
export class WeztermWindowVisibility {
  /** `<muxKey>:<windowId>` → 上次已知可见性（切换回包、查询命中都记账）；对称残局
   *  （两窗同题）的互证信号——账面 hidden ↔ 实况隐藏窗。key 带 muxKey：多个 GUI
   *  实例的 windowId 各自从 0 编号，纯数字 key 跨实例互染（旧实例的 hidden 账被
   *  拿去证新实例的窗）。**落盘**（cache 档 JSON，原子写）：daemon 随时重启可恢复，
   *  不留内存孤账。 */
  private readonly visLedger: Map<string, 'visible' | 'hidden'>;

  constructor(private readonly platform: NodeJS.Platform) {
    this.visLedger = loadVisLedger();
  }

  /**
   * 记账即落盘（原子写；失败静默——账是消歧的增强信号，丢了退标题老路）。
   * 顺手淘汰已消失实例的 key：GUI 进程死了它的 windowId 空间整体作废，账面
   * 留着只会随实例换防越滚越多（探活用 light 缓存，不加 spawn）。
   */
  private async noteVisibility(muxKey: string, windowId: number, vis: 'visible' | 'hidden'): Promise<void> {
    const key = `${muxKey}:${windowId}`;
    if (this.visLedger.get(key) !== vis) this.visLedger.set(key, vis);
    try {
      const { muxes } = await weztermLiveMuxesCached();
      if (muxes.length > 0) {
        const live = new Set(muxes.map((m) => weztermMuxKey(m.socket)));
        for (const k of [...this.visLedger.keys()]) {
          if (!live.has(k.slice(0, k.indexOf(':')))) this.visLedger.delete(k);
        }
      }
    } catch {
      // 探活失败不淘汰（宁多勿误删）
    }
    writeJsonLedger(getTerminalVisLedgerPath(), Object.fromEntries(this.visLedger));
  }

  /** 目标 tab 所在 OS 窗口的标题候选：目标 pane 的标题最可信，同窗口其它 pane 次之
   *  （OS 标题可能停在别的 tab 上一次上报的那一帧）。认窗（抬/隐/查）共用一份。 */
  private async windowTitlesOf(
    muxKey: string,
    windowId: number,
    paneId: number,
  ): Promise<string[]> {
    const after = (await weztermMuxForId(muxKey))?.panes ?? [];
    const fresh = after.find((p) => p.paneId === paneId);
    return [fresh?.title, ...after.filter((p) => p.windowId === windowId).map((p) => p.title)]
      .filter((t): t is string => !!t);
  }

  /**
   * 目标 mux windowId → OS 窗口 HWND：标题认窗歧义时的消歧层——guiPid 名下全部
   * 顶层窗与全部 mux 窗的 pane 标题集一一配对（OS 标题 = 活动 pane 标题，故配对
   * 必命中），唯一配对即 HWND。配不出 = null（退标题认窗老路）。
   */
  private async hwndOfWindow(mux: WeztermMux, windowId: number): Promise<number | null> {
    const resolved = await this.hwndAndVisOfWindow(mux, windowId);
    return resolved && 'hwnd' in resolved ? resolved.hwnd : null;
  }

  /**
   * hwndOfWindow 的完整形：配对成功回 `{hwnd}`；配对失败（多窗同题且互证不出）
   * 但**全部候选 OS 窗的实况可见性一致**时回 `{vis}`——答案与具体配对无关（两个
   * 同题 Claude Code 窗同隐同显是常态），按一致值答，不再让可见性查询陪葬于
   * 认窗歧义（实测成因：badge 把 null 当可见计，显隐账对不上）。全不一致 = null。
   */
  private async hwndAndVisOfWindow(
    mux: WeztermMux,
    windowId: number,
  ): Promise<{ hwnd: number } | { vis: 'visible' | 'hidden' } | null> {
    const guiPid = weztermGuiPidOf(mux.socket);
    if (guiPid === null) return null;
    const windows = await winListOwnedWindows(guiPid);
    const byId = new Map<number, readonly string[]>();
    for (const w of new Set(mux.panes.map((p) => p.windowId))) {
      byId.set(
        w,
        mux.panes
          .filter((p) => p.windowId === w)
          .flatMap((p) => [p.title ?? '', p.windowTitle ?? '']),
      );
    }
    // 对称残局的互证：OS 窗实况可见性现查（一次脚本全查完，不加 spawn 轮次）。
    // 只带本 mux 的账（windowId 是实例内编号，别的实例的同号账不参与互证）。
    const muxKey = weztermMuxKey(mux.socket);
    const muxVis = new Map<number, 'visible' | 'hidden'>();
    for (const [k, v] of this.visLedger) {
      const id = Number(k.slice(k.indexOf(':') + 1));
      if (k.startsWith(`${muxKey}:`) && Number.isInteger(id)) muxVis.set(id, v);
    }
    const hwndVis = new Map<number, 'visible' | 'hidden'>();
    if (muxVis.size > 0) {
      for (const w of windows) {
        const r = await winRaiseOnce({ hwnd: w.hwnd, visibility: 'query' }, []);
        const m = /vis\|(visible|hidden)/.exec(r.out);
        if (m) hwndVis.set(w.hwnd, m[1] as 'visible' | 'hidden');
      }
    }
    const pairing = matchWindowsToMuxIds(windows, byId, muxVis, (h) => hwndVis.get(h) ?? null);
    const hwnd = pairing.get(windowId);
    if (hwnd !== undefined) return { hwnd };
    // 配对失败：本窗的候选（标题命中且未被别的 mux 窗认走）实况一致 → 按一致值答。
    const titles = byId.get(windowId);
    if (!titles || titles.length === 0) return null;
    const normed = new Set(titles.map((t) => normTitle(t)));
    const paired = new Set(pairing.values());
    const cands = windows
      .filter((w) => normed.has(normTitle(w.title)) && !paired.has(w.hwnd))
      .map((w) => hwndVis.get(w.hwnd))
      .filter((v): v is 'visible' | 'hidden' => v !== undefined);
    if (cands.length === 0) return null;
    return cands.every((v) => v === cands[0]) ? { vis: cands[0]! } : null;
  }

  /**
   * 系统级隐藏/恢复（SW_HIDE / SW_SHOW）：优先 HWND 直打（标题认窗在多窗同题时
   * 恒歧义——两个 mux 窗的活动 pane 同题是常态），配不出 HWND 退标题认窗老路。
   * hide 前若窗口已最小化，SW_HIDE 照样生效；show 解隐藏同时解最小化。
   */
  async setTargetVisibility(
    targetId: string,
    visibility: 'hide' | 'show',
  ): Promise<{ visibility: 'visible' | 'hidden' }> {
    const parsed = parseAttachTargetId(targetId);
    if (!parsed) throw new Error(`Invalid terminal target "${targetId}"`);
    if (this.platform !== 'win32') {
      throw new Error(`Terminal preset "wezterm" cannot hide or show windows on this platform`);
    }
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) throw new Error('wezterm instance is gone');
    const pane = mux.panes.find(
      (p) => p.windowId === parsed.windowId && p.tabId === parsed.tabId,
    );
    if (!pane) throw new Error('That terminal is gone — reopen the list');
    const guiPid = weztermGuiPidOf(mux.socket) ?? undefined;
    const titles = await this.windowTitlesOf(parsed.muxKey, parsed.windowId, pane.paneId);
    const hwnd = await this.hwndOfWindow(mux, parsed.windowId);
    if (hwnd !== null) {
      await winSetVisibilityByHwnd(hwnd, visibility);
    } else {
      await winRaiseTerminalWindow({ guiPid, titles, visibility });
    }
    // 切换后复读实况（hide 后 IsWindowVisible 即假），不回显意图。
    if (hwnd !== null) {
      const r = await winRaiseOnce({ hwnd, visibility: 'query' }, []);
      const m = /vis\|(visible|hidden)/.exec(r.out);
      if (m) {
        await this.noteVisibility(parsed.muxKey, parsed.windowId, m[1] as 'visible' | 'hidden');
        return { visibility: m[1] as 'visible' | 'hidden' };
      }
    }
    const vis = await winWindowVisibility({ guiPid, titles });
    await this.noteVisibility(
      parsed.muxKey,
      parsed.windowId,
      vis ?? (visibility === 'hide' ? 'hidden' : 'visible'),
    );
    return { visibility: vis ?? (visibility === 'hide' ? 'hidden' : 'visible') };
  }

  async targetVisibility(targetId: string): Promise<'visible' | 'hidden' | null> {
    const parsed = parseAttachTargetId(targetId);
    if (!parsed || this.platform !== 'win32') return null;
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) return null;
    const pane = mux.panes.find(
      (p) => p.windowId === parsed.windowId && p.tabId === parsed.tabId,
    );
    if (!pane) return null;
    // HWND 配对可信时直查（多窗同题时标题认窗恒歧义 → null → 前端不摆态）；
    // 配对失败但候选窗实况一致（同题窗同隐同显）按一致值答，不让查询陪葬于歧义。
    const resolved = await this.hwndAndVisOfWindow(mux, parsed.windowId);
    if (resolved && 'hwnd' in resolved) {
      const r = await winRaiseOnce({ hwnd: resolved.hwnd, visibility: 'query' }, []);
      const m = /vis\|(visible|hidden)/.exec(r.out);
      if (m) {
        await this.noteVisibility(parsed.muxKey, parsed.windowId, m[1] as 'visible' | 'hidden');
        return m[1] as 'visible' | 'hidden';
      }
    }
    if (resolved && 'vis' in resolved) return resolved.vis;
    return winWindowVisibility({
      guiPid: weztermGuiPidOf(mux.socket) ?? undefined,
      titles: await this.windowTitlesOf(parsed.muxKey, parsed.windowId, pane.paneId),
    });
  }

  /** 唤出两步：`activate-pane` 只切 mux 内部的焦点（实测不抬 OS 窗口、不解最小化），
   *  Windows 上还得在那个 GUI 进程的窗口里按标题认出来抬（OS 窗口标题 = 该窗口活动
   *  pane 的标题）。 */
  async focusTarget(targetId: string): Promise<void> {
    const parsed = parseAttachTargetId(targetId);
    if (!parsed) throw new Error(`Invalid terminal target "${targetId}"`);
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) throw new Error('wezterm instance is gone — cannot bring the terminal to the front');
    const pane = mux.panes.find(
      (p) => p.windowId === parsed.windowId && p.tabId === parsed.tabId,
    );
    if (!pane) throw new Error('That terminal is gone — reopen the list');
    const args = ['cli', 'activate-pane', '--pane-id', String(pane.paneId)];
    const res = await weztermCli(args, mux.socket, SLOW_ACTION_TIMEOUT_MS);
    if (!res?.ok) throw new Error(weztermStepError(args, mux.socket, res, SLOW_ACTION_TIMEOUT_MS));
    if (this.platform !== 'win32') return;
    await winRaiseTerminalWindow({
      guiPid: weztermGuiPidOf(mux.socket) ?? undefined,
      titles: await this.windowTitlesOf(parsed.muxKey, parsed.windowId, pane.paneId),
    });
  }
}
