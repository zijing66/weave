import { TERMINAL_LOCATOR_ENV } from '@weavecode/core';
import {
  MAX_PANES_PER_SCREEN,
  countWindowsByDir,
  hideSpawnedWeztermWindow,
  listAttachTargets,
  maximizeWeztermWindow,
  openInWezterm,
  parseAttachTargetId,
  parseWeztermPanes,
  planWeztermGrid,
  runInWezterm,
  weztermMuxKey,
  weztermPaneFromEnv,
  sessionScreensFromEnvs,
  weztermSpawnAndSend,
  type AttachTarget,
  type SessionTerminal,
} from './wezterm-mux.js';
import {
  weztermCli,
  weztermLiveMuxes,
  weztermLiveMuxesCached,
  weztermMuxForId,
  weztermSocketPathDead,
  weztermStepError,
  SLOW_ACTION_TIMEOUT_MS,
} from './wezterm-probe.js';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START, throughCmd } from './shared.js';
import {
  TerminalBackend,
  chunkByUtf8Bytes,
  hasPasteMarkers,
  type LaunchOrigin,
  type PromptPaneTarget,
  type TerminalLaunch,
} from './backend.js';
import { WeztermWindowVisibility } from './wezterm-visibility.js';

/** 单枪原文上限（走 argv，命令行上限 ~32k）；按字节切，中文一字三字节。 */
const WEZTERM_PROMPT_CHUNK_BYTES = 16_384;

/**
 * send-text 超时自动补一枪（实测 5s 超时偶发命中：mux IPC 停顿可达秒级甚至几十秒、
 * 空闲 pane 也中——首枪超时通常只是连接没建起来、文本没写进去，重发不会重复注入；
 * rc≠0 不重试，那是明确的失败语义，交给上层报错）。
 */
async function retryOnTimeout(
  fire: () => ReturnType<typeof weztermCli>,
): Promise<ReturnType<typeof weztermCli>> {
  const first = await fire();
  if (first?.timedOut !== true) return first;
  return fire();
}

/**
 * wezterm 后端：唯一满能力后端（枚举/附加/唤出/注入/读屏/关 pane 全有）。
 * run 走 mux 通道（legacy `start -- PROG` 绕过 default_prog，且 mux 在时会挂死
 * 出无窗僵尸而 trySpawn 假成功）；窗口/pane 反查走 `cli list`；prompt 文本走
 * send-text。
 */
export class WeztermBackend extends TerminalBackend {
  private readonly visibility: WeztermWindowVisibility;

  constructor(platform: NodeJS.Platform) {
    super('wezterm', true, platform, true);
    this.visibility = new WeztermWindowVisibility(platform);
  }

  candidates(dir: string, run?: string[]): TerminalLaunch[] {
    // `start` opens the GUI (or a new window in an existing one) and `--cwd`
    // applies to the first program it spawns. Cross-platform.
    return [
      {
        command: 'wezterm',
        args: ['start', '--cwd', dir, ...(throughCmd(run, this.platform === 'win32') ?? [])],
      },
    ];
  }

  /**
   * 开终端（不带命令）：有活实例 → 在实例里开新窗口落子（与会话列表的新终端
   * 同一条 mux 通道）；一个活实例都没有 → 回落 legacy `start` 起新 GUI（第一台
   * 终端总得有人开）。**不能只靠 `start`**：Windows 上它恒起一个新 GUI 进程、
   * 不并进已开实例（实测 `WEZTERM_UNIX_SOCKET` 指着活实例也照样新起），那是
   * 另一套窗口/实例，跟用户日常那个 wezterm 不是一回事。
   */
  override async open(dir: string): Promise<void> {
    const paneId = await openInWezterm(dir);
    if (paneId !== null) {
      const { muxes } = await weztermLiveMuxes(true);
      const mux = muxes[0];
      if (mux && this.platform === 'win32') await maximizeWeztermWindow(mux.socket, paneId);
      return;
    }
    await super.open(dir);
  }

