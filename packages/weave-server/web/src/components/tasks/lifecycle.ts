import type {
  Harness,
  HarnessCompaction,
  HarnessLifecycle,
  HarnessSessionControl,
} from '@weavecode/core/harness';

/**
 * mirror @weavecode/core/harness.ts HARNESS_LIFECYCLE，改那边同步这里
 * （web 运行时不能 import core 值——import type 纪律，故常量镜像而非 re-export；
 * 先例：TasksPanel.tsx:17-25 mirror HookBusMessage）。
 */
export const HARNESS_LIFECYCLE = {
  claude: {
    open: 'UserPromptSubmit',
    turnStart: [],
    close: ['Stop', 'StopFailure'],
    closeFailed: ['StopFailure'],
    sessionMarkers: ['SessionStart', 'SessionEnd'],
    subagentStop: 'SubagentStop',
    questionTools: ['AskUserQuestion', 'ExitPlanMode'],
    sessionExit: 'SessionEnd',
  },
  codex: {
    open: 'UserPromptSubmit',
    turnStart: [],
    close: ['Stop', 'TurnAborted'],
    closeFailed: [],
    sessionMarkers: ['SessionStart', 'SessionEnd'],
    subagentStop: 'SubagentStop',
    questionTools: [],
    sessionExit: 'SessionEnd',
  },
  antigravity: {
    open: 'UserPromptSubmit',
    turnStart: ['PreInvocation'],
    close: ['Stop'],
    closeFailed: [],
    sessionMarkers: ['SessionStart', 'SessionEnd'],
    subagentStop: 'SubagentStop',
    questionTools: [],
    sessionExit: 'SessionEnd',
  },
} satisfies Record<Harness, HarnessLifecycle>;

/** mirror @weavecode/core/harness.ts HARNESS_COMPACTION，改那边同步这里。 */
export const HARNESS_COMPACTION = {
  claude: { start: 'PreCompact', end: 'SessionStart', endSource: 'compact' },
  codex: { start: null, end: null, endSource: null },
  antigravity: { start: null, end: null, endSource: null },
} satisfies Record<Harness, HarnessCompaction>;

/** mirror @weavecode/core/harness.ts HARNESS_SESSION_CONTROL，改那边同步这里。 */
export const HARNESS_SESSION_CONTROL = {
  claude: {
    modeNames: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'],
    modelNames: ['default', 'opus', 'sonnet', 'haiku', 'fable'],
    modelFactEvents: ['PostModelSwitch', 'SessionStart'],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  codex: { modeNames: [], modelNames: [], modelFactEvents: [], effortLevels: [] },
  antigravity: {
    modeNames: ['accept-edits', 'plan', 'auto'],
    modelNames: [],
    modelFactEvents: [],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    modelEffortLevels: [
      { prefix: 'gemini-4-carbon', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-3.1-pro', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-4-argon', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-4-hydrogen', levels: ['low', 'medium', 'high'] },
    ],
  },
} satisfies Record<Harness, HarnessSessionControl>;

/** 该 harness 的执行模式词表（宿主自己的名字，展示原样）；空 = 无此概念。 */
export function modeNamesFor(harness: string | null | undefined): readonly string[] {
  if (harness == null) return [];
  return HARNESS_SESSION_CONTROL[harness as Harness]?.modeNames ?? [];
}

/** 该 harness 的模型别名词表（稳定别名，网关具体 ID 走自填）；空 = 无此概念。 */
export function modelNamesFor(harness: string | null | undefined): readonly string[] {
  if (harness == null) return [];
  return HARNESS_SESSION_CONTROL[harness as Harness]?.modelNames ?? [];
}

/** 该 harness 的思考强度可调词表（宿主自己的名字）；空 = 无程序化调整通道。 */
export function effortLevelsFor(harness: string | null | undefined): readonly string[] {
  if (harness == null) return [];
  return HARNESS_SESSION_CONTROL[harness as Harness]?.effortLevels ?? [];
}

/** 当前模型可用的档位子集（模型×档位关联，未知模型 = 全梯子）；mirror core 同名函数。 */
export function effortLevelsForModel(
  harness: string | null | undefined,
  modelName: string | null | undefined,
): readonly string[] {
  if (harness == null) return [];
  const control: HarnessSessionControl | undefined = HARNESS_SESSION_CONTROL[harness as Harness];
  if (!control) return [];
  const all = control.effortLevels;
  const entries = control.modelEffortLevels;
  if (!entries?.length || !modelName) return all;
  let best: { prefix: string; levels: readonly string[] } | null = null;
  for (const e of entries) {
    if (modelName.startsWith(e.prefix) && (!best || e.prefix.length > best.prefix.length)) {
      best = e;
    }
  }
  return best?.levels ?? all;
}

/**
 * 模式按钮的文字色：按词表**位次**取色，不硬编码 harness 的模式名——加模式自动
 * 落进下一位。词表末位（bypassPermissions）天然落在警示红，关掉权限闸得一眼认出。
 * 词表外的模式名（宿主将来加的）认不出 → null，调用方回落中性灰。
 */
const MODE_TINTS = ['#cbd5e1', '#38bdf8', '#a78bfa', '#2dd4bf', '#fbbf24', '#f87171'];

export function modeTintFor(harness: string | null | undefined, mode: string | null): string | null {
  if (!mode) return null;
  const i = modeNamesFor(harness).indexOf(mode);
  return i >= 0 ? MODE_TINTS[i % MODE_TINTS.length] : null;
}

/**
 * 该事件是不是「压缩会话」那一笔（收尾笔）：压缩信号表的 `end` 与 `endSource`
 * 双双对上才算——谁在压缩是 harness 知识，调用方不写事件名。
 */
export function isCompactionEnd(
  harness: string | null | undefined,
  eventType: string,
  rawSource: unknown,
): boolean {
  if (harness == null) return false;
  const spec = HARNESS_COMPACTION[harness as Harness];
  if (!spec?.end || !spec.endSource) return false;
  return eventType === spec.end && rawSource === spec.endSource;
}
