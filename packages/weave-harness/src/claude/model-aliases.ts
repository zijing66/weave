import fs from 'node:fs';
import os from 'node:os';
import { CLAUDE_ASSETS } from './assets.js';

/** 别名 → 真名这一对（`/model` 收别名，跑起来的是真名）。 */
export interface ModelAliasTarget {
  /** 稳定别名（claude 的 default/opus/sonnet/haiku/fable），`/model` 收的就是它。 */
  alias: string;
  /** 该别名此刻真跑的模型 ID；等于 alias = 没被换过名。 */
  actual: string;
  /** 该模型可调的思考强度档位（宿主模型目录声明；缺省 = 全梯子）。 */
  effortLevels?: readonly string[];
  /** 该模型的默认思考强度档位（换模型时宿主落到这一档）。 */
  defaultEffort?: string;
}

/**
 * 别名 → 真名。网关把 claude 的稳定别名换成自家模型 ID（例如 opus→网关 A、
 * sonnet→网关 B），出处 = Claude Code 的 `ANTHROPIC_DEFAULT_<别名>_MODEL`
 * 约定。daemon 是独立进程、未必带着宿主那套 env，故先读 settings.json 的 env 块、
 * 进程 env 兜底；两处都没有就原样回落别名（`/model opus` 仍然认，只是看不出真名）。
 */
export function modelAliasTargets(
  aliases: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): ModelAliasTarget[] {
  const fromSettings = settingsEnvOf(homedir);
  return aliases.map((alias) => {
    const key = `ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`;
    const actual =
      fromSettings[key] ?? fromSettings[`${key}_NAME`] ?? env[key] ?? env[`${key}_NAME`] ?? alias;
    return { alias, actual };
  });
}

/** 换模型落定那一对：切换前跑的、切完跑的（后者才是此刻）。 */
export interface ModelSwitchFact {
  from: string | null;
  to: string;
}

/**
 * 换模型**落定**的那条事件里的真名（`PostModelSwitch.to_model`，附带切换前的
 * `from_model`）。宿主答「No, go back」不发事件，故收到这条 = 已经换了；比转录条目
 * 早一步——转录只在 assistant 消息上照会模型，切完不跑一轮就什么都读不到。
 *
 * `from` 是给**重启后回读**用的：内存里那把闩丢了，只能拿它跟转录此刻照会的值
 * 比对，相同即「宿主还没跑过新一轮」。
 */
export function switchedModelOf(eventType: string, raw: unknown): ModelSwitchFact | null {
  if (eventType !== 'PostModelSwitch') return null;
  const entry = raw as { from_model?: unknown; to_model?: unknown } | null;
  const to = entry?.to_model;
  if (typeof to !== 'string' || !to) return null;
  const from = entry?.from_model;
  return { from: typeof from === 'string' && from ? from : null, to };
}

/**
 * 宿主开新会话 / `--resume` 重开时落的**默认模型**（用户实测：重开把模型落回默认，
 * 默认值就读全局配置文件）。解析序：env 块的 `ANTHROPIC_MODEL` → 顶层 `model` 键
 * （是别名就经 `ANTHROPIC_DEFAULT_<别名>_MODEL` 换真名，与 {@link modelAliasTargets}
 * 同一来源；非别名的自定义名照原样回落）→ 宿主内建默认 `sonnet` 档。
 */
export function defaultModelOf(
  homedir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromSettings = settingsEnvOf(homedir);
  const direct = fromSettings.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL;
  if (direct) return direct;
  const configured = userSettingsOf(homedir)?.model;
  const chosen = typeof configured === 'string' && configured ? configured : 'sonnet';
  return modelAliasTargets([chosen], env, homedir)[0]!.actual;
}

/**
 * 会话开/恢复（`SessionStart`）上关于模型的话：startup / compact 带 `model` 就报得出
 * 真名；`source=resume` **不带**（实测）——但重开 = 宿主把模型落回默认，默认值就写
 * 在全局配置里（{@link defaultModelOf}），直接答它：不答的话转录里上一轮的旧照会
 * 会一直顶到第一轮新条目落地。这条事件与模型无关时返回 null。
 *
 * `raw.source` 是宿主认识的启动源（startup/resume/compact/clear）才触发默认闩——
 * 其他来源（如 codex rollout 兜底产的 `rollout`）不是「宿主重定了模型」，只是
 * 「会话文件出现了」；拿 claude 的全局默认去标它们是错报。
 */