  /**
   * 带命令开终端：有活实例 → mux 落子；**一个活实例都没有 → 回落 legacy `start`**
   * （与 `open` 同一条回落）——那是「用户此刻还没开 wezterm」的常态，不是错误：
   * `start --cwd dir <cmd>` 起新 GUI 并把命令跑在里面。原先这里一律 400
   * 「wezterm mux undiscoverable — is wezterm running?」，用户点「打开终端」得到的
   * 却是一条报错;「`start` 在 mux 在时会挂死出无窗僵尸」那条只对活实例成立。
   */
  override async run(dir: string, argv: string[]): Promise<LaunchOrigin | null> {
    const origin = await runInWezterm(dir, argv);
    if (origin) return origin;
    return super.run(dir, argv);
  }

  override async countWindows(dirs: readonly string[]): Promise<Map<string, number>> {
    if (dirs.length === 0) return new Map();
    const { muxes } = await weztermLiveMuxesCached();
    if (muxes.length === 0) return new Map(dirs.map((dir) => [dir, 0]));
    return countWindowsByDir(
      dirs,
      muxes.flatMap((mux) =>
        mux.panes.map((pane) => ({
          muxKey: mux.socket,
          windowId: pane.windowId,
          tabId: pane.tabId,
          cwd: pane.cwd,
        })),
      ),
    );
  }

  override listTargets(dir: string, includeForeign = false, realtime = true): Promise<AttachTarget[]> {
    return listAttachTargets(dir, this.platform, includeForeign, realtime);
  }

  override runAt(dir: string, argv: string[], targetId: string): Promise<LaunchOrigin | null> {
    return runInWeztermAt(dir, argv, targetId, this.platform);
  }

  override focusTarget(_dir: string, targetId: string): Promise<void> {
    return this.visibility.focusTarget(targetId);
  }

  override setTargetVisibility(
    _dir: string,
    targetId: string,
    visibility: 'hide' | 'show',
  ): Promise<{ visibility: 'visible' | 'hidden' }> {
    return this.visibility.setTargetVisibility(targetId, visibility);
  }

  override targetVisibility(_dir: string, targetId: string): Promise<'visible' | 'hidden' | null> {
    return this.visibility.targetVisibility(targetId);
  }

  /** 自动隐藏精确通道（win32）：spawn 差集认出的 HWND 直打，不读标题。 */
  override hideSpawnedWindow(dir: string): Promise<boolean> {
    if (this.platform !== 'win32') return Promise.resolve(false);
    return hideSpawnedWeztermWindow(dir);
  }

  /** prompt 层②：跨 mux 摊平全部 pane（实时枚举——落点决策必须看实时世界）。 */
  override async listPromptPanes(): Promise<PromptPaneTarget[]> {
    const { muxes } = await weztermLiveMuxes();
    return muxes.flatMap((mux) =>
      mux.panes.map((p) => ({
        id: `${weztermMuxKey(mux.socket)}:${p.paneId}`,
        title: p.title,
        cwd: p.cwd,
      })),
    );
  }

  /**
   * 层② 定位（hook 旁路上报的 pane env → prompt pane id）：pane 号 + mux socket
   * 归位到该实例的活动 pane。**含存在性校验**——socket 对不上活 mux、pane 已不在
   * 一律 null（调用方回落标题+cwd 启发式，宁可少答也不往别人的 pane 打键）。
   */
  override async locatePane(env: Record<string, string>): Promise<string | null> {
    // 两个定位键缺任一即判「不是 wezterm 会话」：先判再枚举，省一轮 spawn
    // （判据与 weztermPaneFromEnv 同一条件，只是挪到枚举之前）。
    const [paneKey, socketKey] = TERMINAL_LOCATOR_ENV.wezterm;
    const socket = env[socketKey];
    if (!env[paneKey] || !socket) return null;
    // 死实例（GUI pid 没了 = 路径永久失效）直接判不中，交调用方回落标题+cwd——
    // force 探死 socket 是白等一枪 5s 超时（mux 迟滞窗里回落也被拖住，409 成因）。
    if (weztermSocketPathDead(socket)) return null;
    // 只探会话自己上报的那个 socket（绕过探活闸）：投递路径已知目标，全量扫一遍
    // both slow and cooled-down gates can misfire as "pane not found".
    const { muxes } = await weztermLiveMuxes(true, socket);
    return weztermPaneFromEnv(env, muxes, this.platform);
  }

