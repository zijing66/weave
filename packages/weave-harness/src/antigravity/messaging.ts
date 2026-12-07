import { HARNESS_LIFECYCLE } from '@weavecode/core';
import type { AttachSpec, MessagingSurface } from '../driver.js';
import { ANTIGRAVITY_RESUME } from './resume.js';
import { ANTIGRAVITY_FORK_EXTRACT } from './fork.js';

/**
 * antigravity 的消息能力面（session-orchestration 批 1 范式：**不支持也是面**——
 * 全 null + unsupportedReasons，「为什么置灰」必须可渲染）。通道实测（2026-12-05
 * 二进制取证）：层① 队列/直投/注入全缺席——CLI 子命令无 queue、ACP 方法面
 * `session/prompt` 是唯一输入（无 session/queue / 注入形）；TUI 忙排队
 * （queuedMessages）是进程内手输队列，第三方够不着。可通 = headless 强制回合
 * （层③ 闲投）、终端层② 与 forkExtract。
 */

/**
 * agy 的附件面：只收普通文件——提示词里一条绝对路径，模型自己读。图片实测只能
 * 走终端粘贴（headless 无 --images 形参），v1 不列 image。
 */
const AGY_ATTACH: AttachSpec = {
  kinds: ['file'],
  composePrompt(text, files) {
    const rest = files.filter((f) => !text.includes(f.path));
    if (rest.length === 0) return text;
    const paths = rest.map((f) => f.path).join('\n');
    return text ? `${text}\n\n${paths}` : paths;
  },
};

export const ANTIGRAVITY_MESSAGING: MessagingSurface = {
  harness: 'antigravity',
  discovery: false,
  prompt: null,
  promptInbox: null,
  queuedPrompt: null,
  inject: null,
  headless: ANTIGRAVITY_RESUME,
  // idle 判据同 codex 口径：Stop（正常收尾）+ SessionEnd（退出）；错误收尾不发
  // Stop 的盲区未实测，先按同构登记。
  idleSignals: [...HARNESS_LIFECYCLE.antigravity.close, 'SessionEnd'],
  // hook env 可信：hook 进程生在 weave spawn 的 agy 进程树内，WEAVE_INSTANCE_ID
  // 随树遗传（2026-12-08 本机实测：多实例各报各的 id，与 conversationId 一一对应；
  // 推翻此前照抄 codex 的「共享 daemon 代跑 env 失真」未实测假设——hook 旁路
  // env 直接采，headless title 认领链因此可用）。
  paneEnvSource: 'hook',
  attach: AGY_ATTACH,
  pathRefs: null,
  sideQuestion: null,
  // Ctrl+B 在 agy 是后台化不是中断——梯子少一档（2026-12-05 实测定案）。
  interruptKeys: ['\x1b[27u', '\x1b'],
  forkExtract: ANTIGRAVITY_FORK_EXTRACT,
  unsupportedReasons: {
    discovery:
      'Antigravity has no session registry to enumerate; liveness comes from presence-lock probes (<agyHome>/presence/<id>.lock exclusive hold, 2026-12-07), which only cover sessions with a lock file',
    prompt: 'Antigravity has no native peer-messaging channel; prompts reach it via terminal text injection or headless rounds',
    inject: 'Antigravity has no injection channel; ACP session/prompt is the only programmatic input and it is a full turn',
    pathRefs: 'Antigravity has no path-reference grammar (v1)',
    sideQuestion: 'Antigravity has no side-question channel (v1)',
    watch: 'Antigravity error-ended turns may emit no Stop; those rounds never fire idle/turnEnd (unverified)',
  },
};
