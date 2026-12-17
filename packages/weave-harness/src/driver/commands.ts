/**
 * commands / provision 面
 */

import type { Harness } from '@weavecode/core';

/**
 * 聊天窗口 `/` 提示里的一条命令：内建命令来自宿主（版本快照，随升级复核），
 * 其余按目录现扫（自定义命令 / skill / 插件 skill）。
 */
export interface HarnessCommand {
  /** 不含触发符；插件/skill 命令带 `<plugin>:<skill>` 形态。 */
  name: string;
  /** 一句话说明（skill 取 SKILL.md frontmatter）。 */
  description: string;
  /** 参数提示（形如 `<model>` / `<file>`）；没有参数就省略。 */
  argsHint?: string;
  source: 'builtin' | 'command' | 'skill' | 'plugin';
  /** 触发符：缺省 `/`；codex 的 skill 是 `$name`。前端按它展示与插胶囊。 */
  sigil?: '/' | '$';
  /**
   * 宿主能不能在**句子中间**（前后空白）认出这条命令：claude 的 skill / 插件 /
   * 自定义命令走 mention 扫描可以，内建只在整条输入开头分派；codex 只有
   * `$skill` 是 mention（且无前置边界），`/` 命令一律只在开头。缺省 = 只在
   * 开头可用——前端据此决定句中敲触发符时菜单还弹不弹、气泡还认不认。
   */
  inline?: boolean;
}

/**
 * 输入框里的一种「命令形态」：宿主自己执行、**不当作一条 prompt 提交**的敲法。
 * 触发符归 harness（claude = `/` 斜杠命令与 `!` bash 模式，codex = `/` 命令），
 * 投递闸据此走命令的短回执窗口（这类输入多半不发 prompt 提交事件），前端据此
 * 给输入框上色（颜色是渲染层的事，这里只答形态）。
 */
export interface CommandInputMode {
  /** 形态。`bash` = 宿主本地 shell 模式（claude 输入框在此时变品红）。 */
  readonly kind: 'slash' | 'bash';
  /** 触发符：trim 后以此开头即该形态。 */
  readonly sigil: string;
  /** 触发符后必须紧跟命令名（`/name`）才算；bash 模式是整行命令行，不要求。 */
  readonly named: boolean;
}

/** 这段输入命中哪种命令形态（触发符表归 harness）；null = 普通 prompt。 */
export function commandModeAt(
  text: string,
  modes: readonly CommandInputMode[],
): CommandInputMode | null {
  const t = text.trim();
  for (const mode of modes) {
    if (!t.startsWith(mode.sigil)) continue;
    if (mode.named && !/^[A-Za-z][A-Za-z0-9:_-]*(\s|$)/.test(t.slice(mode.sigil.length))) continue;
    return mode;
  }
  return null;
}

/** 转录里的一条命令执行记录（内建命令不发 hook 事件，只有转录记着）。 */
export interface CommandExecution {
  name: string;
  args: string;
  /** 执行时刻（ISO UTC）。 */
  at: string;
  /** 宿主回显的输出原文；命令没有输出就省略。 */
  output?: string;
  /**
   * 触发符（缺省 `/`）：web 据此拼展示原文（`${sigil}${name} ${args}`）并给气泡
   * 染色——claude 的 bash 模式（`!cmd`）转录记的是 `<bash-input>`，name = 命令行
   * 原文、sigil = `!`，气泡与输入框的 bash 形态同色（品红）。
   */
  sigil?: '/' | '!';
}

/**
 * 命令面：聊天窗口 `/` 的候选清单 + 命令执行的返显。
 * `executions` 答 null = 该 harness 的转录不记命令执行（前端如实说明，不空转）。
 */
export interface CommandsSurface {
  readonly harness: Harness;
  /** 输入框的命令形态表（触发符 + 形态）；空表 = 该 harness 没有命令形态。 */
  readonly inputModes: readonly CommandInputMode[];
  /** 该会话此刻可用的命令（项目级命令按项目路径现扫；`homedir` 缺省 = 本机家目录）。 */
  list(req: { projectPath: string; homedir?: string }): Promise<HarnessCommand[]>;
  /** 转录里的命令执行（时间序）；读不到（无转录 / 路径未知 / 半路出错）→ null（不猜）。 */
  executions(transcriptPath: string | null): Promise<CommandExecution[] | null>;
}

/**
 * 安装形态检查面（init 环境备置消费）：答「这台机器上该 harness 的多副面孔是否
 * 互相打架」。有桌面端 + CLI 双形态的 harness（codex）在此声明冲突判据与修法；
 * 单形态 harness（claude）不补槽——没有冲突可言，调用方按槽缺席跳过。
 */
export interface ProvisionCheck {
  /** 桌面端（GUI app）是否在本机。 */
  desktopApp: boolean;
  /** 共享后台（daemon 包）是否在本机。 */
  daemonPackage: boolean;
  /** 检出的冲突（英文原文，i18n 由调用方包一层）。 */
  warnings: readonly string[];
  /** 每条冲突对应的官方修法命令。 */
  hints: readonly string[];
}

export interface ProvisionSurface {
  readonly harness: Harness;
  /** 多形态冲突检查；缺席 = 单形态无冲突。 */
  check?(bin: string): Promise<ProvisionCheck>;
  /** init 预写文件夹信任；缺席 = 该 harness 无需预写。 */
  prewriteTrust?(projectPath: string): Promise<void>;
}