  /** 本后端的 pane id 表示法 = `<mux 短哈希>:<paneId>`（见 parsePromptPaneId）。 */
  override ownsPaneId(paneId: string): boolean {
    return parsePromptPaneId(paneId) !== null;
  }

  /** 目标 id（attach 形三段 `<mux>:<win>:<tab>`）归本后端；与 prompt 两段形分家。 */
  override ownsTargetId(targetId: string): boolean {
    return parseAttachTargetId(targetId) !== null;
  }

  /**
   * 会话 → 可见屏幕（会话列表分块）：与 locatePane 同一份旁路 env，但**吃 10s
   * 探活缓存**——分组是展示面，滞后十秒无感，而它由计数探活同一轮触发（共用一次
   * `cli list`），不为此多 spawn。
   */
  override async locateScreens(
    envs: Record<string, Record<string, string>>,
  ): Promise<Record<string, SessionTerminal | null>> {
    if (Object.keys(envs).length === 0) return {};
    const { muxes, candidates } = await weztermLiveMuxesCached();
    return sessionScreensFromEnvs(envs, muxes, candidates, this.platform);
  }

  /**
   * prompt 层② 注入（spike 字节级实测配方）：bracketed paste 打原文（内含
   * CR 是字面内容、不会被终端解释提交）→ `--no-paste` 补一记 CR 提交。mux
   * 实时重枚举定位，目标没了 throw（消息转可见失败，不静默丢）。
   *
   * 原文走 argv（命令行上限 ~32k），超长自己分段：手工补 paste 起止标记、
   * 8 段一枪逐段 `--no-paste` 发（直写 pty 不经 paste 包装、序列天然保序）。
   * 宿主看到的仍是一次粘贴（折叠成 paste 块）。任何一枪失败立即抛——半截
   * 正文进输入框比失败更糟。
   */
  override async sendPromptText(paneId: string, text: string): Promise<void> {
    const parsed = parsePromptPaneId(paneId);
    if (!parsed) throw new Error(`Invalid prompt pane "${paneId}"`);
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) throw new Error('wezterm instance is gone — cannot deliver prompt');
    const pane = String(parsed.paneId);
    const send = async (payload: string, noPaste: boolean) => {
      const args = ['cli', 'send-text', '--pane-id', pane, ...(noPaste ? ['--no-paste'] : []), payload];
      const r = await retryOnTimeout(() => weztermCli(args, mux.socket));
      if (!r?.ok) {
        const shown = ['cli', 'send-text', '--pane-id', pane, ...(noPaste ? ['--no-paste'] : []), '<prompt text>'];
        throw new Error(weztermStepError(shown, mux.socket, r));
      }
    };
    if (text) {
      if (!hasPasteMarkers(text) && Buffer.byteLength(text, 'utf8') > WEZTERM_PROMPT_CHUNK_BYTES) {
        await send(BRACKETED_PASTE_START, true);
        for (const chunk of chunkByUtf8Bytes(text, WEZTERM_PROMPT_CHUNK_BYTES)) {
          await send(chunk, true);
        }
        await send(BRACKETED_PASTE_END, true);
      } else {
        // 整段交给 wezterm 自己包 paste（标记落在正文里时也只有这一条路，见 hasPasteMarkers）
        await send(text, false);
      }
    }
    await send('\r', true);
  }

  /**
   * 裸键序进 pty（阻塞问答作答 / 会话中断的 ESC 共用这一条通道）：`--no-paste`
   * 绕过 bracketed paste，CR 字节即回车键、ESC 即中断。mux 定位口径与
   * sendPromptText 同。
   */
  override async sendKeys(paneId: string, keys: string): Promise<void> {
    const parsed = parsePromptPaneId(paneId);
    if (!parsed) throw new Error(`Invalid prompt pane "${paneId}"`);
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) throw new Error('wezterm instance is gone — cannot send keys to the pane');
    const pane = String(parsed.paneId);
    const sent = await retryOnTimeout(() =>
      weztermCli(['cli', 'send-text', '--pane-id', pane, '--no-paste', keys], mux.socket),
    );
    if (!sent?.ok) {
      throw new Error(
        weztermStepError(['cli', 'send-text', '--pane-id', pane, '--no-paste', '<keys>'], mux.socket, sent),
      );
    }
  }

  /**
   * 关 pane（`wezterm cli kill-pane`）：宿主随 pane 一起退出——这就是「退出会话」
   * 的远程等价（harness 没有「请退出」这种信号，pane 没了它就没了）。mux 定位口径
   * 与 sendKeys 同；目标没了 throw，不静默假装关掉了。
   * 超时 ≠ 失败（mux 迟滞实测可拖到分钟级、pane 早已关掉）：超时后复查一次枚举，
   * pane 真不在了按成功收；还在 = 真失败，如实 throw。
   */
  override async closePane(paneId: string): Promise<void> {
    const parsed = parsePromptPaneId(paneId);
    if (!parsed) throw new Error(`Invalid prompt pane "${paneId}"`);
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) throw new Error('wezterm instance is gone — cannot close the pane');
    const pane = String(parsed.paneId);
    const args = ['cli', 'kill-pane', '--pane-id', pane];
    const killed = await weztermCli(args, mux.socket, SLOW_ACTION_TIMEOUT_MS);
    if (killed?.ok) return;
    if (killed?.timedOut) {
      const listed = await weztermCli(['cli', 'list', '--format', 'json'], mux.socket);
      const still = parseWeztermPanes(listed?.ok ? listed.out : null).some(
        (p) => String(p.paneId) === pane,
      );
      if (listed?.ok && !still) return; // pane 已没了 = 关成了（回执被迟滞截断）
    }
    throw new Error(weztermStepError(args, mux.socket, killed, SLOW_ACTION_TIMEOUT_MS));
  }

  /** 读 pane 可视屏（`cli get-text`）：mux 定位口径与 sendKeys 同；失败 null（不猜）。 */
  override async getPaneText(paneId: string): Promise<string | null> {
    const parsed = parsePromptPaneId(paneId);
    if (!parsed) return null;
    const mux = await weztermMuxForId(parsed.muxKey);
    if (!mux) return null;
    const got = await weztermCli(
      ['cli', 'get-text', '--pane-id', String(parsed.paneId)],
      mux.socket,
    );
    return got?.ok ? got.out : null;
  }
}