export function startedModelOf(
  eventType: string,
  raw: unknown,
  homedir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { model: string | null } | null {
  if (eventType !== 'SessionStart') return null;
  const record = (raw ?? {}) as { model?: unknown; source?: unknown };
  const model = record.model;
  if (typeof model === 'string' && model) return { model };
  const source = typeof record.source === 'string' ? record.source : null;
  if (source != null && !HOST_START_SOURCES.has(source)) return null;
  return { model: defaultModelOf(homedir, env) };
}

/** 宿主自己的 SessionStart 启动源（claude 实测词表；rollout 兜底的标记不在其中）。 */
const HOST_START_SOURCES = new Set(['startup', 'resume', 'compact', 'clear']);

/**
 * 推理档位（`effort.level`）：工具/回合类 hook 事件都带，与生成脚本填 `thinking`
 * 块读的 stdin `effort.level` 是同一个事实、同一个键形。
 */
export function effortLevelOf(raw: unknown): string | null {
  const level = (raw as { effort?: { level?: unknown } } | null)?.effort?.level;
  return typeof level === 'string' && level ? level : null;
}

/**
 * 执行模式（`permission_mode`）：**每条** hook 事件都带，答的是「此刻」。转录里最后
 * 一条 `permissionMode` 只能追到上一次写条目的那一刻——Shift+Tab 切换模式既不落
 * 转录、也没有专门的事件（二进制里只有 `Pre/PostModelSwitch`，没有权限模式那对）。
 */
export function permissionModeOf(raw: unknown): string | null {
  const mode = (raw as { permission_mode?: unknown } | null)?.permission_mode;
  return typeof mode === 'string' && mode ? mode : null;
}

/**
 * 比对前的模型名归一：剥网关前缀（转录照会 `<网关>/<名>`，事件里是 `<名>`）
 * 与上下文窗标注（settings env 带 `[1M]`，转录照会与事件 `from_model` 则大小写
 * 不定地带着它）——两处说同一个模型，比对前先归一。**只用于比对**，展示仍用
 * 原样（1M 标注不丢）。
 */
export function bareModelName(model: string): string {
  return model
    .slice(model.lastIndexOf('/') + 1)
    .replace(/\[1m\]$/i, '');
}

/**
 * 真名 → 别名：转录里照会的是真名（可能带网关前缀），下拉得认成别名那档。
 * 两边都过 {@link bareModelName} 归一（catalog 的 actual 带着 `[1M]` 标注，转录
 * 照会不带）。认不出返回 null，调用方回落显示真名——不猜。
 */
export function aliasOfModel(
  targets: readonly ModelAliasTarget[],
  model: string | null,
): string | null {
  if (!model) return null;
  const bare = bareModelName(model);
  return targets.find((t) => bareModelName(t.actual) === bare)?.alias ?? null;
}

/**
 * 用户设置里的默认权限模式（`permissions.defaultMode`）。宿主的计划确认框按它
 * 拼选项行（`permissions.defaultMode = bypassPermissions` 时是 3 行，缺省是 2 行），
 * 而 hook 事件只带**当下**的 `permission_mode`（plan 模式下一律是 `plan`）、带不出
 * 会话默认，故只能读配置。读不到 = null（当缺省处理）。
 */
export function defaultPermissionModeOf(homedir: string = os.homedir()): string | null {
  const permissions = userSettingsOf(homedir)?.permissions;
  const mode = (permissions as { defaultMode?: unknown } | undefined)?.defaultMode;
  return typeof mode === 'string' && mode !== '' ? mode : null;
}

function userSettingsOf(homedir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(CLAUDE_ASSETS.userConfigFile(homedir), 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

function settingsEnvOf(homedir: string): Record<string, string> {
  const parsed = userSettingsOf(homedir);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed?.env ?? {})) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}
