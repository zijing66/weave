/**
 * rewind 面
 */

/** 一次对话回退（宿主 rewind）：退掉的区间 = `[boundaryAt, at)`。 */
export interface RewindMark {
  /**
   * 回退后第一条新 prompt 的时刻（ISO，**不含**）——该时刻起是新分支，
   * 晚于它的气泡不属于被退掉的那段。
   */
  at: string;
  /**
   * 被退掉的第一条 prompt 的时刻（ISO，**含**）；null = 从会话开头退起。
   */
  boundaryAt: string | null;
}

/** 确认屏上的一个选项（宿主真实渲染的那份；weave 不自己编档位）。 */
export interface RewindPickerOption {
  /** 屏上原样的选项文案（`Restore conversation` / `Summarize from here` …）。 */
  label: string;
  /** 宿主此刻把焦点放在这一项上。 */
  selected: boolean;
  /** 「什么都不做」那一项（`Never mind`）：等于取消，前端不摆。 */
  cancel: boolean;
}

/** 回退面板里的一条（索引是**列表绝对索引**，含被窗口裁掉的条目）。 */
export interface RewindPickerItem {
  index: number;
  /** 可回退到的消息原文；null = 不是消息行（`(current)` / 前会话行 / 认不出的行）。 */
  text: string | null;
  /** 焦点指针落在这条上（屏上可读；选完先核对再回车）。 */
  focused: boolean;
}

/** 回退面板当前一屏（可视窗口）。 */
export interface RewindPickerView {
  items: RewindPickerItem[];
  /** 窗口上方被裁掉的条数（屏上 `↑ N more`）。 */
  moreAbove: number;
  /** 窗口下方被裁掉的条数。 */
  moreBelow: number;
  /**
   * 列表里有没有「前会话行」（`/resume … (previous session)`，`--resume` 首屏才有）。
   * 它不属于当前转录 ⇒ 该行没法用转录对账，调用方据此回落读屏数据。
   */
  previousSession: boolean;
}

/**
 * `/rewind` 交互面板的宿主文法：怎么开、屏上长什么样、键怎么打。
 * 面板是宿主 TUI 的模态界面，weave 只能读屏 + 打键——故「屏文」「键字节」
 * 都是 harness 知识，server 只跑「打开 → 读屏 → 按索引打键 → 在宿主给的选项里选一项」的循环。
 */
export interface RewindPickerSpec {
  /** 唤醒面板的命令原文（server 经层② 打进输入框并提交）。 */
  openCommand: string;
  /**
   * 「面板此刻开着」的屏上锚（开面板失败时用它区分「面板开着但不认识」与「命令没生效」）。
   * 用面板标题这类**转录里不会出现**的行，别拿头行句子——那半句在对话正文里也有。
   */
  listHeader: RegExp;
  /** 解析列表屏；不是列表屏 → null。 */
  parseList(screen: string): RewindPickerView | null;
  /**
   * 确认屏的选项表（宿主渲染的编号行 + `❯` 焦点）；不是确认屏 → null。
   * **选项只能从屏上读**：同一会话不同消息能退的东西不一样（有的消息挂了文件改动、
   * 有的没有），列表头猜不出来。
   */
  parseConfirm(screen: string): RewindPickerOption[] | null;
  /** 确认屏里回显的「被选中那条消息」原文（核对落点；取不到 → null）。 */
  confirmPrompt?(screen: string): string | null;
  /** 屏上输入框里未发送的内容（`''` = 空，读不到 = null）——命令只能从空输入框敲。 */
  pendingInputOf?(screen: string): string | null;
  /** 屏上有没有「正在跑回合」的证据（此时敲命令会被当普通消息排队）。 */
  busyOf?(screen: string): boolean;
  /** 面板开着但没有任何可回退点（空面板也是面板：要按 Esc 关掉，不能当没开）。 */
  emptyOf?(screen: string): boolean;
  /** 键字节（含 Kitty 键盘协议编码；`clearInput` = 清空当前输入行的控制字节）。 */
  keys: { up: string; down: string; accept: string; cancel: string; clearInput: string };
}

/**
 * 对话回退面：宿主的 rewind（claude = Esc Esc / `/rewind`，退回代码与/或对话）
 * 在转录里留下的痕迹归 harness 解析，server 只把「哪些气泡被回退了」交给前端
 * 置灰展示。缺这个槽 = 该 harness 的回退不可观测（前端不摆「已回退」标记）。
 */
export interface RewindSurface {
  /**
   * 该会话的全部回退（时间序）；读不到（无转录 / 路径未知 / 半路出错）→
   * null（不猜）。没有回退 = 空数组。
   */
  sessionRewinds(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<RewindMark[] | null>;
  /** 回退面板文法；缺位 = 该 harness 的回退只能人工在 TUI 里做（前端不摆入口）。 */
  picker?: RewindPickerSpec;
  /**
   * **当前分支**上可回退的用户 prompt（转录驱动，列表内容与索引的唯一真源）。
   * 顺序 = 宿主面板顺序（旧→新），`index` = 面板列表绝对索引（`(current)` 不在此列）。
   * 读不到 / 轮次表有缺档 → null（调用方回落读屏，并把结果当不可信）。
   */
  sessionRewindPoints?(req: {
    sessionId: string;
    transcriptPath: string | null;
  }): Promise<RewindPoint[] | null>;
  /**
   * 执行回退（无面板通道：回退点带执行键时 server 直接调，不走读屏打键）。
   * codex = app-server `thread/revert`（只裁持久对话历史、不回退本地文件）；
   * claude = `claude --bg --resume <id> --resume-session-at <uuid>`（原地回退保
   * 原 id、上下文回退不裁转录，新回合的 parentUuid 链回指 = TUI rewind 同构痕迹；
   * 只做会话回退，无 code 档——文件回退仍走 `picker` 面板）。
   * 缺位 = 该 harness 只能走 `picker` 面板驱动。失败抛错（调用方如实回报，
   * 回退不可逆、绝不静默半途）。
   */
  revert?(req: { sessionId: string; point: RewindPoint }): Promise<void>;
}

/** 一个可回退点（面板里的一行消息）。 */
export interface RewindPoint {
  /** 面板列表绝对索引（0-based，与宿主 `(current)` 之前的位置一致）。 */
  index: number;
  /** 该条用户 prompt 的全文（屏上只会按宽度截断显示）。 */
  text: string;
  /** 转录时刻（ISO）。 */
  at: string;
  /**
   * 执行键（`revert` 直退通道的入参）。形状归 harness——codex = rollout 的
   * turn_id，claude = 转录链行的消息 uuid（宿主 `--resume-session-at` 吃它）；
   * server/web 当不透明字符串、从不反解。
   */
  turnId?: string;
}