/**
 * 定点附加（用户在会话终端弹窗里选的 tab）：实时重枚举定位目标，目标不在了
 * 就 throw——让前端报「该终端已关闭，请重选」，绝不静默换到别处（换了就是
 * 「我点了 A，命令进了 B」）；已长满同样明确拒绝（**不擅自另开窗口**，那也是
 * 换地方），前端同一事实置灰，用户自己决定开新终端还是挑别的。
 */
export async function runInWeztermAt(
  dir: string,
  argv: string[],
  targetId: string,
  platform: NodeJS.Platform = process.platform,
): Promise<LaunchOrigin | null> {
  const parsed = parseAttachTargetId(targetId);
  if (!parsed) throw new Error(`Invalid terminal target "${targetId}"`);
  const { muxes } = await weztermLiveMuxes();
  const mux = muxes.find((m) => weztermMuxKey(m.socket) === parsed.muxKey);
  if (!mux) throw new Error('wezterm instance is gone — pick a terminal again');
  const tabPanes = mux.panes.filter(
    (p) => p.windowId === parsed.windowId && p.tabId === parsed.tabId,
  );
  if (tabPanes.length === 0) throw new Error('terminal tab is gone — pick a terminal again');
  if (tabPanes.length >= MAX_PANES_PER_SCREEN) {
    throw new Error(
      `terminal is full (${MAX_PANES_PER_SCREEN} panes) — pick another terminal or open a new one`,
    );
  }
  return weztermSpawnAndSend(mux.socket, dir, argv, planWeztermGrid(tabPanes), mux.workspace, platform);
}

/** prompt pane id ↔ (mux, paneId) 解码；坏 id → null。 */
export function parsePromptPaneId(id: string): { muxKey: string; paneId: number } | null {
  const m = /^([0-9a-f]{8}):(\d+)$/.exec(id);
  if (!m) return null;
  return { muxKey: m[1]!, paneId: Number(m[2]) };
}
